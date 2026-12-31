import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDispatcher } from '../lib/cua/operations.js'

const PACKAGE = 'com.example.dynamic'
const TOOLS = [
  'phone_list_apps', 'phone_launch_app', 'phone_list_elements', 'phone_observe',
  'phone_tap', 'phone_scroll', 'phone_type_text', 'phone_clear_text', 'phone_back',
]
const PNG_2X2 = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAC0lEQVR4nGNgQAYAAA4AAamRc7EAAAAASUVORK5CYII='

function metadata(overrides = {}) {
  return {
    package: PACKAGE, user: 0, displayId: 2, displayInstance: 'display:2:gen:1',
    generation: 1, windowId: 'win-1', displayWidth: 1080, displayHeight: 2400,
    bounds: { x: 0, y: 0, width: 1080, height: 2400 }, ...overrides,
  }
}

function observation(snapshotId, overrides = {}) {
  return {
    ok: true,
    currentApp: PACKAGE,
    snapshotId,
    screenChangedDuringRead: true,
    elements: [
      { elementId: '@e51', ref: '@e51', role: 'button', name: 'Check in', clickable: true },
      { elementId: '@e52', ref: '@e52', role: 'text', name: 'Input', editable: true },
      { elementId: '@e53', ref: '@e53', role: 'button', name: '', clickable: true, center: { x: 540, y: 920 } },
    ],
    truncated: false,
    ...overrides,
  }
}

function createTransport(state) {
  return {
    async rpc(method) {
      assert.equal(method, 'phone/capabilities')
      return state.capabilities
    },
    async call(name, args, binding) {
      state.calls.push({ name, args, binding })
      if (state.interruptNext === name) {
        state.interruptNext = null
        if (state.interruptRpc) throw Object.assign(new Error('handback'), { code: 'manual_control_changed' })
        return { content: { ok: false, error: 'manual_control_changed' } }
      }
      if (state.fail && state.failName === name) {
        return { content: {
          ok: false, error: state.fail,
          ...(state.agentMessage ? { agentMessage: state.agentMessage } : {}),
        } }
      }
      if (name === 'phone_list_apps') {
        return { content: { ok: true, apps: [
          { package: PACKAGE, user: 0, label: 'Dynamic', cuaIdentity: { id: 'a'.repeat(64), persistable: true } },
        ] } }
      }
      if (name === 'phone_launch_app') {
        if (state.launchOnly) return { content: { ok: true, dispatched: true, windowConfirmed: false } }
        return { content: { ok: true, currentApp: PACKAGE, dispatched: true }, androidUse: state.launchMeta ?? metadata() }
      }
      if (name === 'phone_list_elements') {
        if (binding.windowOnly) return { content: { ok: true, currentApp: PACKAGE }, androidUse: state.meta ?? metadata() }
        state.snapshot += 1
        if (state.rootless) {
          return { content: {
            ok: true, currentApp: PACKAGE, snapshotId: `r${state.snapshot}`,
            readable: false, rootless: true, elements: [], viewport: { width: 2, height: 2 },
          }, images: [], androidUse: state.meta ?? metadata() }
        }
        const content = observation(`p${state.snapshot}`)
        if (state.extraActions) Object.assign(content.elements[0], state.extraActions)
        return { content, images: [], androidUse: state.meta ?? metadata() }
      }
      if (name === 'phone_observe') {
        const meta = state.meta ?? metadata()
        return {
          content: { ok: true, currentApp: PACKAGE, snapshotPreserved: true, width: meta.bounds.width, height: meta.bounds.height },
          images: [{ mimeType: 'image/png', data: PNG_2X2 }],
          androidUse: meta,
        }
      }
      if (name === 'phone_tap') return { content: state.tapReply ?? { ok: true, dispatched: true }, androidUse: metadata() }
      if (['phone_type_text', 'phone_clear_text', 'phone_back', 'phone_press_key'].includes(name)) {
        return { content: { ok: true, dispatched: true }, androidUse: metadata() }
      }
      throw new Error(`unexpected tool ${name}`)
    },
  }
}

async function setup(options = {}) {
  const state = {
    capabilities: { schemaVersion: 1, tools: TOOLS, nativeClick: options.nativeClick },
    snapshot: 0, calls: [], fail: null, failName: null, agentMessage: null, rootless: false,
    meta: options.meta, tapReply: options.tapReply,
  }
  const transport = createTransport(state)
  const dispatch = createDispatcher({ transport, session: { async claim() { return { token: 'turn-1' } } } })
  const binding = { agent: { session: { id: 's' } }, sessionId: 's' }
  const app = await dispatch(binding, { method: 'getApp', params: { selector: PACKAGE } })
  await dispatch(binding, { method: 'launchApp', params: { appHandle: app.appHandle } })
  const windows = await dispatch(binding, { method: 'listWindows', params: { appHandle: app.appHandle } })
  assert.equal(windows.length, 1)
  return { state, dispatch, binding, app, windowId: windows[0].windowId }
}

test('activation checks the selected window and restores a missing app without replaying a tap', async () => {
  const { state, dispatch, binding, app, windowId } = await setup()
  const call = (method, params = app) => dispatch(binding, { method, params })
  const { snapshotId } = await call('getState', { appHandle: app.appHandle, windowId })
  assert.ok((await call('getCapabilities', {})).methods.includes('activate'))
  assert.equal((await call('activate')).dispatched, false)
  assert.equal(state.calls.at(-1).binding.windowOnly, true)
  assert.equal(state.calls.filter(c => c.name === 'phone_launch_app').length, 1)
  state.failName = 'phone_list_elements'
  state.fail = 'phone_metadata_unavailable'
  assert.equal((await call('activate')).dispatched, true)
  state.fail = null
  assert.equal(state.calls.at(-1).name, 'phone_launch_app')
  assert.equal(state.calls.at(-1).binding.cuaApplicationId, 'a'.repeat(64))
  const input = { appHandle: app.appHandle, windowId, elementId: '@e51', snapshotId }
  await assert.rejects(call('click', input), { code: 'NEEDS_OBSERVATION' })
  assert.ok(!state.calls.some(c => c.name === 'phone_tap'))
  const fresh = await call('getState', { appHandle: app.appHandle, windowId })
  assert.equal((await call('click', { ...input, snapshotId: fresh.snapshotId })).dispatched, true)
})

test('native actions use only current clickable controls and never fall back to system gestures', async () => {
  const { state, dispatch, binding, app, windowId } = await setup({ nativeClick: true })
  const call = (method, params) => dispatch(binding, { method, params })
  const { snapshotId } = await call('getState', { appHandle: app.appHandle, windowId })
  const item = { appHandle: app.appHandle, windowId, elementId: '@e51', snapshotId }
  const label = { ...item, elementId: '@e52' }
  const action = 'ACTION_CLICK'
  assert.deepEqual(await call('listActions', item), [action])
  assert.deepEqual(await call('listActions', label), [])
  assert.equal((await call('getActionSchema', { action })).properties.argument.type, 'null')
  await assert.rejects(call('performAction', { ...item, action, argument: 1 }), { code: 'UNSUPPORTED_INPUT' })
  await assert.rejects(call('invoke', { ...item, snapshotId: 'old' }), { code: 'STALE_SNAPSHOT' })
  assert.equal((await call('invoke', label)).dispatched, false)
  assert.ok(!state.calls.some(c => c.name === 'phone_tap'))
  assert.equal((await call('performAction', { ...item, action })).dispatched, true)
  assert.equal(state.calls.at(-1).binding.nativeAction, 'ACTION_CLICK')
  assert.equal(state.calls.at(-1).binding.refSystemInput, false)
  assert.equal(state.calls.at(-1).args.ref, item.elementId)
  const legacy = await setup()
  await assert.rejects(legacy.dispatch(legacy.binding, { method: 'invoke', params: item }), { code: 'UNSUPPORTED_METHOD' })
})

test('context clicks and long clicks require distinct explicit Android actions', async () => {
  const { state, dispatch, binding, app, windowId } = await setup({ nativeClick: true })
  const target = { appHandle: app.appHandle, windowId }
  const call = (method, params) => dispatch(binding, { method, params })
  state.extraActions = { longClickable: true }
  const item = { ...target, elementId: '@e51', snapshotId: (await call('getState', target)).snapshotId }
  assert.deepEqual(await call('listActions', item), ['ACTION_CLICK', 'ACTION_LONG_CLICK'])
  await assert.rejects(call('click', { ...item, mouseButton: 'right' }), { code: 'UNSUPPORTED_INPUT' })
  await assert.rejects(call('click', { ...target, x: 1, y: 2, mouseButton: 'right' }), { code: 'UNSUPPORTED_INPUT' })
  assert.equal(state.calls.filter(c => c.name === 'phone_tap').length, 0)
  await call('performAction', { ...item, action: 'ACTION_LONG_CLICK' })
  assert.equal(state.calls.at(-1).binding.nativeAction, 'ACTION_LONG_CLICK')
  state.extraActions = { contextClickable: true }
  item.snapshotId = (await call('getState', target)).snapshotId
  await assert.rejects(call('performAction', { ...item, action: 'ACTION_LONG_CLICK' }), { code: 'UNSUPPORTED_INPUT' })
  await call('click', { ...item, mouseButton: 'right' })
  assert.equal(state.calls.at(-1).binding.nativeAction, 'ACTION_CONTEXT_CLICK')
  assert.equal(state.calls.filter(c => c.name === 'phone_tap').length, 2)
})

test('a disconnected service reports one actionable error without advertising a recovery tool', async () => {
  const state = { capabilities: { schemaVersion: 1, tools: [], unavailableReason: 'accessibility_disconnected' }, calls: [] }
  const dispatch = createDispatcher({ transport: createTransport(state), session: { async claim() { return { token: 'one' } } } })
  const binding = { agent: {} }
  const call = method => dispatch(binding, { method, params: {} })
  await assert.rejects(call('getCapabilities'), { code: 'phone_permission_changed', message: /重新开启无障碍/ })
  state.capabilities.tools = ['phone_list_apps']
  assert.deepEqual((await call('getCapabilities')).methods, ['getCapabilities', 'listApps', 'findApps'])
  await assert.rejects(call('click'), { code: 'phone_permission_changed', message: /重新开启无障碍/ })
  assert.equal(state.calls.length, 0)
  state.capabilities = { schemaVersion: 1, tools: TOOLS }
  assert.ok((await call('getCapabilities')).methods.includes('click'))
})

test('each turn only advertises and dispatches currently usable methods', async () => {
  const state = { capabilities: { schemaVersion: 1, tools: ['phone_list_apps'] }, calls: [], snapshot: 0, launchOnly: true }
  let token = 'one'
  const dispatch = createDispatcher({ transport: createTransport(state), session: { async claim() { return { token } } } })
  const binding = { agent: {} }
  const call = (method, params) => dispatch(binding, { method, params })
  assert.deepEqual((await call('getCapabilities')).methods, ['getCapabilities', 'listApps', 'findApps'])
  await assert.rejects(call('getApp', { selector: PACKAGE }), { code: 'UNSUPPORTED_METHOD' })
  assert.equal(state.calls.length, 0)
  token = 'two'
  state.capabilities.tools.push('phone_launch_app')
  const app = await call('getApp', { selector: PACKAGE })
  const receipt = await call('launchApp', app)
  assert.equal(receipt.running, false)
  assert.equal(receipt.dispatched, true)
  await assert.rejects(call('launchApp', app), { code: 'NEEDS_OBSERVATION' })
  await assert.rejects(call('listWindows', app), { code: 'UNSUPPORTED_METHOD' })
  assert.deepEqual(state.calls.map(c => c.name), ['phone_list_apps', 'phone_launch_app'])
  token = 'three'
  state.capabilities.tools.push('phone_list_elements')
  const caps = await call('getCapabilities')
  assert.deepEqual(caps.permissions, { accessibility: false, screenRecording: false })
  assert.ok((await call('getState', app)).tree.includes('Check in'))
  for (const method of ['screenshot', 'click', 'setValue', 'typeText', 'scroll', 'pressKey']) {
    assert.equal(caps.methods.includes(method), false)
    await assert.rejects(call(method, app), { code: 'UNSUPPORTED_METHOD' })
  }
  assert.equal(state.calls.length, 3)
})

test('a read-only phone does not turn an inaccessible window into an empty app list', async () => {
  const state = { capabilities: { schemaVersion: 1, tools: ['phone_list_apps', 'phone_launch_app', 'phone_list_elements'] },
    calls: [], fail: 'phone_metadata_unavailable', failName: 'phone_list_elements' }
  const dispatch = createDispatcher({ transport: createTransport(state), session: { async claim() { return { token: 'one' } } } })
  const binding = { agent: {} }
  const call = (method, params) => dispatch(binding, { method, params })
  const app = await call('getApp', { selector: PACKAGE })
  await assert.rejects(call('listWindows', app), { code: 'phone_setup_required', message: /无障碍/ })
  state.fail = 'phone_setup_required'
  state.agentMessage = '请用户开启无障碍。'
  await assert.rejects(call('listWindows', app), { code: state.fail, message: state.agentMessage })
  state.capabilities.tools = [...TOOLS]
  assert.equal((await call('getCapabilities')).permissions.accessibility, true)
  assert.deepEqual(state.calls.map(c => c.name), ['phone_list_apps', 'phone_list_elements', 'phone_list_elements'])
})

test('focused insertion and additional keys require explicit device support', async () => {
  const state = { capabilities: { schemaVersion: 1, tools: [...TOOLS] }, calls: [], snapshot: 0 }
  let token = 'old'
  const dispatch = createDispatcher({ transport: createTransport(state), session: { async claim() { return { token } } } })
  const binding = { agent: {} }
  const call = (method, params) => dispatch(binding, { method, params })
  assert.deepEqual((await call('getCapabilities')).supportedKeys, ['Back'])
  const app = await call('getApp', { selector: PACKAGE })
  await call('getState', app)
  await assert.rejects(call('typeText', { ...app, text: 'x' }), { code: 'UNSUPPORTED_METHOD' })
  await assert.rejects(call('pressKey', { ...app, key: 'Enter' }), { code: 'UNSUPPORTED_INPUT' })
  assert.equal(state.calls.length, 2)
  token = 'new'
  state.capabilities.focusedTextInsertion = true
  state.capabilities.tools.push('phone_press_key')
  assert.ok((await call('getCapabilities')).supportedKeys.includes('Enter'))
  await call('getState', app)
  await call('typeText', { ...app, text: 'x' })
  assert.deepEqual(state.calls.at(-1).args, { text: 'x' })
  await assert.rejects(call('pressKey', { ...app, key: 'Enter' }), { code: 'NEEDS_OBSERVATION' })
  await call('getState', app)
  await call('pressKey', { ...app, key: 'Enter' })
  assert.deepEqual(state.calls.at(-1).args, { key: 'KEYCODE_ENTER' })
})

test('observation passes stable refs through and tolerates dynamic reads', async () => {
  const { state, dispatch, binding, app, windowId } = await setup()
  const caps = await dispatch(binding, { method: 'getCapabilities', params: {} })
  assert.equal('androidUseVersion' in caps, false)
  const first = await dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle, windowId } })
  const second = await dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle, windowId } })
  assert.equal(first.snapshotId, 'p1')
  assert.equal(second.snapshotId, 'p2')
  assert.doesNotMatch(second.tree, /Content changed while reading/)
  assert.match(second.tree, /Check in/)

  const tapAt = snapshotId => dispatch(binding, {
    method: 'click', params: { appHandle: app.appHandle, elementId: '@e51', snapshotId },
  })
  // Upstream passes the latest tree ID even when reusing an element object.
  await assert.rejects(tapAt(first.snapshotId), { code: 'STALE_SNAPSHOT' })
  const dispatched = await tapAt(second.snapshotId)
  assert.deepEqual(dispatched, { dispatched: true })
  const tap = state.calls.filter(call => call.name === 'phone_tap').at(-1)
  assert.deepEqual(tap.args, { ref: '@e51', snapshotId: 'p2', clicks: 1 })
  assert.equal(tap.binding.refSystemInput, false)
  const fresh = await dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle, windowId } })
  await dispatch(binding, { method: 'click', params: {
    appHandle: app.appHandle, elementId: '@e51', snapshotId: fresh.snapshotId, useSystemInput: true,
  } })
  assert.equal(state.calls.at(-1).binding.refSystemInput, true)
  assert.equal('refSystemInput' in state.calls.at(-1).args, false)
  assert.equal('refSystemInput' in binding, false)
  assert.equal(tap.binding.cuaApplicationId, 'a'.repeat(64))
})

test('same logical window survives same-app native window replacement', async () => {
  const { state, dispatch, binding, app, windowId } = await setup()
  await dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle, windowId } })
  state.meta = metadata({ windowId: 'win-2', generation: 2 })
  const next = await dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle, windowId } })
  assert.equal(next.windowId, windowId)
  assert.equal(next.snapshotId, 'p2')
  // No extra getWindows/listing call is required that would change the logical handle.
  const windows = await dispatch(binding, { method: 'listWindows', params: { appHandle: app.appHandle } })
  assert.equal(windows[0].windowId, windowId)
  assert.equal(state.snapshot, 2) // only getState registers a tree
})

test('screenshot preserves the last tree and stable refs', async () => {
  const small = { displayWidth: 2, displayHeight: 2, bounds: { x: 0, y: 0, width: 2, height: 2 } }
  const { state, dispatch, binding, app, windowId } = await setup({ meta: metadata(small) })
  const read = await dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle, windowId } })
  const shot = await dispatch(binding, { method: 'screenshot', params: { appHandle: app.appHandle, windowId } })
  assert.equal(shot.pixelWidth, 2)
  assert.equal(shot.pixelHeight, 2)
  const dispatched = await dispatch(binding, {
    method: 'click', params: { appHandle: app.appHandle, elementId: '@e51', snapshotId: read.snapshotId },
  })
  assert.deepEqual(dispatched, { dispatched: true })
  // screenshot did not issue a second tree read; the tree is still valid.
  assert.equal(state.snapshot, 1)
})

test('rootless verified window returns an empty tree so screenshot fallback remains available', async () => {
  const small = { displayWidth: 2, displayHeight: 2, bounds: { x: 0, y: 0, width: 2, height: 2 } }
  const { state, dispatch, binding, app, windowId } = await setup({ meta: metadata(small) })
  state.rootless = true
  const read = await dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle, windowId } })
  assert.equal(read.tree, '')
  assert.equal(read.windowId, windowId)
  const shot = await dispatch(binding, { method: 'screenshot', params: { appHandle: app.appHandle, windowId } })
  assert.equal(shot.pixelWidth, 2)
  assert.equal(shot.pixelHeight, 2)
})

test('a closed app loses visibility without losing its identity or replaying an input', async () => {
  const { state, dispatch, binding, app, windowId } = await setup()
  const call = (method, params = app) => dispatch(binding, { method, params })
  const { snapshotId } = await call('getState')
  state.failName = 'phone_list_elements'
  state.fail = 'phone_metadata_unavailable'
  await assert.rejects(call('getState'), { code: state.fail })
  assert.deepEqual(await call('listWindows'), [])
  const current = await call('getApp', { selector: PACKAGE })
  assert.equal(current.appHandle, app.appHandle)
  assert.equal(current.running, false)
  assert.equal(state.calls.filter(c => c.name === 'phone_launch_app').length, 1)
  assert.equal((await call('launchApp', current)).dispatched, true)
  state.fail = null
  assert.equal(state.calls.filter(c => c.name === 'phone_launch_app').length, 2)
  await assert.rejects(call('click', { ...app, windowId, snapshotId, elementId: '@e51' }), { code: 'NEEDS_OBSERVATION' })
  assert.equal(state.calls.some(c => c.name === 'phone_tap'), false)
})

test('a confirmed Back may close the window without trapping host re-selection', async () => {
  const { state, dispatch, binding, app, windowId } = await setup()
  const call = (method, params = app) => dispatch(binding, { method, params })
  await call('getState')
  await call('pressKey', { ...app, windowId, key: 'Back' })
  state.failName = 'phone_list_elements'
  state.fail = 'phone_metadata_unavailable'
  const next = await call('getApp', { selector: PACKAGE })
  assert.equal(next.running, false)
  assert.equal((await call('launchApp', next)).dispatched, true)
  assert.equal(state.calls.filter(c => c.name === 'phone_back').length, 1)
})

test('window listing refreshes bounds without reading a tree and propagates permission failures', async () => {
  const { state, dispatch, binding, app, windowId } = await setup()
  const call = (method, params = app) => dispatch(binding, { method, params })
  await call('getState')
  state.meta = metadata({ generation: 2, windowId: 'replacement', bounds: { x: 0, y: 0, width: 80, height: 120 } })
  const [window] = await call('listWindows')
  assert.equal(window.windowId, windowId)
  assert.deepEqual(window.bounds, state.meta.bounds)
  assert.equal(state.snapshot, 1)
  await assert.rejects(call('click', { ...app, windowId, x: 10, y: 10 }), { code: 'NEEDS_OBSERVATION' })
  state.failName = 'phone_list_elements'
  state.fail = 'phone_permission_changed'
  await assert.rejects(call('listWindows'), { code: state.fail })
})

test('transient metadata errors are returned, not retried by the plugin', async () => {
  const { state, dispatch, binding, app, windowId } = await setup()
  const before = state.calls.filter(call => call.name === 'phone_list_elements').length
  state.failName = 'phone_list_elements'
  state.fail = 'phone_metadata_unavailable'
  state.agentMessage = 'The window metadata is unavailable. Read the window with win.getAccessibilityTree() once; do not call getWindows in a loop.'
  await assert.rejects(
    dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle, windowId } }),
    error => error.code === 'phone_metadata_unavailable' && /getAccessibilityTree/.test(error.message),
  )
  assert.equal(state.calls.filter(call => call.name === 'phone_list_elements').length, before + 1)
})

test('ref_expired does not fall back to coordinates or clear the screenshot state', async () => {
  const small = { displayWidth: 2, displayHeight: 2, bounds: { x: 0, y: 0, width: 2, height: 2 } }
  const { state, dispatch, binding, app, windowId } = await setup({ meta: metadata(small) })
  const read = await dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle, windowId } })
  await dispatch(binding, { method: 'screenshot', params: { appHandle: app.appHandle, windowId } })
  state.failName = 'phone_tap'
  state.fail = 'ref_expired'
  state.agentMessage = 'The element is stale. Read the window with win.getAccessibilityTree() once; do not guess a coordinate from the old reference.'
  await assert.rejects(
    dispatch(binding, { method: 'click', params: { appHandle: app.appHandle, elementId: '@e53', snapshotId: read.snapshotId } }),
    error => error.code === 'ref_expired' && /getAccessibilityTree/.test(error.message) && /do not guess a coordinate/.test(error.message),
  )
  assert.equal(state.calls.filter(call => call.name === 'phone_tap').length, 1)
})

test('phone_screen_changed advice does not require getWindows recovery', async () => {
  const { state, dispatch, binding, app, windowId } = await setup()
  await dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle, windowId } })
  state.failName = 'phone_tap'
  state.fail = 'phone_screen_changed'
  state.agentMessage = 'The verified target is no longer the authorized foreground. Read win.getAccessibilityTree() once; do not call getWindows in a loop.'
  await assert.rejects(dispatch(binding, {
    method: 'click', params: { appHandle: app.appHandle, elementId: '@e51', snapshotId: 'p1' },
  }), error => error.code === 'phone_screen_changed' && !/getWindows\(\)/.test(error.message))
})

test('coordinate input after a tree read is accepted', async () => {
  const { state, dispatch, binding, app, windowId } = await setup()
  await dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle, windowId } })
  const result = await dispatch(binding, { method: 'click', params: { appHandle: app.appHandle, x: 100, y: 200 } })
  assert.deepEqual(result, { dispatched: true })
  assert.equal(state.calls.filter(call => call.name === 'phone_tap').length, 1)
})

test('policy refusal errors expose fixed handoff guidance to the caller', async () => {
  const { state, dispatch, binding, app, windowId } = await setup()
  await dispatch(binding, { method: 'getState', params: { appHandle: app.appHandle, windowId } })
  state.fail = 'approval_unavailable'
  state.failName = 'phone_tap'
  state.agentMessage = 'Deck refused this step before execution: the action was NOT executed. Do not retry; call hand_to_user with reason="payment".'
  await assert.rejects(dispatch(binding, {
    method: 'click', params: { appHandle: app.appHandle, elementId: '@e51', snapshotId: 'p1' },
  }), error => {
    assert.equal(error.code, 'approval_unavailable')
    assert.match(error.message, /hand_to_user/)
    assert.match(error.message, /payment/)
    assert.match(error.message, /not executed/i)
    return true
  })
})

// Exercise the actual dispatcher, including the element route. Testing only
// mapInput() would miss options silently discarded by an alternate path.
test('unsupported input, unknown IDs and foreign windows never reach the phone', async () => {
  const { state, dispatch, binding, app, windowId } = await setup()
  const target = { appHandle: app.appHandle, windowId }
  const { snapshotId } = await dispatch(binding, { method: 'getState', params: target })
  const element = { ...target, snapshotId, elementId: '@e51' }
  const count = state.calls.length
  for (const [method, params, code] of [
    ['click', { ...element, mouseButton: 'right' }, 'UNSUPPORTED_INPUT'],
    ['click', { ...element, modifiers: ['shift'] }, 'UNSUPPORTED_INPUT'],
    ['click', { ...element, holdMs: 500 }, 'UNSUPPORTED_INPUT'],
    ['click', { ...element, windowId: 'another' }, 'WINDOW_MISMATCH'],
    ['click', { ...element, elementId: 'e51' }, 'STALE_REFERENCE'],
    ['setValue', { ...element, elementId: '@unknown', value: 'text' }, 'STALE_REFERENCE'],
    ['pressKey', { ...target, key: 'Back', modifiers: ['shift'] }, 'UNSUPPORTED_INPUT'],
  ]) {
    await assert.rejects(dispatch(binding, { method, params }), { code })
  }
  assert.equal(state.calls.length, count)
})

test('ambiguous dispatch needs observation, including before an explicit relaunch', async () => {
  const { state, dispatch, binding, app, windowId } = await setup()
  const target = { appHandle: app.appHandle, windowId }
  const read = () => dispatch(binding, { method: 'getState', params: target })
  const { snapshotId } = await read()
  const tap = () => dispatch(binding, { method: 'click', params: { ...target, snapshotId, elementId: '@e51' } })
  state.fail = 'phone_execution_unconfirmed'
  state.failName = 'phone_tap'
  await assert.rejects(tap(), { code: state.fail })
  state.failName = 'phone_list_elements'
  state.fail = 'phone_metadata_unavailable'
  assert.deepEqual(await dispatch(binding, { method: 'listWindows', params: app }), [])
  state.fail = null
  await assert.rejects(tap(), { code: 'NEEDS_OBSERVATION' })
  await assert.rejects(dispatch(binding, { method: 'launchApp', params: { appHandle: target.appHandle } }),
    { code: 'NEEDS_OBSERVATION' })
  assert.equal(state.calls.filter(call => call.name === 'phone_launch_app').length, 1)
  assert.equal(state.calls.filter(call => call.name === 'phone_tap').length, 1)
  const fresh = await read()
  await assert.rejects(tap(), { code: 'STALE_SNAPSHOT' })
  assert.deepEqual(await dispatch(binding, { method: 'click', params: {
    ...target, snapshotId: fresh.snapshotId, elementId: '@e51',
  } }), { dispatched: true })
})

test('a new turn keeps logical handles, requires a fresh view and negotiates once', async () => {
  let token = 'first'
  let queries = 0
  const state = { capabilities: { schemaVersion: 1, tools: TOOLS }, calls: [], snapshot: 0 }
  const transport = createTransport(state)
  const original = transport.rpc
  transport.rpc = (...args) => { ++queries; return original(...args) }
  const binding = { agent: {} }
  const dispatch = createDispatcher({ transport, session: { async claim() { return { token } } } })
  const call = (method, params = {}) => dispatch(binding, { method, params })
  await call('getCapabilities')
  await call('getCapabilities')
  const { appHandle } = await call('getApp', { selector: PACKAGE })
  await call('launchApp', { appHandle })
  const [{ windowId }] = await call('listWindows', { appHandle })
  const { snapshotId } = await call('getState', { appHandle, windowId })
  const tap = () => call('click', { appHandle, windowId, snapshotId, elementId: '@e51' })
  token = 'second'
  await assert.rejects(tap(), { code: 'NEEDS_OBSERVATION' })
  await assert.rejects(call('pressKey', { appHandle, windowId, key: 'Back' }), { code: 'NEEDS_OBSERVATION' })
  assert.equal(state.calls.filter(call => call.name === 'phone_tap').length, 0)
  const fresh = await call('getState', { appHandle, windowId })
  assert.deepEqual(await call('click', { appHandle, windowId, snapshotId: fresh.snapshotId, elementId: '@e51' }),
    { dispatched: true })
  assert.equal(queries, 2)
})

test('an unconfirmed launch with no ready window recovers after an observation', async () => {
  const state = { calls: [], snapshot: 0, capabilities: { schemaVersion: 1, tools: TOOLS },
    fail: 'phone_execution_unconfirmed', failName: 'phone_launch_app' }
  const dispatch = createDispatcher({ transport: createTransport(state), session: { async claim() { return { token: 'test-turn' } } } })
  const binding = { agent: {} }
  const call = (method, params) => dispatch(binding, { method, params })
  const app = await call('getApp', { selector: PACKAGE })
  await assert.rejects(call('launchApp', app), { code: state.fail })
  state.failName = 'phone_list_elements'
  state.fail = 'phone_app_not_ready'
  const current = await call('getApp', { selector: PACKAGE })
  assert.equal((await call('launchApp', current)).dispatched, true)
  assert.equal(state.calls.filter(c => c.name === 'phone_launch_app').length, 2)
})

test('an unconfirmed launch with a ready window is not relaunched', async () => {
  const state = { calls: [], snapshot: 0, capabilities: { schemaVersion: 1, tools: TOOLS },
    fail: 'phone_execution_unconfirmed', failName: 'phone_launch_app' }
  const dispatch = createDispatcher({ transport: createTransport(state), session: { async claim() { return { token: 'test-turn' } } } })
  const binding = { agent: {} }
  const call = (method, params) => dispatch(binding, { method, params })
  const app = await call('getApp', { selector: PACKAGE })
  await assert.rejects(call('launchApp', app), { code: state.fail })
  state.fail = null
  state.failName = null
  const current = await call('getApp', { selector: PACKAGE })
  assert.equal((await call('launchApp', current)).dispatched, false)
  assert.equal(state.calls.filter(c => c.name === 'phone_launch_app').length, 1)
})

test('screenshot follows a same-app replacement window and retires old tree refs', async () => {
  const small = { displayWidth: 2, displayHeight: 2, bounds: { x: 0, y: 0, width: 2, height: 2 } }
  const { state, dispatch, binding, app, windowId } = await setup({ meta: metadata(small) })
  const target = { appHandle: app.appHandle, windowId }
  const read = await dispatch(binding, { method: 'getState', params: target })
  state.meta = metadata({ ...small, windowId: 'w2', generation: 2 })
  const shot = await dispatch(binding, { method: 'screenshot', params: target })
  assert.equal(shot.pixelWidth, 2)
  assert.equal(shot.pixelHeight, 2)
  // The old page's element reference and snapshot cannot address the new page.
  await assert.rejects(dispatch(binding, { method: 'click',
    params: { ...target, elementId: '@e51', snapshotId: read.snapshotId } }), { code: 'STALE_SNAPSHOT' })
  // The new screenshot is still usable for a coordinate action on the new window.
  assert.deepEqual(await dispatch(binding, { method: 'click', params: { ...target, x: 1, y: 1 } }),
    { dispatched: true })
  assert.equal(state.calls.filter(c => c.name === 'phone_tap').length, 1)
})

test('element input can continue after a dispatched receipt while coordinates wait for observation', async () => {
  const { state, dispatch, binding, app, windowId } = await setup()
  const target = { appHandle: app.appHandle, windowId }
  const { snapshotId } = await dispatch(binding, { method: 'getState', params: target })
  assert.deepEqual(await dispatch(binding, { method: 'click',
    params: { ...target, elementId: '@e51', snapshotId } }), { dispatched: true })
  assert.deepEqual(await dispatch(binding, { method: 'setValue',
    params: { ...target, elementId: '@e52', snapshotId, value: 'hello' } }), { dispatched: true })
  assert.equal(state.calls.filter(c => c.name === 'phone_type_text').length, 1)
  await assert.rejects(dispatch(binding, { method: 'click', params: { ...target, x: 10, y: 12 } }),
    { code: 'NEEDS_OBSERVATION' })
  await dispatch(binding, { method: 'getState', params: target })
  assert.deepEqual(await dispatch(binding, { method: 'click', params: { ...target, x: 10, y: 12 } }),
    { dispatched: true })
})

test('a device error on one app does not clear another app observation', async () => {
  const OTHER = 'com.example.other'
  let snapshot = 0
  const rows = [
    { package: PACKAGE, user: 0, label: 'Dynamic', cuaIdentity: { id: 'a'.repeat(64), persistable: true } },
    { package: OTHER, user: 0, label: 'Other', cuaIdentity: { id: 'b'.repeat(64), persistable: true } },
  ]
  const transport = {
    async rpc() { return { schemaVersion: 1, tools: TOOLS } },
    async call(name, args, binding) {
      if (name === 'phone_list_apps') return { content: { ok: true, apps: rows } }
      if (name === 'phone_list_elements') {
        const pkg = binding.cuaApplicationId === 'b'.repeat(64) ? OTHER : PACKAGE
        snapshot += 1
        return { content: observation('p' + snapshot, { currentApp: pkg }), images: [], androidUse: metadata({ package: pkg }) }
      }
      if (name === 'phone_tap') {
        if (binding.cuaApplicationId === 'a'.repeat(64)) return { content: { ok: false, error: 'phone_screen_changed' } }
        return { content: { ok: true, dispatched: true }, androidUse: metadata({ package: OTHER }) }
      }
      throw new Error('unexpected tool ' + name)
    },
  }
  const dispatch = createDispatcher({ transport, session: { async claim() { return { token: 'turn-1' } } } })
  const binding = { agent: {} }
  const a = await dispatch(binding, { method: 'getApp', params: { selector: PACKAGE } })
  const b = await dispatch(binding, { method: 'getApp', params: { selector: OTHER } })
  const aRead = await dispatch(binding, { method: 'getState', params: { appHandle: a.appHandle } })
  const bRead = await dispatch(binding, { method: 'getState', params: { appHandle: b.appHandle } })
  await assert.rejects(dispatch(binding, { method: 'click',
    params: { appHandle: a.appHandle, elementId: '@e51', snapshotId: aRead.snapshotId } }),
    { code: 'phone_screen_changed' })
  assert.deepEqual(await dispatch(binding, { method: 'click',
    params: { appHandle: b.appHandle, elementId: '@e51', snapshotId: bRead.snapshotId } }), { dispatched: true })
})

test('new Android display instances require a new application handle', async () => {
  const { state, dispatch, binding, app, windowId } = await setup()
  const target = { appHandle: app.appHandle, windowId }
  await dispatch(binding, { method: 'getState', params: target })
  state.meta = metadata({ displayInstance: 'display:2:gen:2' })
  await assert.rejects(dispatch(binding, { method: 'getState', params: target }), { code: 'TARGET_MISMATCH' })
  const next = await dispatch(binding, { method: 'getApp', params: { selector: PACKAGE } })
  assert.notEqual(next.appHandle, app.appHandle)
  await assert.rejects(dispatch(binding, { method: 'getState', params: target }), { code: 'UNKNOWN_APP' })
  await dispatch(binding, { method: 'getState', params: { appHandle: next.appHandle } })
})

test('listing a window does not authorize input via a tree the caller never saw', async () => {
  const state = { calls: [], snapshot: 0, capabilities: { schemaVersion: 1, tools: TOOLS } }
  const binding = { agent: {} }
  const dispatch = createDispatcher({ transport: createTransport(state), session: { async claim() { return { token: 'test-turn' } } } })
  const call = (method, params) => dispatch(binding, { method, params })
  const { appHandle } = await call('getApp', { selector: PACKAGE })
  const [{ windowId }] = await call('listWindows', { appHandle })
  await assert.rejects(call('click', { appHandle, windowId, x: 21, y: 35 }), { code: 'NEEDS_OBSERVATION' })
  assert.equal(state.calls.filter(call => call.name === 'phone_tap').length, 0)
})

test('a failed tree refresh cannot leave the previous target actionable', async () => {
  const { state, dispatch, binding, app, windowId } = await setup()
  const target = { appHandle: app.appHandle, windowId }
  const read = await dispatch(binding, { method: 'getState', params: target })
  state.fail = 'task_paused'
  state.failName = 'phone_list_elements'
  await assert.rejects(dispatch(binding, { method: 'getState', params: target }), { code: 'task_paused' })
  await assert.rejects(dispatch(binding, { method: 'click',
    params: { ...target, elementId: '@e51', snapshotId: read.snapshotId } }), { code: 'NEEDS_OBSERVATION' })
  assert.equal(state.calls.filter(call => call.name === 'phone_tap').length, 0)
})

test('no package-based identity can substitute for a missing or conflicting Android identity', async () => {
  const row = { package: PACKAGE, user: 0 }
  for (const apps of [[row], ['a', 'b'].map(c => ({ ...row, cuaIdentity: { id: c.repeat(64), persistable: true } }))]) {
    const dispatch = createDispatcher({
      transport: {
        async rpc() { return { schemaVersion: 1, tools: TOOLS } },
        async call() { return { content: { ok: true, apps } } },
      },
      session: { async claim() { return { token: 'test-turn' } } },
    })
    await assert.rejects(dispatch({ agent: {} }, { method: 'getApp', params: { selector: PACKAGE } }),
      { code: 'INVALID_PAYLOAD' })
  }
})

test('malformed action receipts cannot be interpreted as successful or replayed', async () => {
  for (const tapReply of [{}, { ok: true }, { dispatched: true }, { ok: true, dispatched: 'no' }]) {
    const { state, dispatch, binding, app, windowId } = await setup({ tapReply })
    const params = { appHandle: app.appHandle, windowId }
    await dispatch(binding, { method: 'getState', params })
    const tap = () => dispatch(binding, { method: 'click', params: { ...params, x: 20, y: 32 } })
    await assert.rejects(tap(), { code: 'INVALID_TOOL_RESULT' })
    await assert.rejects(tap(), { code: 'NEEDS_OBSERVATION' })
    assert.equal(state.calls.filter(c => c.name === 'phone_tap').length, 1)
  }
})

test('permission changes after dispatch and failed screenshots both retire the old target', async () => {
  for (const [name, method, failure] of [
    ['phone_tap', 'click', 'phone_permission_changed'],
    ['phone_tap', 'click', 'task_paused'],
    ['phone_observe', 'screenshot', 'phone_screenshot_unavailable'],
  ]) {
    const { state, dispatch, binding, app, windowId } = await setup()
    const params = { appHandle: app.appHandle, windowId }
    await dispatch(binding, { method: 'getState', params })
    state.failName = name
    state.fail = failure
    await assert.rejects(dispatch(binding, { method, params: { ...params, x: 10, y: 15 } }), { code: failure })
    state.fail = null
    await assert.rejects(dispatch(binding, { method: 'click', params: { ...params, x: 10, y: 15 } }),
      { code: 'NEEDS_OBSERVATION' })
    assert.equal(state.calls.filter(c => c.name === 'phone_tap').length, method === 'click' ? 1 : 0)
  }
})

test('incomplete claims and unsupported capabilities stop before device calls', async () => {
  for (const [token, schemaVersion, code] of [[undefined, 1, 'INVALID_BINDING'], ['t', -1, 'INVALID_RESPONSE'],
    ['t', 1.5, 'INVALID_RESPONSE'], ['t', 2, 'INVALID_RESPONSE']]) {
    const state = { calls: [], capabilities: { schemaVersion, tools: TOOLS } }
    const dispatch = createDispatcher({
      transport: createTransport(state),
      session: { async claim() { return { token } } },
    })
    await assert.rejects(dispatch({ agent: {} }, { method: 'listApps' }), { code })
    assert.deepEqual(state.calls, [])
  }
})

test('handback refreshes only the requested read once with the same app and display', async () => {
  const small = { displayWidth: 2, displayHeight: 2, bounds: { x: 0, y: 0, width: 2, height: 2 } }
  for (const method of ['getState', 'listWindows', 'screenshot', 'activate']) {
    const { state, dispatch, binding, app, windowId } = await setup({ meta: metadata(small) })
    const params = { appHandle: app.appHandle, windowId }
    const previous = await dispatch(binding, { method: 'getState', params })
    const name = method === 'screenshot' ? 'phone_observe' : 'phone_list_elements'
    state.interruptNext = name
    state.interruptRpc = method === 'screenshot' || method === 'listWindows'
    const start = state.calls.length
    await dispatch(binding, { method, params })
    const calls = state.calls.slice(start)
    assert.deepEqual(calls.map(c => c.name), [name, name])
    assert.equal(calls[0].binding.cuaApplicationId, 'a'.repeat(64))
    assert.deepEqual(calls[1].binding, calls[0].binding)
    if (method === 'screenshot') assert.equal(calls[1].binding.captureOnly, true)
    await assert.rejects(dispatch(binding, { method: 'click',
      params: { ...params, elementId: '@e51', snapshotId: previous.snapshotId } }))
    assert.ok(!state.calls.some(c => c.name === 'phone_tap'))
  }
})

test('two handbacks do not loop and an interrupted input is never sent twice', async () => {
  const { state, dispatch, binding, app, windowId } = await setup()
  const params = { appHandle: app.appHandle, windowId }
  state.failName = 'phone_list_elements'
  state.fail = 'manual_control_changed'
  const start = state.calls.length
  await assert.rejects(dispatch(binding, { method: 'getState', params }), { code: state.fail })
  assert.equal(state.calls.length, start + 2)
  state.fail = null
  const { snapshotId } = await dispatch(binding, { method: 'getState', params })
  state.interruptNext = 'phone_tap'
  const tap = () => dispatch(binding, { method: 'click', params: { ...params, elementId: '@e51', snapshotId } })
  await assert.rejects(tap(), { code: 'manual_control_changed' })
  await assert.rejects(tap(), { code: 'NEEDS_OBSERVATION' })
  state.failName = 'phone_list_elements'
  state.fail = 'phone_target_changed'
  await assert.rejects(dispatch(binding, { method: 'listWindows', params }), /Do not relaunch/)
  await assert.rejects(dispatch(binding, { method: 'launchApp', params }), { code: 'NEEDS_OBSERVATION' })
  assert.equal(state.calls.filter(c => c.name === 'phone_tap').length, 1)
  assert.equal(state.calls.filter(c => c.name === 'phone_launch_app').length, 1)
})

test('a retired window after handback points to fresh host selection without background claims', async () => {
  const { state, dispatch, binding, app, windowId } = await setup()
  const params = { appHandle: app.appHandle, windowId }
  state.interruptNext = 'phone_list_elements'
  state.failName = 'phone_list_elements'
  state.fail = 'phone_target_changed'
  state.agentMessage = 'The authorized app is no longer foreground. Stop and report.'
  await assert.rejects(dispatch(binding, { method: 'getState', params }), error => {
    assert.equal(error.code, state.fail)
    assert.ok(error.message.includes('android:0:' + PACKAGE))
    assert.match(error.message, /getApp/)
    assert.doesNotMatch(error.message, /foreground|stop and report/i)
    return true
  })
  await assert.rejects(dispatch(binding, { method: 'listWindows', params }), { code: 'UNKNOWN_APP' })
  const fresh = await dispatch(binding, { method: 'getApp', params: { selector: 'android:0:' + PACKAGE } })
  assert.notEqual(fresh.appHandle, app.appHandle)
  assert.equal(state.calls.filter(c => c.name === 'phone_launch_app').length, 1)
})

test('explicit app selection on the next turn launches on a fresh secondary display', async () => {
  let token = 'first'
  const state = { capabilities: { schemaVersion: 1, tools: TOOLS }, calls: [], snapshot: 0 }
  const binding = { agent: {} }
  const dispatch = createDispatcher({ transport: createTransport(state), session: { async claim() { return { token } } } })
  const call = (method, params) => dispatch(binding, { method, params })
  const select = async () => (await call('getApp', { selector: PACKAGE })).appHandle
  const old = await select()
  await call('launchApp', { appHandle: old })
  assert.equal(await select(), old)
  token = 'second'
  state.meta = state.launchMeta = metadata({ displayId: 3, displayInstance: 'display:3:gen:2' })
  const appHandle = await select()
  assert.notEqual(appHandle, old)
  await assert.rejects(call('listWindows', { appHandle: old }), { code: 'UNKNOWN_APP' })
  assert.equal((await call('launchApp', { appHandle })).running, true)
  const launches = state.calls.filter(c => c.name === 'phone_launch_app')
  assert.equal(launches.length, 2)
  assert.equal(launches[1].binding.androidUse, undefined)
  assert.equal((await call('listWindows', { appHandle })).length, 1)
  assert.equal(await select(), appHandle)
})

test('explicit app selection cannot bypass a pending input from another turn', async () => {
  let token = 'first'
  const state = { capabilities: { schemaVersion: 1, tools: TOOLS }, calls: [], snapshot: 0 }
  const binding = { agent: {} }
  const dispatch = createDispatcher({ transport: createTransport(state), session: { async claim() { return { token } } } })
  const call = (method, params) => dispatch(binding, { method, params })
  const { appHandle } = await call('getApp', { selector: PACKAGE })
  const [{ windowId }] = await call('listWindows', { appHandle })
  const { snapshotId } = await call('getState', { appHandle, windowId })
  state.failName = 'phone_tap'
  state.fail = 'phone_execution_unconfirmed'
  await assert.rejects(call('click', { appHandle, windowId, snapshotId, elementId: '@e51' }), { code: state.fail })
  token = 'second'
  assert.equal((await call('getApp', { selector: PACKAGE })).appHandle, appHandle)
  await assert.rejects(call('launchApp', { appHandle }), { code: 'NEEDS_OBSERVATION' })
  assert.equal(state.calls.filter(c => c.name === 'phone_launch_app').length, 0)
})

test('same-package copy switches renew the old binding only after confirmation and keep uncertain input fenced', async () => {
  for (const mode of ['confirmed', 'window', 'tree', 'uncertain']) {
    const state = { capabilities: { schemaVersion: 1, tools: TOOLS }, calls: [], snapshot: 0 }
    const transport = createTransport(state)
    const original = transport.call
    transport.call = async (name, args, binding) => {
      if (name === 'phone_launch_app') {
        assert.equal(binding.cuaApplicationId, (args.user === 10 ? 'b' : 'a').repeat(64))
        state.meta = state.launchMeta = metadata({ user: args.user })
      }
      const result = await original(name, args, binding)
      if (name === 'phone_list_apps') result.content.apps.push({
        package: PACKAGE, user: 10, label: 'Dynamic', cuaIdentity: { id: 'b'.repeat(64), persistable: true },
      })
      return result
    }
    const dispatch = createDispatcher({ transport, session: { async claim() { return { token: 'same-turn' } } } })
    const binding = { agent: {} }
    const call = (method, params) => dispatch(binding, { method, params })
    const select = async user => (await call('getApp', { selector: 'android:' + user + ':' + PACKAGE })).appHandle
    const appHandle = await select(0)
    await call('launchApp', { appHandle })
    const { windowId, snapshotId } = await call('getState', { appHandle })
    const old = { appHandle, windowId, snapshotId, elementId: '@e51' }
    if (mode === 'uncertain') {
      state.fail = 'phone_execution_unconfirmed'
      state.failName = 'phone_tap'
      await assert.rejects(call('click', old), { code: state.fail })
    }
    const copy = await select(10)
    assert.equal(await select(0), appHandle, 'selection alone is not a switch')
    state.launchOnly = mode === 'window' || mode === 'tree'
    await call('launchApp', { appHandle: copy })
    if (state.launchOnly) {
      assert.equal(await select(0), appHandle, 'dispatch alone is not a confirmed switch')
      await call(mode === 'window' ? 'listWindows' : 'getState', { appHandle: copy })
    }
    const back = await select(0)
    if (mode === 'uncertain') {
      assert.equal(back, appHandle)
      await assert.rejects(call('launchApp', { appHandle: back }), { code: 'NEEDS_OBSERVATION' })
    } else {
      assert.notEqual(back, appHandle)
      await assert.rejects(call('click', old), { code: 'UNKNOWN_APP' })
      state.launchOnly = false
      await call('launchApp', { appHandle: back })
      assert.equal(state.calls.at(-1).binding.androidUse, undefined)
      await assert.rejects(call('click', { ...old, appHandle: back }), { code: 'NEEDS_OBSERVATION' })
    }
    assert.equal(state.calls.filter(c => c.name === 'phone_tap').length, mode === 'uncertain' ? 1 : 0)
  }
})
