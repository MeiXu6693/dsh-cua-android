import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { createDeckTransport } from '../lib/transport.js'
import { createDispatcher } from '../lib/cua/operations.js'

const WEB_HOST = '0123456789abcdef0123456789abcdef'
const AUTH = 'test-auth-secret-value'
const PACKAGE = 'com.example.probe'
const binding = {
  agent: { session: { id: 'session-a', header: { origin: 'user', cwd: '/work/project' } } },
  sessionId: 'session-a',
  hostId: WEB_HOST,
  cwd: '/work/project',
  origin: 'user',
}

function startServer(handler) {
  return new Promise(resolve => {
    const server = createServer((req, res) => {
      const chunks = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => {
        let parsed = null
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {}
        Promise.resolve(handler({ req, parsed, res })).catch(error => {
          res.writeHead(500)
          res.end(String(error))
        })
      })
    })
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        url: `http://127.0.0.1:${port}/mcp`,
        close: () => new Promise(done => server.close(done)),
      })
    })
  })
}

function reply(res, id, result) {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
}

function toolResult(payload, metadata) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: metadata === undefined ? {} : { androidUse: metadata },
    isError: false,
  }
}

function caps(targetValidationVersion) {
  return {
    schemaVersion: 1,
    androidUseVersion: 1,
    ...(targetValidationVersion === undefined ? {} : { targetValidationVersion }),
    tools: [
      'phone_list_apps', 'phone_launch_app', 'phone_list_elements',
      'phone_tap', 'phone_scroll', 'phone_type_text', 'phone_clear_text', 'phone_back',
      'phone_screenshot',
    ],
  }
}

function metadata(generation = 1, windowId = 'win-1') {
  return {
    package: PACKAGE, user: 0, displayId: 2, generation, windowId,
    displayWidth: 1080, displayHeight: 1920,
    bounds: { x: 0, y: 0, width: 1080, height: 1920 },
  }
}

function statePayload(overrides = {}) {
  return {
    ok: true,
    currentApp: PACKAGE,
    snapshotId: 'snap-1',
    elements: [{ ref: '0x1', elementId: 'e1', role: 'button', name: 'Go', clickable: true }],
    truncated: false,
    screenChangedDuringRead: true,
    stability: 'unverified',
    ...overrides,
  }
}

function setupServer(state) {
  return startServer(({ parsed, res }) => {
    state.seen.push(parsed)
    if (parsed.method === 'phone/capabilities') {
      reply(res, parsed.id, caps(state.targetValidationVersion))
      return
    }
    if (parsed.method !== 'tools/call') {
      reply(res, parsed.id, {})
      return
    }
    const name = parsed.params.name
    const meta = parsed.params._meta || {}
    const current = state.metadata
    if (name === 'phone_list_apps') {
      reply(res, parsed.id, toolResult({
        apps: [{ package: PACKAGE, label: 'Probe', cuaIdentity: { id: 'a'.repeat(64), persistable: true } }],
      }))
      return
    }
    if (name === 'phone_launch_app') {
      reply(res, parsed.id, toolResult({ ok: true, currentApp: PACKAGE, launched: true }, current))
      return
    }
    if (name === 'phone_list_elements' && meta.targetValidation?.mode === 'windows') {
      if (state.rejectWindows) {
        reply(res, parsed.id, toolResult({ ok: false, error: 'phone_screen_changed' }, current))
        return
      }
      reply(res, parsed.id, toolResult({
        ok: true,
        windows: [{
          windowId: current.windowId, appName: PACKAGE, title: '', bounds: { ...current.bounds },
          isOnScreen: true, onCurrentSpace: null,
        }],
      }, current))
      return
    }
    if (name === 'phone_list_elements') {
      if (state.rejectState) {
        reply(res, parsed.id, toolResult({ ok: false, error: 'phone_screen_changed' }, current))
        return
      }
      const changed = state.changed !== false
      reply(res, parsed.id, toolResult(statePayload({
        screenChangedDuringRead: changed,
        ...(changed ? {} : { stability: undefined }),
      }), current))
      return
    }
    if (state.dropInput && ['phone_tap', 'phone_scroll', 'phone_type_text', 'phone_clear_text', 'phone_back'].includes(name)) {
      res.socket.destroy()
      return
    }
    if (state.inputResponses.length > 0) {
      reply(res, parsed.id, toolResult(state.inputResponses.shift(), current))
      return
    }
    reply(res, parsed.id, toolResult({ ok: true, dispatched: true, targetEffect: 'CONFIRMED' }, current))
  })
}

async function invokeWithServer(server, fn) {
  const transport = createDeckTransport({ url: server.url, authorization: AUTH, webHost: WEB_HOST })
  const dispatch = createDispatcher({
    transport,
    session: { async claim() { return { token: 'turn-1' } } },
  })
  try {
    return await fn(dispatch, transport)
  } finally {
    await transport.close()
    await server.close()
  }
}

test('negotiated target flow splits windows/state/input and never exposes device effects', async () => {
  const state = {
    targetValidationVersion: 1,
    metadata: metadata(),
    seen: [],
    inputResponses: [
      { ok: true, dispatched: true, targetEffect: 'CONFIRMED' },
      { ok: true, dispatched: true, targetEffect: 'CONFIRMED' },
      { ok: true, dispatched: true, targetEffect: 'CONFIRMED' },
      { ok: true, dispatched: true, targetEffect: 'CONFIRMED' },
    ],
  }
  const server = await setupServer(state)
  await invokeWithServer(server, async dispatch => {
    const capabilities = await dispatch(binding, { method: 'getCapabilities', params: {} })
    assert.equal(capabilities.androidUseVersion, 1)
    assert.equal('targetValidationVersion' in capabilities, false)
    const app = await dispatch(binding, { method: 'getApp', params: { selector: PACKAGE } })
    await dispatch(binding, { method: 'launchApp', params: { appHandle: app.appHandle, _meta: { targetValidation: { version: 1, mode: 'windows' } } } })

    const windows = await dispatch(binding, { method: 'listWindows', params: { appHandle: app.appHandle } })
    assert.deepEqual(windows, [{
      windowId: 'win-1', appName: PACKAGE, title: '', bounds: { x: 0, y: 0, width: 1080, height: 1920 },
      isOnScreen: true, onCurrentSpace: null,
    }])
    const windowCall = state.seen.filter(entry => entry.params?.name === 'phone_list_elements').at(-1)
    assert.deepEqual(windowCall.params._meta.targetValidation, { version: 1, mode: 'windows' })
    assert.deepEqual(windowCall.params.arguments, {})

    const observed = await dispatch(binding, {
      method: 'getState',
      params: { appHandle: app.appHandle, _meta: { targetValidation: { version: 1, mode: 'windows' } } },
    })
    assert.equal(observed.snapshotId, 'snap-1')
    assert.match(observed.tree, /Content changed while reading/)
    const stateCall = state.seen.filter(entry => entry.params?.name === 'phone_list_elements').at(-1)
    assert.deepEqual(stateCall.params._meta.targetValidation, { version: 1, mode: 'state' })

    const click = await dispatch(binding, {
      method: 'click',
      params: { appHandle: app.appHandle, elementId: 'e1', snapshotId: 'snap-1' },
    })
    assert.deepEqual(click, { dispatched: true })
    const tapCall = state.seen.filter(entry => entry.params?.name === 'phone_tap').at(-1)
    assert.deepEqual(tapCall.params._meta.targetValidation, { version: 1, mode: 'input' })
    assert.deepEqual(tapCall.params.arguments, { ref: '0x1', snapshotId: 'snap-1', clicks: 1 })

    // AFTER_ELEMENT allows only a scroll, not another element click.
    const scroll = await dispatch(binding, {
      method: 'scroll',
      params: {
        appHandle: app.appHandle, x: 100, y: 100,
        deltaLinesX: 0, deltaLinesY: -3,
      },
    })
    assert.deepEqual(scroll, { dispatched: true })
    const scrollCall = state.seen.filter(entry => entry.params?.name === 'phone_scroll').at(-1)
    assert.deepEqual(scrollCall.params._meta.targetValidation, { version: 1, mode: 'input' })
    assert.deepEqual(scrollCall.params.arguments, { direction: 'down', amount: 3, x: 93, y: 52 })

    // AFTER_SCROLL allows same-container scroll and a verified click, not coordinates.
    await dispatch(binding, {
      method: 'scroll',
      params: { appHandle: app.appHandle, x: 100, y: 100, deltaLinesX: -2, deltaLinesY: 0 },
    })
    await dispatch(binding, {
      method: 'click',
      params: { appHandle: app.appHandle, elementId: 'e1', snapshotId: 'snap-1' },
    })
    const beforeCoordinate = state.seen.filter(entry => entry.params?.name === 'phone_tap').length
    await assert.rejects(dispatch(binding, {
      method: 'click',
      params: { appHandle: app.appHandle, x: 100, y: 100 },
    }), error => error.code === 'STALE_SNAPSHOT')
    assert.equal(state.seen.filter(entry => entry.params?.name === 'phone_tap').length, beforeCoordinate)
  })
})

test('a dispatched response without targetEffect is unknown and blocks replay', async () => {
  const state = {
    targetValidationVersion: 1,
    metadata: metadata(),
    seen: [],
    inputResponses: [
      { ok: true, dispatched: true },
    ],
  }
  const server = await setupServer(state)
  await invokeWithServer(server, async dispatch => {
    await dispatch(binding, { method: 'getCapabilities', params: {} })
    const app = await dispatch(binding, { method: 'getApp', params: { selector: PACKAGE } })
    await dispatch(binding, { method: 'launchApp', params: { appHandle: app.appHandle } })
    await dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle } })
    await dispatch(binding, {
      method: 'click',
      params: { appHandle: app.appHandle, elementId: 'e1', snapshotId: 'snap-1' },
    })
    const before = state.seen.filter(entry => entry.params?.name === 'phone_scroll').length
    await assert.rejects(dispatch(binding, {
      method: 'scroll',
      params: { appHandle: app.appHandle, x: 100, y: 100, deltaLinesX: 0, deltaLinesY: -1 },
    }), error => error.code === 'STALE_SNAPSHOT')
    assert.equal(state.seen.filter(entry => entry.params?.name === 'phone_scroll').length, before)
  })
})

test('old host capabilities keep the legacy tree and strict screen-changed path', async () => {
  const state = {
    targetValidationVersion: undefined,
    metadata: metadata(),
    seen: [],
    inputResponses: [],
    changed: false,
  }
  const server = await setupServer(state)
  await invokeWithServer(server, async dispatch => {
    await dispatch(binding, { method: 'getCapabilities', params: {} })
    const app = await dispatch(binding, { method: 'getApp', params: { selector: PACKAGE } })
    await dispatch(binding, { method: 'launchApp', params: { appHandle: app.appHandle } })
    const windows = await dispatch(binding, { method: 'listWindows', params: { appHandle: app.appHandle } })
    assert.equal(windows.length, 1)
    const listCall = state.seen.filter(entry => entry.params?.name === 'phone_list_elements').at(-1)
    assert.equal('targetValidation' in listCall.params._meta, false)
    state.changed = true
    await assert.rejects(dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle } }), error => error.code === 'SCREEN_CHANGED')
  })
})

test('transport rejects forged or malformed target validation extensions before dispatch', async () => {
  const transport = createDeckTransport({
    url: 'http://127.0.0.1:1/mcp', authorization: AUTH, webHost: WEB_HOST,
  })
  try {
    for (const extension of [
      { version: 2, mode: 'input' },
      { version: 1, mode: 'windows', extra: true },
      { version: 1, mode: 'unknown' },
    ]) {
      await assert.rejects(
        transport.call('phone_tap', {}, { ...binding, targetValidation: extension }),
        error => error.code === 'INVALID_BINDING',
      )
    }
  } finally {
    await transport.close()
  }
})


test('first listWindows without launch negotiates windows mode and creates no input basis', async () => {
  const state = { targetValidationVersion: 1, metadata: metadata(), seen: [], inputResponses: [] }
  const server = await setupServer(state)
  await invokeWithServer(server, async dispatch => {
    await dispatch(binding, { method: 'getCapabilities', params: {} })
    const app = await dispatch(binding, { method: 'getApp', params: { selector: PACKAGE } })
    for (let i = 0; i < 13; i++) {
      const windows = await dispatch(binding, { method: 'listWindows', params: { appHandle: app.appHandle } })
      assert.equal(windows.length, 1)
      assert.equal(windows[0].windowId, 'win-1')
    }
    const calls = state.seen.filter(entry => entry.method === 'tools/call').map(entry => entry.params)
    const reads = calls.filter(params => params.name === 'phone_list_elements')
    assert.equal(reads.length, 13)
    assert.equal(reads.filter(params => params._meta.targetValidation?.mode === 'windows').length, 13)
    assert.equal(reads.filter(params => params._meta.targetValidation?.mode === 'state').length, 0)
    assert.equal(reads.filter(params => params._meta.targetValidation === undefined).length, 0)
    assert.equal(reads.some(params => Object.hasOwn(params.arguments || {}, 'snapshotId') ||
      Object.hasOwn(params.arguments || {}, 'elements') || Object.hasOwn(params.arguments || {}, 'tree')), false)
    assert.equal(calls.some(params => params.name === 'phone_launch_app'), false)
    await assert.rejects(dispatch(binding, {
      method: 'click',
      params: { appHandle: app.appHandle, x: 100, y: 100 },
    }), error => ['NEEDS_OBSERVATION', 'STALE_SNAPSHOT'].includes(error.code))
    assert.equal(calls.filter(params => params.name === 'phone_tap').length, 0)
  })
})

test('first getState without launch negotiates state mode without fabricating expected metadata', async () => {
  const state = { targetValidationVersion: 1, metadata: metadata(), seen: [], inputResponses: [] }
  const server = await setupServer(state)
  await invokeWithServer(server, async dispatch => {
    await dispatch(binding, { method: 'getCapabilities', params: {} })
    const app = await dispatch(binding, { method: 'getApp', params: { selector: PACKAGE } })
    const observed = await dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle } })
    assert.equal(observed.snapshotId, 'snap-1')
    const calls = state.seen.filter(entry => entry.method === 'tools/call').map(entry => entry.params)
    const reads = calls.filter(params => params.name === 'phone_list_elements')
    assert.equal(reads.length, 1)
    assert.deepEqual(reads[0]._meta.targetValidation, { version: 1, mode: 'state' })
    assert.equal('androidUse' in reads[0]._meta, false)
    assert.equal(calls.some(params => params.name === 'phone_launch_app'), false)
    const click = await dispatch(binding, { method: 'click', params: { appHandle: app.appHandle, elementId: 'e1', snapshotId: 'snap-1' } })
    assert.deepEqual(click, { dispatched: true })
  })
})

test('repeated read failure stops before the third expensive read and recovers only on a real target change', async () => {
  const state = { targetValidationVersion: 1, metadata: metadata(), seen: [], inputResponses: [] }
  const server = await setupServer(state)
  await invokeWithServer(server, async dispatch => {
    await dispatch(binding, { method: 'getCapabilities', params: {} })
    const app = await dispatch(binding, { method: 'getApp', params: { selector: PACKAGE } })
    await dispatch(binding, { method: 'launchApp', params: { appHandle: app.appHandle } })
    await dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle } })
    const readCount = mode => state.seen.filter(entry => entry.params?.name === 'phone_list_elements' &&
      (entry.params?._meta?.targetValidation?.mode ?? 'legacy') === mode).length
    const beforeState = readCount('state')
    const beforeWindows = readCount('windows')
    state.rejectState = true
    let warnings = 0
    for (let i = 0; i < 13; i++) {
      await assert.rejects(dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle } }), error => {
        assert.equal(error.code, 'phone_screen_changed')
        if (/Repeated observation/.test(error.message)) warnings += 1
        return true
      })
    }
    assert.equal(readCount('state') - beforeState, 2)
    assert.equal(readCount('windows') - beforeWindows, 0)
    assert.equal(warnings, 12)
    // Re-discovery and same-window lightweight confirmation never clear the stop count.
    await dispatch(binding, { method: 'getApp', params: { selector: PACKAGE } })
    await dispatch(binding, { method: 'listWindows', params: { appHandle: app.appHandle } })
    assert.equal(readCount('windows') - beforeWindows, 1)
    await assert.rejects(dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle } }),
      error => /Repeated observation/.test(error.message))
    assert.equal(readCount('state') - beforeState, 2)
    // A real window change confirmed by the lightweight windows read clears the stop.
    state.metadata = metadata(2, 'win-2')
    state.rejectState = false
    await dispatch(binding, { method: 'listWindows', params: { appHandle: app.appHandle } })
    assert.equal(readCount('windows') - beforeWindows, 2)
    const observed = await dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle } })
    assert.equal(observed.snapshotId, 'snap-1')
    assert.equal(readCount('state') - beforeState, 3)
  })
})

test('first trusted window binding after an unbound stop completes identity without clearing the stop', async () => {
  const state = { targetValidationVersion: 1, metadata: metadata(), seen: [], inputResponses: [], rejectState: true }
  const server = await setupServer(state)
  await invokeWithServer(server, async dispatch => {
    await dispatch(binding, { method: 'getCapabilities', params: {} })
    const app = await dispatch(binding, { method: 'getApp', params: { selector: PACKAGE } })
    const count = mode => state.seen.filter(entry => entry.params?.name === 'phone_list_elements' &&
      entry.params?._meta?.targetValidation?.mode === mode).length
    // No launch and no preliminary window query: the handle has no window baseline.
    await assert.rejects(dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle } }))
    await assert.rejects(dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle } }),
      error => /Repeated observation/.test(error.message))
    assert.equal(count('state'), 2)
    assert.equal(count('windows'), 0)
    // First trusted windows read completes the identity; it is not a window change.
    await dispatch(binding, { method: 'listWindows', params: { appHandle: app.appHandle } })
    assert.equal(count('windows'), 1)
    for (let i = 0; i < 11; i++) {
      await assert.rejects(dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle } }),
        error => /Repeated observation/.test(error.message))
    }
    assert.equal(count('state'), 2)
    // Repeating the same window confirmation still does not clear the stop.
    await dispatch(binding, { method: 'listWindows', params: { appHandle: app.appHandle } })
    assert.equal(count('windows'), 2)
    await assert.rejects(dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle } }),
      error => /Repeated observation/.test(error.message))
    assert.equal(count('state'), 2)
    // Only a real later window change clears the now-bound stop.
    state.metadata = metadata(2, 'win-2')
    await dispatch(binding, { method: 'listWindows', params: { appHandle: app.appHandle } })
    assert.equal(count('windows'), 3)
    state.rejectState = false
    const observed = await dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle } })
    assert.equal(observed.snapshotId, 'snap-1')
    assert.equal(count('state'), 3)
  })
})

test('each verified input dispatches once and a dropped dispatch is never replayed', async () => {
  const state = {
    targetValidationVersion: 1, metadata: metadata(), seen: [],
    inputResponses: [
      { ok: true, dispatched: true, targetEffect: 'CONFIRMED' },
      { ok: true, dispatched: true, targetEffect: 'CONFIRMED' },
      { ok: true, dispatched: true, targetEffect: 'CONFIRMED' },
      { ok: true, dispatched: true, targetEffect: 'CONFIRMED' },
    ],
  }
  const server = await setupServer(state)
  await invokeWithServer(server, async dispatch => {
    await dispatch(binding, { method: 'getCapabilities', params: {} })
    const app = await dispatch(binding, { method: 'getApp', params: { selector: PACKAGE } })
    await dispatch(binding, { method: 'launchApp', params: { appHandle: app.appHandle } })
    await dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle } })
    const count = name => state.seen.filter(entry => entry.params?.name === name).length
    const stateCount = count('phone_list_elements')
    const scroll = () => dispatch(binding, {
      method: 'scroll', params: { appHandle: app.appHandle, x: 100, y: 100, deltaLinesX: 0, deltaLinesY: -3 },
    })
    await scroll(); assert.equal(count('phone_scroll'), 1)
    await scroll(); assert.equal(count('phone_scroll'), 2)
    await dispatch(binding, { method: 'click', params: { appHandle: app.appHandle, elementId: 'e1', snapshotId: 'snap-1' } })
    assert.equal(count('phone_tap'), 1)
    await scroll(); assert.equal(count('phone_scroll'), 3)
    assert.equal(count('phone_list_elements'), stateCount)
  })
  const dropped = { targetValidationVersion: 1, metadata: metadata(), seen: [], inputResponses: [], dropInput: true }
  const droppedServer = await setupServer(dropped)
  await invokeWithServer(droppedServer, async dispatch => {
    await dispatch(binding, { method: 'getCapabilities', params: {} })
    const app = await dispatch(binding, { method: 'getApp', params: { selector: PACKAGE } })
    await dispatch(binding, { method: 'launchApp', params: { appHandle: app.appHandle } })
    await dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle } })
    await assert.rejects(dispatch(binding, {
      method: 'click', params: { appHandle: app.appHandle, elementId: 'e1', snapshotId: 'snap-1' },
    }))
    const taps = dropped.seen.filter(entry => entry.params?.name === 'phone_tap').length
    assert.equal(taps, 1)
    await assert.rejects(dispatch(binding, {
      method: 'scroll', params: { appHandle: app.appHandle, x: 100, y: 100, deltaLinesX: 0, deltaLinesY: -1 },
    }), error => error.code === 'STALE_SNAPSHOT')
    assert.equal(dropped.seen.filter(entry => entry.params?.name === 'phone_scroll').length, 0)
  })
})
