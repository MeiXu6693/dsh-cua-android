import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash, createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { deflateSync, crc32 } from 'node:zlib'
import { apply, inject } from 'dsh-cua-android'

const host = (specifier) => import(specifier)

const WEB_HOST = '0123456789abcdef0123456789abcdef'
const AUTH = 'test-only-deck-auth-secret'
const PACKAGE = 'com.example.probe'
const OTHER = 'com.example.other'
const APP_USER = 2
const WINDOW = 'win-1'
const DISPLAY = {
  package: PACKAGE,
  user: APP_USER,
  displayId: 3,
  displayInstance: 'test-display-3',
  generation: 5,
  windowId: WINDOW,
  displayWidth: 1000,
  displayHeight: 2000,
  bounds: { x: 100, y: 200, width: 600, height: 800 },
}

function pngData(width, height) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const chunk = (type, data) => {
    const typeBytes = Buffer.from(type, 'ascii')
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const checksum = Buffer.alloc(4)
    checksum.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])))
    return Buffer.concat([length, typeBytes, data, checksum])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 0
  const raw = Buffer.alloc((width + 1) * height)
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64')
}

function toolResult(content, options = {}) {
  const result = {
    isError: content.ok === false,
    content: [{ type: 'text', text: JSON.stringify(content) }],
  }
  if (options.images) {
    for (const image of options.images) {
      result.content.push({ type: 'image', data: image.data, mimeType: image.mimeType })
    }
  }
  if (options.androidUse !== undefined) {
    result.structuredContent = { androidUse: options.androidUse }
  }
  return result
}

function metadata(device) {
  return {
    package: device.package,
    user: device.user,
    displayId: device.displayId,
    displayInstance: device.displayInstance,
    generation: device.generation,
    windowId: device.windowId,
    displayWidth: device.displayWidth,
    displayHeight: device.displayHeight,
    bounds: { ...device.bounds },
  }
}

function expectedEquals(actual, expected) {
  if (!actual || !expected) return false
  return actual.package === expected.package &&
    actual.user === expected.user &&
    actual.displayId === expected.displayId &&
    actual.displayInstance === expected.displayInstance &&
    actual.generation === expected.generation &&
    actual.windowId === expected.windowId &&
    actual.displayWidth === expected.displayWidth &&
    actual.displayHeight === expected.displayHeight &&
    JSON.stringify(actual.bounds) === JSON.stringify(expected.bounds)
}

async function startFakeDeck(web = false) {
  const device = {
    ...DISPLAY,
    bounds: { ...DISPLAY.bounds },
    launched: false,
    field: '',
    snapshot: 0,
    listed: 0,
    launches: 0,
    observations: 0,
    screenshots: 0,
    calls: [],
    requests: [],
    resolved: [],
  }
  const tools = [
    'hand_to_user', 'phone_list_apps', 'phone_launch_app', 'phone_observe',
    'phone_list_elements', 'phone_screenshot', 'phone_tap', 'phone_scroll',
    'phone_type_text', 'phone_clear_text', 'phone_back',
  ]
  if (web) tools.splice(tools.indexOf('phone_screenshot'), 1)
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (req.method === 'POST' && req.headers.authorization !== AUTH) {
        res.writeHead(401)
        res.end()
        return
      }
      const signature = createHmac('sha256', AUTH).update(raw).digest('hex')
      if (req.headers['x-deck-signature'] !== signature) {
        res.writeHead(401)
        res.end()
        return
      }
      if (req.headers['x-deck-session'] !== `${WEB_HOST}.session-a`) {
        res.writeHead(401)
        res.end()
        return
      }
      const body = JSON.parse(raw)
      device.requests.push(body)
      if (body.method === 'notifications/cancelled') {
        res.writeHead(202)
        res.end()
        return
      }
      const reply = (result) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }))
      }
      const params = body.params || {}
      const meta = params._meta || {}
      if (body.method === 'phone/capabilities') {
        reply({ schemaVersion: 1, tools })
        return
      }
      if (body.method === 'deck/claimTurn') {
        if (device.busy) {
          device.busy = false
          reply(toolResult({ ok: false, error: 'phone_in_use_by_other_session', executed: false }))
          return
        }
        device.claimToken = params.token
        device.claimed = true
        reply({})
        return
      }
      if (body.method === 'deck/releaseTurn') {
        device.claimed = false
        device.released = true
        reply({})
        return
      }
      if (body.method === 'tools/list') {
        reply({ tools: [{ name: 'hand_to_user', description: 'handoff', inputSchema: { type: 'object' } }] })
        return
      }
      if (body.method !== 'tools/call') {
        res.writeHead(400)
        res.end()
        return
      }
      const name = params.name
      const args = params.arguments || {}
      assert.equal(args.cuaApplicationId, undefined)
      if (name === 'phone_list_apps') assert.equal(meta.cuaApplicationId, undefined)
      else if (name.startsWith('phone_')) {
        // Just like Deck, bind a launch to its requested identity and a
        // subsequent observation/input to the device's current target.
        const target = name === 'phone_launch_app' ? args.package : device.package
        const expectedId = (target === OTHER ? 'e' : 'a').repeat(64)
        if (device.multi && meta.cuaApplicationId !== expectedId) {
          reply(toolResult({ ok: false, error: 'phone_permission_changed' }))
          return
        }
        assert.equal(meta.cuaApplicationId, expectedId)
      }
      device.calls.push({ name, args: { ...args }, expected: meta.androidUse, currentTurn: meta.turnToken === device.claimToken })
      if (meta.androidUse !== undefined && !expectedEquals(meta.androidUse, metadata(device))) {
        reply(toolResult({ ok: false, error: 'android_use_mismatch' }))
        return
      }
      const requireExpected = () => {
        if (meta.androidUse === undefined) {
          reply(toolResult({ ok: false, error: 'android_use_required' }))
          return false
        }
        return true
      }
      switch (name) {
        case 'hand_to_user':
          assert.equal(args.observation, undefined)
          reply(toolResult({ ok: true, outcome: 'complete', inputCount: 0 }))
          return
        case 'phone_list_apps':
          device.listed += 1
          reply(toolResult({
            ok: true,
            apps: [
              { package: PACKAGE, label: 'Probe', user: APP_USER, cuaIdentity: { id: 'a'.repeat(64), persistable: true } },
              { package: OTHER, label: 'Other', cuaIdentity: { id: 'e'.repeat(64), persistable: false } },
            ],
          }))
          return
        case 'phone_launch_app': {
          if (device.multi && args.package === OTHER) assert.equal(args.user, undefined)
          else {
            assert.equal(args.package, PACKAGE)
            assert.equal(args.user, APP_USER)
          }
          device.package = args.package
          device.user = args.user ?? 0
          device.launches += 1
          device.launched = true
          device.snapshot = 0
          reply(toolResult({ ok: true, currentApp: device.package, dispatched: true }, {
            androidUse: metadata(device),
          }))
          return
        }
        case 'phone_list_elements':
          if (!device.launched) {
            reply(toolResult({ ok: false, error: 'no_app_open' }))
            return
          }
          if (!requireExpected()) return
          if (meta.windowOnly) {
            reply(toolResult({ ok: true, currentApp: device.package }, { androidUse: metadata(device) }))
            return
          }
          device.observations += 1
          device.snapshot += 1
          reply(toolResult({
            ok: true,
            currentApp: device.package,
            snapshotId: `snap-${device.snapshot}`,
            screenChangedDuringRead: false,
            viewport: { width: device.displayWidth, height: device.displayHeight },
            truncated: false,
            elements: [
              { ref: 'r1', role: 'button', name: 'Mark probe', clickable: true },
              { ref: 'r2', role: 'textbox', name: device.field || 'Input', text: device.field, editable: true, focused: false },
            ],
          }, { androidUse: metadata(device) }))
          return
        case 'phone_observe':
        case 'phone_screenshot':
          if (!device.launched) {
            reply(toolResult({ ok: false, error: 'no_app_open' }))
            return
          }
          if (!requireExpected()) return
          if (device.changedAfterTap) {
            reply(toolResult({ ok: false, error: 'phone_screen_changed' }))
            return
          }
          const preserve = name === 'phone_observe' && meta.captureOnly === true && !device.legacy
          if (name === 'phone_observe' && !preserve) device.snapshot += 1
          device.screenshots += 1
          reply(toolResult({
            ok: true,
            currentApp: PACKAGE,
            width: device.bounds.width,
            height: device.bounds.height,
            screenshotId: device.screenshots,
            ...(preserve ? { snapshotPreserved: true } : {}),
          }, {
            images: [{ data: pngData(device.bounds.width, device.bounds.height), mimeType: 'image/png' }],
            androidUse: metadata(device),
          }))
          return
        case 'phone_tap':
          if (!requireExpected()) return
          if (args.ref !== undefined) {
            assert.equal(args.snapshotId, `snap-${device.snapshot}`)
          }
          reply(toolResult({ ok: true, dispatched: true, currentApp: device.package }, {
            androidUse: metadata(device),
          }))
          return
        case 'phone_scroll':
          if (!requireExpected()) return
          reply(toolResult({ ok: true, dispatched: true, currentApp: PACKAGE }, {
            androidUse: metadata(device),
          }))
          return
        case 'phone_type_text':
          if (!requireExpected()) return
          assert.equal(args.snapshotId, `snap-${device.snapshot}`)
          device.field = args.text
          reply(toolResult({ ok: true, dispatched: true, typed: args.text.length, currentApp: PACKAGE }, {
            androidUse: metadata(device),
          }))
          return
        case 'phone_clear_text':
          if (!requireExpected()) return
          assert.equal(args.snapshotId, `snap-${device.snapshot}`)
          device.field = ''
          reply(toolResult({ ok: true, dispatched: true, currentApp: PACKAGE }, {
            androidUse: metadata(device),
          }))
          return
        case 'phone_back':
          if (!requireExpected()) return
          reply(toolResult({ ok: true, dispatched: true, currentApp: PACKAGE }, {
            androidUse: metadata(device),
          }))
          return
        default:
          reply(toolResult({ ok: false, error: 'unknown_tool' }))
      }
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    device,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

async function createRealHost(config, consent) {
  const { Context } = await host('@deepseek-ai/cordis')
  const SystemPrompt = (await host('@deepseek-ai/dsh-system-prompt')).default
  const Tools = (await host('@deepseek-ai/dsh-tools')).default
  const NativeReg = await host('@deepseek-ai/dsh-tool-registry-native')
  const ComputerUse = (await host('@deepseek-ai/dsh-computer-use')).default
  const UserQuestions = (await host('@deepseek-ai/dsh-user-questions')).default
  const Attachment = await host('@deepseek-ai/dsh-attachment')
  const Scope = await host('@deepseek-ai/dsh-scope')
  const { createDeckTransport } = await import('../lib/transport.js')

  const ctx = new Context()
  if (consent) {
    ctx.provide('profileContext', { dir: consent.dir })
    ctx.provide('storageDomain', {
      async open(spec) {
        return {
          global: {
            get: () => structuredClone(consent.data ?? spec.global.initial),
            set: async data => { consent.data = structuredClone(data) },
          },
          async close() {},
        }
      },
    })
  }
  const projectionHandle = {
    stateOf: () => undefined,
    readerFor: () => () => undefined,
    dispose: async () => {},
  }
  ctx.provide('sessionProjections', { register: async () => projectionHandle })
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(Tools)
  await ctx.plugin(NativeReg)
  let enabled = true
  ctx.reflect.provide('cuaEnabled', true, () => enabled)
  const toggle = value => {
    enabled = value
    ctx.reflect.notify(['cuaEnabled'])
  }
  await ctx.plugin(ComputerUse)

  class MemoryAttachments extends Attachment.AttachmentStore {
    constructor(owner) {
      super(owner, 'attachments')
      this.imageLimits = {
        maxImageBytes: 16 * 1024 * 1024,
        maxImagesPerMessage: 8,
        maxMessageImageBytes: 32 * 1024 * 1024,
        maxImagePixels: 16_000_000,
        maxImageDimension: 8192,
        mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
      }
      this.images = new Map()
    }
    async validateImage(input) {
      if (input.mediaType !== 'image/png' || input.data.length < 33 ||
          input.data[0] !== 137 || input.data[1] !== 80) {
        throw new Attachment.AttachmentError('Invalid PNG fixture', 'INVALID_IMAGE')
      }
    }
    async saveImage(input) {
      const view = Buffer.from(input.data)
      const width = view.readUInt32BE(16)
      const height = view.readUInt32BE(20)
      const id = `sha256:${createHash('sha256').update(view).digest('hex')}`
      const ref = {
        attachmentId: id,
        mediaType: input.mediaType,
        bytes: view.byteLength,
        width,
        height,
      }
      this.images.set(id, { ref, data: view })
      return ref
    }
    async readImage(ref) {
      const stored = this.images.get(ref.attachmentId)
      if (!stored) throw new Attachment.AttachmentError('Missing image', 'ATTACHMENT_NOT_FOUND')
      return stored
    }
    async readImageRequest(ref, target, signal) {
      signal?.throwIfAborted()
      const stored = await this.readImage(ref)
      return {
        variantId: `variant:${ref.attachmentId}`,
        attachment: ref,
        data: stored.data,
        mediaType: ref.mediaType,
        bytes: ref.bytes,
        width: ref.width,
        height: ref.height,
        depth: 'uchar',
        space: 'srgb',
        hasAlpha: true,
      }
    }
  }
  await ctx.plugin({ name: 'memory-attachments', apply(owner) { new MemoryAttachments(owner) } })

  const agent = {
    id: 'session-a',
    options: { provider: 'fixture', model: 'fixture' },
    session: {
      id: 'session-a',
      header: { origin: 'user', cwd: '/tmp/android-use-isolated' },
      requestHeader: () => undefined,
    },
  }
  agent.ctx = Scope.createScope(ctx, agent).ctx
  const agents = {
    get: id => id === agent.id ? agent : undefined,
    list: () => [agent],
    turnBoundaryOf: () => ({ openTurnStartSeq: 1, lastTurn: 1 }),
  }
  ctx.provide('agents', agents)
  await ctx.plugin(UserQuestions)
  const approvals = []
  ctx.on('user-questions/request', async request => {
    approvals.push(request)
    const question = request.questions[0]
    const approve = question.options?.find(option => option.label === 'Allow for this session')?.label
      ?? question.options?.[0]?.label
    return { answers: [{ id: question.id, selected: [consent?.decision ?? approve] }] }
  })
  const { url, authorization, webHost, ...pluginConfig } = config
  ctx.provide('deckPhoneBridge', {
    open() {
      return {
        transport: createDeckTransport({ url, authorization, webHost }),
        webHost,
      }
    },
  })
  await ctx.plugin({ name: 'dsh-cua-android', inject, apply }, {
    ...pluginConfig,
    cua: {
      agentPreset: false,
      offerSkill: false,
      allowedApps: [],
      screenshotTarget: { longEdge: 2048, maxBytes: 4 * 1024 * 1024 },
      timeoutMs: 5000,
      connectTimeoutMs: 1000,
      graceMs: 1000,
      maxElements: 200,
      maxDepth: 20,
    },
  })
  assert.equal(ctx.get('computerUse').providerName, 'dsh-cua')
  return { ctx, agent, approvals, MemoryAttachments, toggle }
}

test('real upstream installCua provider runs approval, screenshot and input over the plugin transport', async () => {
  const deck = await startFakeDeck()
  let hostHandle
  try {
    hostHandle = await createRealHost({
      url: deck.url,
      authorization: AUTH,
      webHost: WEB_HOST,
    })
    const { ctx, agent, approvals } = hostHandle
    assert.equal(ctx.get('computerUse').providerName, 'dsh-cua')
    assert.ok(ctx.tools.getAll(agent).some(tool => tool.name === 'cua'))
    ctx.emit('session/event', agent.session, {
      type: 'user/message', data: { source: { kind: 'user' } },
    })

    let sequence = 0
    const callCua = async (method, params = {}) => {
      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: `call-${++sequence}`,
          name: 'cua',
          arguments: JSON.stringify({ method, params }),
        }],
        signal: new AbortController().signal,
        agent,
      })
      const outcome = batch.results[0]
      assert.ok(outcome, 'tool call returned a result')
      return outcome
    }
    const valueOf = (outcome) => {
      assert.equal(outcome.result.isError, false, JSON.stringify(outcome.result.error || outcome.result.value))
      return outcome.result.value
    }

    const caps = valueOf(await callCua('getCapabilities'))
    assert.equal(caps.platform, 'android')
    // The default profile blocks explicit system input; the provider capability is true,
    // so the host advertises true only after the user allows it in ui-cua settings.
    assert.equal(caps.systemInput, false)
    assert.equal(caps.coordinateSpace, 'screenshot-pixels')
    assert.ok(caps.methods.includes('getApp'))
    assert.ok(caps.methods.includes('pressKey'))
    assert.deepEqual(caps.keyboard, ['window'])
    assert.equal(caps.permissions.accessibility, true)
    assert.ok(!caps.methods.includes('typeText'))
    assert.ok(!caps.methods.includes('drag'))

    const apps = valueOf(await callCua('listApps'))
    assert.equal(apps.length, 2)
    const probe = apps.find(app => app.id === `android:${APP_USER}:${PACKAGE}`)
    assert.ok(probe)
    const found = valueOf(await callCua('findApps', { query: 'probe' }))
    assert.equal(found.length, 1)
    assert.equal(found[0].id, probe.id)

    const appResult = valueOf(await callCua('getApp', { selector: probe.id }))
    assert.match(appResult.appHandle, /^android-app-/)
    assert.equal(appResult.name, 'Probe')
    assert.equal(appResult.running, true)
    assert.equal(approvals.length, 1)
    assert.match(approvals[0].questions[0].question, /Probe/)
    assert.equal(deck.device.launches, 1)
    const appHandle = appResult.appHandle

    const windows = valueOf(await callCua('listWindows', { appHandle }))
    assert.equal(windows.length, 1)
    const winId = windows[0].windowId
    assert.match(winId, /^android-window-/)
    assert.deepEqual(windows[0].bounds, DISPLAY.bounds)

    const state1 = valueOf(await callCua('getState', { appHandle, windowId: winId }))
    assert.equal(state1.appHandle, appHandle)
    assert.equal(state1.windowId, winId)
    assert.match(state1.snapshotId, /^snap-\d+$/)
    assert.match(state1.tree, /Mark probe/)
    assert.equal(state1.windows[0].bounds.width, 600)

    const shotOutcome = await callCua('screenshot', { appHandle, windowId: winId })
    const shot = valueOf(shotOutcome)
    assert.equal(shot.windowId, winId)
    assert.equal(shot.pixelWidth, 600)
    assert.equal(shot.pixelHeight, 800)
    assert.equal(shot.coordinateSpace, 'screenshot-pixels')
    const imageBlock = shotOutcome.result.content.find(block => block.type === 'image')
    assert.ok(imageBlock, 'screenshot is delivered as an image attachment')
    assert.equal(imageBlock.attachment.width, 600)
    assert.equal(imageBlock.attachment.height, 800)

    const scrolled = valueOf(await callCua('scroll', {
      appHandle, windowId: winId, x: 300, y: 400, deltaLinesX: 0, deltaLinesY: -2,
    }))
    assert.deepEqual(scrolled, { dispatched: true })
    const scrollCall = deck.device.calls.find(call => call.name === 'phone_scroll')
    assert.deepEqual(scrollCall.args, { direction: 'down', amount: 2, x: 400, y: 300 })

    const state2 = valueOf(await callCua('getState', { appHandle, windowId: winId }))
    assert.notEqual(state2.snapshotId, state1.snapshotId)
    const clicked = valueOf(await callCua('click', {
      appHandle, windowId: winId, snapshotId: state2.snapshotId, elementId: 'r1', clickCount: 1,
    }))
    assert.deepEqual(clicked, { dispatched: true })
    const tapCall = deck.device.calls.find(call => call.name === 'phone_tap')
    assert.deepEqual(tapCall.args, { ref: 'r1', snapshotId: state2.snapshotId, clicks: 1 })

    const state3 = valueOf(await callCua('getState', { appHandle, windowId: winId }))
    const typed = valueOf(await callCua('setValue', {
      appHandle, windowId: winId, snapshotId: state3.snapshotId, elementId: 'r2', value: '杭州',
    }))
    assert.deepEqual(typed, { dispatched: true })
    const typeCall = deck.device.calls.find(call => call.name === 'phone_type_text')
    assert.deepEqual(typeCall.args, { ref: 'r2', snapshotId: state3.snapshotId, text: '杭州' })

    const state4 = valueOf(await callCua('getState', { appHandle, windowId: winId }))
    assert.match(state4.tree, /杭州/)
    const cleared = valueOf(await callCua('setValue', {
      appHandle, windowId: winId, snapshotId: state4.snapshotId, elementId: 'r2', value: '',
    }))
    assert.deepEqual(cleared, { dispatched: true })
    const clearCall = deck.device.calls.find(call => call.name === 'phone_clear_text')
    assert.deepEqual(clearCall.args, { ref: 'r2', snapshotId: state4.snapshotId })

    valueOf(await callCua('getState', { appHandle, windowId: winId }))
    const back = valueOf(await callCua('pressKey', { appHandle, windowId: winId, key: 'Back' }))
    assert.deepEqual(back, { dispatched: true })
    assert.ok(deck.device.calls.some(call => call.name === 'phone_back'))

    const beforeRelaunch = deck.device.launches
    const unobserved = await callCua('launchApp', { appHandle })
    assert.equal(unobserved.result.isError, true)
    assert.equal(deck.device.launches, beforeRelaunch)
    valueOf(await callCua('getState', { appHandle, windowId: winId }))
    const relaunch = valueOf(await callCua('launchApp', { appHandle }))
    assert.equal(relaunch.appHandle, appHandle)
    assert.equal(relaunch.running, true)
    assert.equal(relaunch.dispatched, false)
    assert.equal(deck.device.launches, beforeRelaunch)
    assert.ok(deck.device.calls.filter(call => call.name === 'phone_tap').length >= 1)
    assert.ok(deck.device.calls.every(call => call.currentTurn && !('turnToken' in call.args)))
    // Coordinate click after a screenshot goes through the real upstream coordinate mapper.
    const state5 = valueOf(await callCua('getState', { appHandle, windowId: winId }))
    assert.equal(state5.windowId, winId)
    const coordShot = valueOf(await callCua('screenshot', { appHandle, windowId: winId }))
    assert.equal(coordShot.windowId, winId)
    await callCua('click', { appHandle, windowId: winId, x: 300, y: 400, clickCount: 1 })
    const taps = deck.device.calls.filter(call => call.name === 'phone_tap')
    const coordTap = taps[taps.length - 1]
    assert.deepEqual(coordTap.args, { x: 400, y: 300, clicks: 1 })

    // Unsupported input is rejected before any device dispatch.
    const before = deck.device.calls.length
    const rejected = await callCua('typeText', { appHandle, windowId: WINDOW, text: 'no' })
    assert.equal(rejected.result.isError, true)
    assert.equal(deck.device.calls.length, before)

    // Release the turn so the fake endpoint can verify the lease cleanup.
    ctx.emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(deck.device.claimed, false)
    assert.equal(deck.device.released, true)

    await ctx.fiber.dispose()
  } finally {
    if (hostHandle) {
      try { await hostHandle.ctx.fiber.dispose() } catch {}
    }
    await deck.close()
  }
})


test('real host selects A → B → A with independent grants and fresh Android windows', async t => {
  const deck = await startFakeDeck()
  deck.device.multi = true
  t.after(() => deck.close())
  const { ctx, agent, approvals } = await createRealHost({ url: deck.url, authorization: AUTH, webHost: WEB_HOST })
  t.after(() => ctx.fiber.dispose())
  ctx.emit('session/event', agent.session, { type: 'user/message', data: { source: { kind: 'user' } } })
  let id = 0
  async function call(method, params) {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: 'switch-' + ++id, name: 'cua', arguments: JSON.stringify({ method, params }) }],
      signal: new AbortController().signal, agent,
    })
    const result = batch.results[0].result
    assert.equal(result.isError, false, JSON.stringify(result.error))
    return result.value
  }
  const first = 'android:' + APP_USER + ':' + PACKAGE
  const handles = new Set()
  for (const selector of [first, 'android:0:' + OTHER, first]) {
    const { appHandle } = await call('getApp', { selector })
    handles.add(appHandle)
    const [{ windowId }] = await call('listWindows', { appHandle })
    const state = await call('getState', { appHandle, windowId })
    assert.equal(state.appHandle, appHandle)
    assert.equal(state.windowId, windowId)
    assert.equal(deck.device.package, selector.split(':')[2])
  }
  assert.equal(handles.size, 3)
  assert.equal(approvals.length, 2)
  assert.match(approvals[0].questions[0].question, /Probe/)
  assert.match(approvals[1].questions[0].question, /Other/)
  const launches = deck.device.calls.filter(call => call.name === 'phone_launch_app')
  assert.deepEqual(launches.map(call => call.args.package), [PACKAGE, OTHER, PACKAGE])
  assert.ok(launches.every(call => call.currentTurn && call.expected === undefined))
})

test('a queued CUA request launches once or reports the changed screen without executing stale input', async t => {
  const deck = await startFakeDeck()
  t.after(() => deck.close())
  const { ctx, agent, approvals } = await createRealHost({
    url: deck.url, authorization: AUTH, webHost: WEB_HOST, claimTimeoutMs: 200,
  })
  t.after(() => ctx.fiber.dispose())
  let id = 0
  async function call(method, params = {}) {
    const { results } = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: 'queued-' + ++id, name: 'cua', arguments: JSON.stringify({ method, params }) }],
      signal: new AbortController().signal, agent,
    })
    return results[0].result
  }
  function start() {
    ctx.emit('session/event', agent.session, { type: 'turn/start' })
    ctx.emit('session/event', agent.session, { type: 'user/message', data: { source: { kind: 'user' } } })
    deck.device.busy = true
  }
  start()
  const selected = await call('getApp', { selector: 'Probe' })
  assert.equal(selected.isError, false, JSON.stringify(selected.error))
  assert.equal(approvals.length, 1)
  assert.equal(deck.device.launches, 1)
  const { appHandle } = selected.value
  const calls = deck.device.calls.length
  start()
  const stale = await call('click', { appHandle, windowId: WINDOW, x: 2, y: 3 })
  assert.equal(stale.isError, true)
  assert.match(stale.error.message, /not executed.*released.*current window/)
  assert.equal(deck.device.calls.length, calls)
  assert.equal((await call('listApps')).isError, false)
  start()
  const caps = await call('getCapabilities')
  assert.equal(caps.isError, false)
  assert.match(caps.content.at(-1).text, /Another session.*released/)
  assert.equal((await call('listApps')).isError, false)
  ctx.emit('session/event', agent.session, { type: 'turn/end' })
})

test('the handback result reuses the host screenshot attachment or tree and the original grant', async () => {
  const deck = await startFakeDeck()
  let hostHandle
  try {
    hostHandle = await createRealHost({ url: deck.url, authorization: AUTH, webHost: WEB_HOST })
    const { ctx, agent, approvals } = hostHandle
    ctx.emit('session/event', agent.session, { type: 'user/message', data: { source: { kind: 'user' } } })
    let n = 0
    const call = async (name, args) => {
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: 'return-' + ++n, name, arguments: JSON.stringify(args) }],
        agent, signal: new AbortController().signal,
      })
      const { result } = batch.results[0]
      assert.equal(result.isError, false, JSON.stringify(result.error))
      return result
    }
    const { appHandle } = (await call('cua', { method: 'getApp', params: { selector: PACKAGE } })).value
    const [{ windowId }] = (await call('cua', { method: 'listWindows', params: { appHandle } })).value
    await call('cua', { method: 'getState', params: { appHandle, windowId } })
    const name = 'mcp__deck_phone__hand_to_user'
    const args = { reason: 'other', message: 'Choose the demonstration row' }
    const shot = await call(name, args)
    const [image] = shot.content.filter(b => b.type === 'image')
    assert.equal(image.attachment.width, 600)
    assert.equal(deck.device.screenshots, 1)
    assert.ok(!JSON.stringify(shot.value).includes('base64'))
    const tree = await call(name, { ...args, observation: 'tree' })
    assert.ok(tree.content.some(b => b.type === 'text' && b.text.includes('Mark probe')))
    assert.equal(deck.device.screenshots, 1)
    assert.equal(deck.device.launches, 1)
    assert.equal(approvals.length, 1)
    assert.ok(!deck.device.calls.some(c => c.name === 'phone_tap'))
  } finally {
    if (hostHandle) await hostHandle.ctx.fiber.dispose()
    await deck.close()
  }
})

test('a disabled plugin cannot be enabled with environment variables', async () => {
  let effects = 0
  const previousEnv = {
    DECK_WEB_PHONE_BINDING: process.env.DECK_WEB_PHONE_BINDING,
    DECK_PHONE_MCP_URL: process.env.DECK_PHONE_MCP_URL,
    DECK_PHONE_MCP_AUTH: process.env.DECK_PHONE_MCP_AUTH,
    DECK_WEB_HOST_ID: process.env.DECK_WEB_HOST_ID,
  }
  process.env.DECK_WEB_PHONE_BINDING = '1'
  process.env.DECK_PHONE_MCP_URL = 'http://127.0.0.1:1/mcp'
  process.env.DECK_PHONE_MCP_AUTH = 'Bearer test-only-env-secret'
  process.env.DECK_WEB_HOST_ID = WEB_HOST
  try {
    // Connection parameters are never read from the environment or plugin
    // config: without the host-managed bridge the provider stays disabled.
    assert.equal(await apply({ inject() {}, effect() { effects += 1 }, get() { return undefined } }, { enabled: true }), undefined)
    assert.equal(await apply({ effect() { effects += 1 } }, { enabled: false }), undefined)
  } finally {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  assert.equal(effects, 0)

})

test('the real upstream preset defaults to ptc and only explicit raw mode warns', async () => {
  const { resolveConfig } = await import('../lib/cua/provider.js')
  const warnings = []
  const logger = { warn: message => warnings.push(message) }
  assert.equal(resolveConfig({}, logger).agentPreset, 'ptc')
  assert.deepEqual(warnings, [])
  assert.equal(resolveConfig({ agentPreset: false }, logger).agentPreset, false)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /agentPreset=false/)
  assert.match(warnings[0], /cua_run_code/)
})

test('getApp negotiates before tools and launch omits user for the primary app only', async () => {
  const { createDispatcher } = await import('../lib/cua/operations.js')
  const actions = []
  let identity = { id: 'c'.repeat(64), persistable: false }
  let forwarded
  const transport = {
    async rpc(method) {
      assert.equal(method, 'phone/capabilities')
      return { schemaVersion: 1, tools: [
        'phone_list_apps','phone_launch_app','phone_list_elements','phone_screenshot',
        'phone_tap','phone_scroll','phone_type_text','phone_clear_text','phone_back','phone_observe',
      ] }
    },
    async call(name, args, bound) {
      forwarded = bound.cuaApplicationId
      actions.push([name, args])
      if (name === 'phone_list_apps') return {content: {ok:true, apps: [
        { package: PACKAGE, label: 'Primary', cuaIdentity: identity },
        { package: PACKAGE, label: 'Copy', user: 10, cuaIdentity: { id: 'd'.repeat(64), persistable: false } },
        { package: 'org.example.blocked', label: 'Blocked', blocked: true, cuaIdentity: { id: 'e'.repeat(64), persistable: false } },
      ]}}
      assert.equal(name, 'phone_launch_app')
      return {content:{ok:true,dispatched:true,currentApp:PACKAGE},androidUse:{...DISPLAY,user:args.user ?? 0}}
    },
  }
  const binding = { agent: {} }
  const dispatch = createDispatcher({transport,session:{async claim(){return {token:'turn'}}}})
  const select = selector => dispatch(binding, {method:'getApp',params:{selector}})
  await assert.rejects(select('Blocked'), {code:'APP_BLOCKED'})
  for (const selector of ['Primary','Copy']) {
    const {appHandle, authorization}=await select(selector)
    assert.equal(authorization.persistable, false)
    await dispatch(binding,{method:'launchApp',params:{appHandle}})
    assert.deepEqual(actions.at(-1),['phone_launch_app',selector === 'Primary'
      ? {package:PACKAGE} : {package:PACKAGE,user:10}])
  }
  identity = {id: 'a'.repeat(64), persistable: true}
  const original = await select('Primary')
  assert.equal(original.authorization.id, identity.id)
  assert.equal(original.authorization.persistable, undefined)
  identity = {id: 'b'.repeat(64), persistable: false}
  const changed = await select('Primary')
  assert.notEqual(changed.appHandle, original.appHandle)
  assert.equal(changed.authorization.persistable, false)
  await dispatch(binding, { method:'launchApp', params: {
    appHandle: changed.appHandle, cuaApplicationId: original.authorization.id,
  } })
  assert.equal(forwarded, identity.id)
  identity = {id: 'invalid', persistable: true}
  await assert.rejects(select('Primary'), {code:'INVALID_PAYLOAD'})
})

test('Web Deck can supply the window PNG through phone_observe without phone_screenshot', async () => {
  const { createDispatcher } = await import('../lib/cua/operations.js')
  const binding = { agent: {} }
  const invoke = createDispatcher({
    session: { async claim() { return {token:'test-turn'} } },
    transport: {
      async rpc() {
        return { schemaVersion: 1, tools: [
          'phone_list_apps','phone_launch_app','phone_list_elements','phone_observe',
          'phone_tap','phone_scroll','phone_type_text','phone_clear_text','phone_back',
        ] }
      },
      async call(name, args, bound) {
        if (name === 'phone_list_apps') return {content:{ok:true,apps:[{ package: PACKAGE, user: APP_USER, label: 'Probe', cuaIdentity: { id: 'a'.repeat(64), persistable: true } }]}}
        const content = {ok:true, dispatched:true, currentApp:PACKAGE}
        if (name === 'phone_launch_app') return {content,androidUse:DISPLAY}
        if (name === 'phone_list_elements') {
          return {content:{ok:true,currentApp:PACKAGE,snapshotId:'obs-1',elements:[]},images:[],androidUse:DISPLAY}
        }
        assert.equal(name, 'phone_observe')
        assert.equal(bound.androidUse.displayInstance, DISPLAY.displayInstance)
        const data = pngData(DISPLAY.bounds.width, DISPLAY.bounds.height)
        return {content:{ok:true,currentApp:PACKAGE,snapshotPreserved:true},androidUse:DISPLAY,images:[{data,mimeType:'image/png'}]}
      },
    },
  })
  const {appHandle} = await invoke(binding,{method:'getApp',params:{selector:'Probe'}})
  await invoke(binding,{method:'launchApp',params:{appHandle}})
  const windows=await invoke(binding,{method:'listWindows',params:{appHandle}})
  const shot=await invoke(binding,{method:'screenshot',params:{appHandle,windowId:windows[0].windowId}})
  assert.equal(shot.pixelWidth, DISPLAY.bounds.width)
  assert.equal(shot.pixelHeight, DISPLAY.bounds.height)
})

test('manual_control_changed clears old observations, keeps the handle and explains recovery', async () => {
  const { createDispatcher } = await import('../lib/cua/operations.js')
  const binding = { agent: {} }
  const calls = []
  let snapshots = 0
  let launches = 0
  let manualError = false
  let currentDisplay = {...DISPLAY, bounds: {...DISPLAY.bounds}}
  const tools = [
    'phone_list_apps', 'phone_launch_app', 'phone_list_elements', 'phone_tap',
    'phone_scroll', 'phone_type_text', 'phone_clear_text', 'phone_back', 'phone_observe',
  ]
  const invoke = createDispatcher({
    session: { async claim() { return {token: 'turn'} } },
    transport: {
      async rpc() { return {schemaVersion: 1, tools} },
      async call(name, args, bound) {
        calls.push([name, args, bound])
        if (name === 'phone_list_apps') {
          if (manualError) return {content: {ok: false, error: 'manual_control_changed', message: 'untrusted raw text'}}
          return {content: {ok: true, apps: [{package: PACKAGE, user: APP_USER, label: 'Probe', cuaIdentity: { id: 'c'.repeat(64), persistable: false }}]}}
        }
        if (name === 'phone_launch_app') {
          launches++
          return {content: {ok: true, dispatched: true, currentApp: PACKAGE}, androidUse: currentDisplay}
        }
        if (name === 'phone_list_elements') {
          return {images: [], content: {
            ok: true, currentApp: PACKAGE, snapshotId: 'snap-' + (++snapshots),
            elements: [{ref: '@e1', role: 'button', name: 'Probe', clickable: true}],
          }, androidUse: currentDisplay}
        }
        if (name === 'phone_tap') return {images: [], content: {ok: true, dispatched: true, currentApp: PACKAGE}, androidUse: currentDisplay}
        throw new Error('unexpected tool ' + name)
      },
    },
  })
  const { appHandle } = await invoke(binding, {method: 'getApp', params: {selector: 'Probe'}})
  await invoke(binding, {method: 'launchApp', params: {appHandle}})
  const [window] = await invoke(binding, {method: 'listWindows', params: {appHandle}})
  const state = await invoke(binding, {method: 'getState', params: {appHandle, windowId: window.windowId}})

  manualError = true
  await assert.rejects(invoke(binding, {method: 'getApp', params: {selector: 'Probe'}}), error => {
    assert.equal(error.code, 'manual_control_changed')
    assert.match(error.message, /Control returned after the user operated the phone/)
    assert.match(error.message, /retry only steps still needed/)
    assert.match(error.message, /does not mean the user still holds control/)
    assert.match(error.message, /app\.getWindows\(\) once/)
    assert.doesNotMatch(error.message, /untrusted raw text/)
    return true
  })
  const taps = () => calls.filter(call => call[0] === 'phone_tap').length
  assert.equal(taps(), 0)
  await assert.rejects(invoke(binding, {method: 'click', params: {
    appHandle, elementId: '@e1', snapshotId: state.snapshotId,
  }}), error => error.code === 'NEEDS_OBSERVATION' || error.code === 'STALE_SNAPSHOT')
  await assert.rejects(invoke(binding, {method: 'click', params: {
    appHandle, x: 300, y: 400,
  }}), error => error.code === 'NEEDS_OBSERVATION')
  assert.equal(taps(), 0)

  manualError = false
  currentDisplay = {
    ...currentDisplay,
    generation: currentDisplay.generation + 1,
    windowId: 'display:3:user:2:window:win-2',
  }
  const fresh = await invoke(binding, {method: 'getState', params: {appHandle, windowId: window.windowId}})
  assert.equal(fresh.windowId, window.windowId)
  const [again] = await invoke(binding, {method: 'listWindows', params: {appHandle}})
  assert.equal(again.windowId, window.windowId)
  const clicked = await invoke(binding, {method: 'click', params: {
    appHandle, elementId: '@e1', snapshotId: fresh.snapshotId,
  }})
  assert.equal(clicked.dispatched, true)
  assert.equal(taps(), 1)
  assert.equal(launches, 1, 'manual recovery and window switch must not relaunch')
})

test('old app handle recovers a replacement window through listWindows without relaunch', async () => {
  const { createDispatcher } = await import('../lib/cua/operations.js')
  const binding = { agent: {} }
  let launched = 0
  let snapshots = 0
  const expectedSent = []
  const device = {
    ...DISPLAY,
    bounds: { ...DISPLAY.bounds },
    generation: 5,
    windowId: DISPLAY.windowId,
  }
  const currentMeta = () => ({
    package: device.package, user: device.user, displayId: device.displayId,
    displayInstance: device.displayInstance, generation: device.generation,
    windowId: device.windowId, displayWidth: device.displayWidth, displayHeight: device.displayHeight,
    bounds: { ...device.bounds },
  })
  const tools = [
    'phone_list_apps', 'phone_launch_app', 'phone_list_elements', 'phone_tap',
    'phone_scroll', 'phone_type_text', 'phone_clear_text', 'phone_back', 'phone_observe',
  ]
  const invoke = createDispatcher({
    session: { async claim() { return {token: 'turn'} } },
    transport: {
      async rpc() { return {schemaVersion: 1, tools} },
      async call(name, args, bound) {
        if (name === 'phone_list_apps') {
          return {content: {ok: true, apps: [{package: PACKAGE, user: APP_USER, label: 'Probe', cuaIdentity: { id: 'c'.repeat(64), persistable: false }}]}}
        }
        if (name === 'phone_launch_app') {
          launched++
          return {content: {ok: true, dispatched: true, currentApp: PACKAGE}, androidUse: currentMeta()}
        }
        assert.equal(name, 'phone_list_elements')
        expectedSent.push(bound.androidUse?.windowId)
        return {images: [], content: {
          ok: true, currentApp: PACKAGE, snapshotId: 'snap-' + (++snapshots),
          elements: [{ref: '@e1', role: 'button', name: 'Probe', clickable: true}],
        }, androidUse: currentMeta()}
      },
    },
  })
  const { appHandle } = await invoke(binding, {method: 'getApp', params: {selector: 'Probe'}})
  await invoke(binding, {method: 'launchApp', params: {appHandle}})
  const [first] = await invoke(binding, {method: 'listWindows', params: {appHandle}})
  assert.match(first.windowId, /^android-window-/)
  const initial = await invoke(binding, {method: 'getState', params: {appHandle, windowId: first.windowId}})
  assert.match(initial.tree, /@e1/)

  device.windowId = 'display:3:user:2:window:win-2'
  device.generation = 6
  const recovered = await invoke(binding, {method: 'getState', params: {appHandle, windowId: first.windowId}})
  assert.equal(recovered.windowId, first.windowId)
  assert.match(recovered.tree, /@e1/)
  const [successor] = await invoke(binding, {method: 'listWindows', params: {appHandle}})
  assert.equal(successor.windowId, first.windowId)
  assert.equal(launched, 1)
  assert.equal(expectedSent[0], DISPLAY.windowId)
  assert.equal(expectedSent[1], DISPLAY.windowId)
})

test('official CUA bridge keeps stable refs over screenshot, window listing and coordinate input', async () => {
  const { connectCua } = await import('@deepseek-ai/dsh-cua/bridge')
  const deck = await startFakeDeck(true)
  let hostHandle
  try {
    hostHandle = await createRealHost({ url: deck.url, authorization: AUTH, webHost: WEB_HOST })
    const { ctx, agent } = hostHandle
    ctx.emit('session/event', agent.session, { type: 'turn/start' })
    ctx.emit('session/event', agent.session, { type: 'user/message', data: { source: { kind: 'user' } } })
    let id = 0
    const api = connectCua(() => async operation => {
      const { results } = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: 'web-' + (++id), name: 'cua', arguments: JSON.stringify(operation) }],
        signal: new AbortController().signal, agent,
      })
      const result = results[0].result
      if (result.isError) throw new Error(JSON.stringify(result))
      if (operation.method !== 'screenshot') return result.value
      const { attachment } = result.content.find(block => block.type === 'image')
      return { attachmentId: 'test', path: 'screen.png', width: attachment.width, height: attachment.height }
    })
    const app = await api.getApp('Probe')
    const [window] = await app.getWindows()
    const win = await app.getWindow(window.windowId)
    const taps = () => deck.device.calls.filter(call => call.name === 'phone_tap')
    for (const target of ['r1', [300, 400]]) {
      assert.match(await win.getAccessibilityTree(), /Mark probe/)
      const snapshot = deck.device.snapshot
      await win.getScreenshot()
      assert.equal(deck.device.snapshot, snapshot)
      assert.equal((await win.click(target)).dispatched, true)
    }
    assert.equal(taps().length, 2)
    assert.equal(taps()[0].args.ref, 'r1')
    assert.deepEqual(taps()[1].args, { x: 400, y: 300, clicks: 1 })
    // A screenshot preserves the tree, listing windows does not invalidate
    // stable ids, and a later element click re-resolves on the device.
    await win.getAccessibilityTree()
    await win.getScreenshot()
    await app.getWindows()
    assert.equal((await win.click('r1')).dispatched, true)
    assert.equal(taps().length, 3)
    await win.getAccessibilityTree()
    assert.equal((await win.click('r1')).dispatched, true)
    assert.equal(taps().length, 4)
    // A failed screenshot verification after a dispatched action must not replay the tap.
    deck.device.changedAfterTap = true
    await win.getAccessibilityTree()
    await assert.rejects(win.getScreenshot(), /phone_screen_changed/)
    assert.equal(taps().length, 4)
    deck.device.changedAfterTap = false
    const [current] = await app.getWindows()
    const refreshed = await app.getWindow(current.windowId)
    assert.match(await refreshed.getAccessibilityTree(), /Mark probe/)
    assert.equal(taps().length, 4)
    ctx.emit('session/event', agent.session, { type: 'turn/end' })
  } finally {
    if (hostHandle) await hostHandle.ctx.fiber.dispose()
    await deck.close()
  }
})

test('upstream CUA alone remembers decisions and restores asking without granting access', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const consent = { dir: await mkdtemp(join(tmpdir(), 'android-use-')), decision: 'Deny' }
  const deck = await startFakeDeck()
  let hostHandle
  try {
    hostHandle = await createRealHost({url: deck.url, authorization: AUTH, webHost: WEB_HOST}, consent)
    const { ctx, agent, approvals } = hostHandle
    ctx.emit('session/event', agent.session, { type: 'user/message', data: { source: { kind: 'user' } } })
    let sequence = 0
    const select = async () => {
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: 'select-' + ++sequence, name: 'cua',
          arguments: JSON.stringify({ method: 'getApp', params: { selector: 'Probe' } }) }],
        signal: new AbortController().signal, agent,
      })
      return batch.results[0].result
    }
    const access = ctx.get('cuaAccess')
    assert.equal((await select()).isError, true)
    assert.equal(approvals.length, 1)
    assert.equal((await access.applications()).blockedApps.length, 0)
    consent.decision = 'Always deny'
    assert.equal((await select()).isError, true)
    assert.equal(approvals.length, 2)
    const denied = await access.applications()
    assert.equal(denied.blockedApps.length, 1)
    assert.equal((await select()).isError, true)
    assert.equal(approvals.length, 2)
    await access.retryApproval(denied.blockedApps[0].id)
    assert.equal((await access.applications()).blockedApps.length, 0)
    assert.equal(deck.device.launches, 0)
    consent.decision = 'Always allow'
    const approved = await select()
    assert.equal(approved.isError, false, JSON.stringify(approved.error))
    assert.equal(approvals.length, 3)
    const allowed = await access.applications()
    assert.equal(allowed.allowedApps.length, 1)
    await access.revoke(allowed.allowedApps[0].id)
    assert.equal((await access.applications()).allowedApps.length, 0)
    assert.equal((await select()).isError, false)
    assert.equal(approvals.length, 3, 'already authorized conversation continues')
  } finally {
    if (hostHandle) await hostHandle.ctx.fiber.dispose()
    await deck.close()
    await rm(consent.dir, {recursive: true, force: true})
  }
})

test('Cordis owns the registry and no phone connection is opened while its slot is unavailable', async () => {
  for (const registry of [undefined, { providerName: 'already-active' }]) {
    let opened = 0
    let start
    const host = {
      inject(names, use) {
        assert.ok(names.includes('cuaEnabled') && names.includes('computerUse'))
        start = use
      },
      get(name) {
        if (name === 'computerUse') return registry
        if (name === 'deckPhoneBridge') return { open() { opened++ } }
      },
    }
    apply(host)
    assert.equal(opened, 0)
    await start(host)
    assert.equal(opened, 0)
  }
  assert.deepEqual(inject, ['deckPhoneBridge'])
})

test('top-level Android provider releases its slot and tools on every CUA switch cycle', async t => {
  const deck = await startFakeDeck()
  t.after(() => deck.close())
  const { ctx, agent, toggle } = await createRealHost({ url: deck.url, authorization: AUTH, webHost: WEB_HOST })
  t.after(() => ctx.fiber.dispose())
  const count = () => ctx.tools.getAll(agent).filter(tool => tool.name === 'cua').length
  for (const on of [false, true, false, true]) {
    toggle(on)
    for (let i = 0; i < 100 && (count() !== Number(on) || Boolean(ctx.computerUse.providerName) !== on); i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(ctx.computerUse.providerName, on ? 'dsh-cua' : undefined)
    assert.equal(count(), Number(on))
  }
})
