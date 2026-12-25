import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash, createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { connectCua } from '@deepseek-ai/dsh-cua/bridge'
import { CAPABILITIES } from '../lib/cua/provider.js'
import { createDispatcher } from '../lib/cua/operations.js'
import { createDeckTransport } from '../lib/transport.js'

const WEB_HOST = '0123456789abcdef0123456789abcdef'
const AUTH = 'test-only-deck-auth-secret'
const PACKAGE = 'com.example.probe'
const APP_USER = 2
const DISPLAY = {
  package: PACKAGE,
  user: APP_USER,
  displayId: 3,
  displayInstance: 'test-display-3',
  generation: 5,
  windowId: 'win-1',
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
    signature, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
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
  if (options.androidUse !== undefined) result.structuredContent = { androidUse: options.androidUse }
  return result
}

function metadataOf(device) {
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

function sameTarget(actual, expected, requireWindow) {
  if (!actual || !expected) return false
  if (actual.package !== expected.package || actual.user !== expected.user) return false
  if (actual.displayId !== expected.displayId || actual.displayId < 0 ||
      (actual.displayId === 0 && !/^main:0:gen:[0-9]+$/.test(actual.displayInstance))) return false
  if (expected.displayInstance !== undefined && actual.displayInstance !== expected.displayInstance) return false
  if (!requireWindow) return expected.generation <= actual.generation
  if (expected.generation !== actual.generation) return false
  if (expected.windowId !== actual.windowId) return false
  if (expected.displayWidth !== actual.displayWidth || expected.displayHeight !== actual.displayHeight) return false
  return JSON.stringify(expected.bounds) === JSON.stringify(actual.bounds)
}

function requiresMetadataError(device, expected) {
  if (!expected) return null
  if (expected.package !== device.package || expected.user !== device.user ||
      expected.displayId !== device.displayId ||
      (expected.displayInstance !== undefined && expected.displayInstance !== device.displayInstance)) {
    return 'phone_target_changed'
  }
  return null
}

function elementsFor(device) {
  switch (device.page) {
    case 'popup':
      return [
        { ref: '@e1', role: 'button', name: 'Open list', clickable: true },
        { ref: '@e92', role: 'button', name: 'Close popup', clickable: true },
        { ref: '@e93', role: 'text', name: 'Popup', actionableParent: '@e92' },
      ]
    case 'home':
      return [
        { ref: '@e1', role: 'button', name: 'Open list', clickable: true },
        { ref: '@e2', role: 'text', name: 'Popup closed' },
      ]
    case 'list':
      return [
        { ref: '@e20', role: 'text', name: 'List page' },
        { ref: '@e30', role: 'button', name: 'Check in', clickable: true },
      ]
    case 'checked':
    default:
      return [
        { ref: '@e20', role: 'text', name: 'List page' },
        { ref: '@e31', role: 'text', name: 'Checked in: 1 day' },
      ]
  }
}

async function startWebDeck(options = {}) {
  const device = {
    ...DISPLAY,
    bounds: { ...DISPLAY.bounds },
    launched: false,
    launchWindowReady: true,
    page: options.page ?? 'popup',
    snapshot: 0,
    taps: 0,
    launches: 0,
    elementsCalls: 0,
    observes: 0,
    calls: [],
    switchOnOpenList: options.switchOnOpenList === true,
    failObserveAfterTap: options.failObserveAfterTap === true ? 1 : 0,
    denyListApps: options.denyListApps === true,
    denyLaunch: options.denyLaunch === true,
    extraWindow: options.extraWindow === true,
    crossApp: options.crossApp === true,
    ambiguousApp: options.ambiguousApp === true,
    nextWindowId: options.nextWindowId ?? 'win-2',
  }
  const tools = [
    'hand_to_user', 'phone_list_apps', 'phone_launch_app', 'phone_observe',
    'phone_list_elements', 'phone_tap', 'phone_scroll', 'phone_type_text',
    'phone_clear_text', 'phone_back',
  ]
  const windowEntries = () => {
    const base = {
      windowId: device.windowId,
      appName: 'Probe',
      title: 'Probe',
      bounds: { ...device.bounds },
      isOnScreen: true,
      onCurrentSpace: null,
    }
    if (!device.extraWindow) return undefined
    return [
      base,
      {
        ...base,
        windowId: `${device.windowId}-extra`,
        title: 'Probe extra',
      },
    ]
  }
  const observationContent = (device, extra = {}) => {
    const content = {
      ok: true,
      currentApp: device.package,
      snapshotId: `snap-${device.snapshot}`,
      screenChangedDuringRead: false,
      viewport: { width: device.displayWidth, height: device.displayHeight },
      truncated: false,
      elements: elementsFor(device),
      ...extra,
    }
    if (device.extraWindow) content.windows = windowEntries()
    return content
  }
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (req.headers.authorization !== AUTH) {
        res.writeHead(401)
        res.end()
        return
      }
      const signature = createHmac('sha256', AUTH).update(raw).digest('hex')
      if (req.headers['x-deck-signature'] !== signature ||
          req.headers['x-deck-session'] !== `${WEB_HOST}.session-a`) {
        res.writeHead(401)
        res.end()
        return
      }
      const body = JSON.parse(raw)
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
      if (body.method === 'deck/claimTurn' || body.method === 'deck/releaseTurn') {
        reply({})
        return
      }
      if (body.method !== 'tools/call') {
        res.writeHead(400)
        res.end()
        return
      }
      const name = params.name
      const args = params.arguments || {}
      const expected = meta.androidUse
      device.calls.push({ name, args: { ...args }, expected: expected ? { ...expected } : undefined })
      const fail = (error) => reply(toolResult({ ok: false, error }))
      if (name === 'phone_list_apps') {
        if (device.denyListApps) return fail('phone_permission_denied')
        const apps = device.ambiguousApp
          ? [
              { package: PACKAGE, label: 'Probe', user: APP_USER },
              { package: PACKAGE, label: 'Probe', user: 10 },
            ]
          : [{ package: PACKAGE, label: 'Probe', user: APP_USER }]
        for (const app of apps) {
          app.cuaIdentity = { id: createHash('sha256').update(app.package + '/' + app.user).digest('hex'), persistable: false }
        }
        return reply(toolResult({ ok: true, apps }))
      }
      if (name === 'phone_launch_app') {
        if (device.denyLaunch) return fail('phone_permission_denied')
        if (expected) {
          const targetError = requiresMetadataError(device, expected)
          if (targetError) return fail(targetError)
        }
        device.launches += 1
        device.launched = true
        if (options.loseLaunchReplyOnce === true && device.launches === 1) {
          device.launchWindowReady = false
          return fail('phone_execution_unconfirmed')
        }
        device.launchWindowReady = true
        if (options.loseLaunchReply) return fail('phone_execution_unconfirmed')
        return reply(toolResult({ ok: true, currentApp: device.package, dispatched: true }, {
          androidUse: metadataOf(device),
        }))
      }
      if (name === 'phone_list_elements') {
        if (!device.launched) return fail('no_app_open')
        if (!device.launchWindowReady) return fail('phone_app_not_ready')
        if (expected) {
          const targetError = requiresMetadataError(device, expected)
          if (targetError) return fail(targetError)
        }
        if (meta.windowOnly) {
          device.windowQueries = (device.windowQueries ?? 0) + 1
          return reply(toolResult({ ok: true, currentApp: device.package }, { androidUse: metadataOf(device) }))
        }
        device.elementsCalls += 1
        device.snapshot += 1
        const content = observationContent(device, device.crossApp ? { currentApp: 'com.example.other' } : {})
        return reply(toolResult(content, { androidUse: metadataOf(device) }))
      }
      if (name === 'phone_observe') {
        if (!device.launched) return fail('no_app_open')
        if (device.failObserveAfterTap > 0) {
          device.failObserveAfterTap -= 1
          device.observes += 1
          return fail('phone_observe_failed')
        }
        if (expected) {
          const targetError = requiresMetadataError(device, expected)
          if (targetError) return fail(targetError)
        }
        device.observes += 1
        device.snapshot += 1
        const content = observationContent(device, {
          windowId: device.windowId,
          width: device.bounds.width,
          height: device.bounds.height,
          screenshotId: device.observes,
          ...(device.crossApp ? { currentApp: 'com.example.other' } : {}),
        })
        return reply(toolResult(content, {
          images: [{ data: pngData(device.bounds.width, device.bounds.height), mimeType: 'image/png' }],
          androidUse: metadataOf(device),
        }))
      }
      if (name === 'phone_tap' || name === 'phone_scroll' || name === 'phone_type_text' ||
          name === 'phone_clear_text' || name === 'phone_back') {
        if (!device.launched) return fail('no_app_open')
        if (!expected) return fail('android_use_required')
        const targetError = requiresMetadataError(device, expected)
        if (targetError) return fail(targetError)
        if (args.ref !== undefined && !/^@e\d+$/.test(String(args.ref))) return fail('ref_expired')
        if (name === 'phone_tap') {
          device.taps += 1
          if (device.page === 'popup' && args.ref === '@e92') {
            device.page = 'home'
          } else if (device.page === 'home' && args.ref === '@e1') {
            if (device.switchOnOpenList) {
              device.windowId = device.nextWindowId
              device.generation += 1
              device.page = 'list'
            } else {
              device.page = 'list'
            }
          } else if (device.page === 'list' && args.ref === '@e30') {
            device.page = 'checked'
          }
          if (device.failObserveAfterTap > 0) {
            // Leave the failure to the next phone_observe capture.
          }
        }
        return reply(toolResult({ ok: true, dispatched: true, currentApp: device.package }))
      }
      return fail('unknown_tool')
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

function createBridge(deck) {
  const binding = {
    agent: { session: { id: 'session-a', header: { origin: 'user', cwd: '/work/project' } } },
    sessionId: 'session-a',
    hostId: WEB_HOST,
    cwd: '/work/project',
    origin: 'user',
  }
  const transport = createDeckTransport({
    url: deck.url,
    authorization: AUTH,
    webHost: WEB_HOST,
  })
  const dispatch = createDispatcher({
    transport,
    session: {
      async claim() { return { token: 'test-turn' } },
      track() {},
    },
  })
  let shotNumber = 0
  const callTool = async (operation) => {
    if (operation.method === 'getApp') {
      const selected = await dispatch(binding, operation)
      if (selected.running) return selected
      // Mirror the host CUA consent path: upstream getApp launches an
      // application reported as not running, then returns running=true.
      const launched = await dispatch(binding, { method: 'launchApp', params: { appHandle: selected.appHandle } })
      return { ...selected, running: launched.running, launched: launched.dispatched !== false }
    }
    const result = await dispatch(binding, operation)
    if (operation.method === 'getCapabilities') {
      return { ...CAPABILITIES, ...result, methods: [...CAPABILITIES.methods] }
    }
    if (operation.method === 'screenshot') {
      shotNumber += 1
      return {
        attachmentId: `attachment-${shotNumber}`,
        path: `/tmp/cua-shot-${shotNumber}.png`,
        width: result.pixelWidth,
        height: result.pixelHeight,
        ...result,
      }
    }
    return result
  }
  const cua = connectCua(() => callTool)
  return {
    cua,
    dispatch,
    binding,
    close: async () => {
      await transport.close()
      await deck.close()
    },
  }
}

async function openProbe(deck) {
  const bridge = createBridge(deck)
  const found = await bridge.cua.findApps('Probe')
  assert.equal(found.length, 1)
  const app = await bridge.cua.getApp(found[0].id)
  const windows = await app.getWindows()
  assert.equal(windows.length, 1)
  const win = await app.getWindow(windows[0].windowId)
  return { ...bridge, app, win, windowId: windows[0].windowId }
}

test('PTC bridge shares tree and screenshot state and accepts stable element clicks', async () => {
  const deck = await startWebDeck()
  let bridge
  try {
    bridge = await openProbe(deck)
    const { cua, app, win } = bridge
    assert.equal(deck.device.calls.some(call => call.name === 'phone_screenshot'), false)
    assert.equal(deck.device.launches, 1)

    const again = await cua.getApp(PACKAGE)
    assert.equal(again.appHandle, app.appHandle)
    assert.equal(deck.device.launches, 1)
    const relaunch = await app.launch()
    assert.deepEqual(relaunch, { dispatched: false })
    assert.equal(deck.device.launches, 1)

    // A screenshot does not invalidate the tree; element input is resolved
    // against the current screen by the device-facing layer.
    const tree1 = await win.getAccessibilityTree()
    assert.match(tree1, /\[@e92\] button "Close popup"/)
    const shot1 = await win.getScreenshot()
    assert.equal(shot1.width, DISPLAY.bounds.width)
    assert.equal(shot1.height, DISPLAY.bounds.height)
    const tapsBefore = deck.device.taps
    assert.deepEqual(await win.click('@e92'), { dispatched: true })
    assert.equal(deck.device.taps, tapsBefore + 1)
    const state = await win.getAccessibilityTree()
    assert.match(state, /Popup closed/)

    // Coordinate input after a screenshot uses the verified window geometry.
    await win.getScreenshot()
    assert.deepEqual(await win.click([50, 60]), { dispatched: true })
    assert.equal(deck.device.taps, tapsBefore + 2)
  } finally {
    if (bridge) await bridge.close()
    else await deck.close()
  }
})

test('PTC bridge accepts a tree across window listing and rejects wrong element prefixes', async () => {
  const deck = await startWebDeck()
  let bridge
  try {
    bridge = await openProbe(deck)
    const { app, win } = bridge
    await win.getAccessibilityTree()
    const windows = await app.getWindows()
    assert.equal(windows.length, 1)
    const taps = deck.device.taps
    for (const bad of ['e92', '[@e92]', ' @e92', '@e92 ']) {
      await assert.rejects(win.click(bad), error => ['STALE_REFERENCE', 'INVALID_ARGUMENT', 'ref_expired', 'phone_ref_expired'].includes(error.code))
    }
    assert.equal(deck.device.taps, taps)
    // Listing windows no longer invalidates the tree or the logical window.
    const ok = await win.click('@e92')
    assert.deepEqual(ok, { dispatched: true })
    assert.equal(deck.device.taps, taps + 1)
  } finally {
    if (bridge) await bridge.close()
    else await deck.close()
  }
})

test('PTC bridge transparently follows an Accessibility window replacement inside the app', async () => {
  const deck = await startWebDeck({ switchOnOpenList: true })
  let bridge
  try {
    bridge = await openProbe(deck)
    const { app, win } = bridge
    const originalWindowId = win.windowId
    await win.getAccessibilityTree()
    await win.click('@e92')
    await win.getAccessibilityTree()
    const opened = await win.click('@e1')
    assert.deepEqual(opened, { dispatched: true })
    assert.equal(deck.device.windowId, 'win-2')

    // Same logical window: no new getWindows/getWindow step is required.
    const tree = await win.getAccessibilityTree()
    assert.match(tree, /\[@e30\] button "Check in"/)
    assert.equal(win.windowId, originalWindowId)
    const windows = await app.getWindows()
    assert.equal(windows.length, 1)
    assert.equal(windows[0].windowId, originalWindowId)

    const before = deck.device.taps
    assert.deepEqual(await win.click('@e30'), { dispatched: true })
    assert.equal(deck.device.taps, before + 1)
    const readback = await win.getAccessibilityTree()
    assert.match(readback, /Checked in: 1 day/)
    assert.equal(deck.device.page, 'checked')
  } finally {
    if (bridge) await bridge.close()
    else await deck.close()
  }
})

test('PTC bridge click success followed by first screenshot failure dispatches only one click', async () => {
  const deck = await startWebDeck({ failObserveAfterTap: true })
  let bridge
  try {
    bridge = await openProbe(deck)
    const { win } = bridge
    await win.getAccessibilityTree()
    assert.deepEqual(await win.click('@e92'), { dispatched: true })
    assert.equal(deck.device.taps, 1)
    await assert.rejects(win.getScreenshot(), error => error.code === 'phone_observe_failed')
    assert.equal(deck.device.taps, 1)
    // A dispatched action must be observed before another input; failed
    // screenshot does not confirm it.
    await assert.rejects(win.click('@e92'), error =>
      ['STALE_SNAPSHOT', 'NEEDS_OBSERVATION', 'NEEDS_SCREENSHOT', 'phone_execution_unconfirmed'].includes(error.code))
    assert.equal(deck.device.taps, 1)
    const state = await win.getAccessibilityTree()
    assert.match(state, /Popup closed/)
  } finally {
    if (bridge) await bridge.close()
    else await deck.close()
  }
})

test('PTC bridge stops on denied authorization, ambiguous app and cross-app metadata', async () => {
  // Denied application list authorization.
  const denied = await startWebDeck({ denyListApps: true })
  const deniedBridge = createBridge(denied)
  try {
    await assert.rejects(deniedBridge.cua.findApps('Probe'), error => error.code === 'phone_permission_denied')
    assert.equal(denied.device.taps, 0)
    assert.equal(denied.device.launches, 0)
  } finally {
    await deniedBridge.close()
  }

  // Ambiguous application selector (same package in two Android users).
  const ambiguous = await startWebDeck({ ambiguousApp: true })
  const ambiguousBridge = createBridge(ambiguous)
  try {
    const found = await ambiguousBridge.cua.findApps('Probe')
    assert.equal(found.length, 2)
    await assert.rejects(ambiguousBridge.cua.getApp(PACKAGE), error => error.code === 'AMBIGUOUS_APP')
    assert.equal(ambiguous.device.launches, 0)
    assert.equal(ambiguous.device.taps, 0)
  } finally {
    await ambiguousBridge.close()
  }

  // Extra native windows are merged behind one logical app window handle.
  const multiple = await startWebDeck({ extraWindow: true })
  const multipleBridge = createBridge(multiple)
  try {
    await multipleBridge.cua.findApps('Probe')
    const app = await multipleBridge.cua.getApp(PACKAGE)
    const windows = await app.getWindows()
    assert.equal(windows.length, 1)
    assert.match(windows[0].windowId, /^android-window-/)
    assert.equal(multiple.device.taps, 0)
  } finally {
    await multipleBridge.close()
  }

  // Metadata or content that names another application stops the operation.
  const cross = await startWebDeck({ crossApp: true })
  const crossBridge = createBridge(cross)
  try {
    await crossBridge.cua.findApps('Probe')
    const app = await crossBridge.cua.getApp(PACKAGE)
    const windows = await app.getWindows()
    const win = await app.getWindow(windows[0].windowId)
    await assert.rejects(win.getAccessibilityTree(), error => error.code === 'TARGET_MISMATCH')
    const taps = cross.device.taps
    assert.equal(cross.device.taps, taps)
  } finally {
    await crossBridge.close()
  }
})

test('PTC reselects an exited application through host auto-launch only', async () => {
  const deck = await startWebDeck()
  const bridge = await openProbe(deck)
  try {
    deck.device.launchWindowReady = false
    assert.deepEqual(await bridge.app.getWindows(), [])
    assert.equal(deck.device.launches, 1)
    const next = await bridge.cua.getApp(PACKAGE)
    assert.equal(deck.device.launches, 2)
    assert.equal((await next.getWindows()).length, 1)
    assert.equal(deck.device.elementsCalls, 0)
    assert.equal(deck.device.taps, 0)
  } finally {
    await bridge.close()
  }
})

test('PTC can recover a lost launch reply through getApp without launching twice or arming input', async () => {
  const deck = await startWebDeck({ loseLaunchReply: true })
  const bridge = createBridge(deck)
  try {
    const { cua } = bridge
    const [found] = await cua.findApps('Probe')
    await assert.rejects(cua.getApp(found.id), { code: 'phone_execution_unconfirmed' })
    assert.equal(deck.device.elementsCalls, 0)
    const app = await cua.getApp(found.id)
    const [window] = await app.getWindows()
    const win = await app.getWindow(window.windowId)
    assert.equal(deck.device.launches, 1)
    assert.equal(deck.device.windowQueries, 2)
    assert.equal(deck.device.elementsCalls, 0)
    await assert.rejects(win.click([12, 16]), { code: 'NEEDS_OBSERVATION' })
    assert.equal(deck.device.taps, 0)
    assert.match(await win.getAccessibilityTree(), /Close popup/)
    assert.deepEqual(await win.click('@e92'), { dispatched: true })
    assert.equal(deck.device.launches, 1)
    assert.equal(deck.device.taps, 1)
  } finally {
    await bridge.close()
  }
})

test('PTC recovers a lost launch reply when no window appeared', async () => {
  const deck = await startWebDeck({ loseLaunchReplyOnce: true })
  const bridge = createBridge(deck)
  try {
    const { cua } = bridge
    const [found] = await cua.findApps('Probe')
    await assert.rejects(cua.getApp(found.id), { code: 'phone_execution_unconfirmed' })
    const app = await cua.getApp(found.id)
    const [window] = await app.getWindows()
    const win = await app.getWindow(window.windowId)
    assert.equal(deck.device.launches, 2)
    assert.match(await win.getAccessibilityTree(), /Close popup/)
  } finally {
    await bridge.close()
  }
})
