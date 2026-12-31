/** Dispatcher translating CUA native operations to authorized Deck phone calls. */
import { randomUUID } from 'node:crypto'
import { mapInput, supportedKeys, validateGeometry } from './input.js'
import { decodeObservation, decodeScreenshot, validDisplay } from './observation.js'

export const ANDROID_METHODS = Object.freeze([
  'getCapabilities', 'listApps', 'findApps', 'getApp', 'launchApp', 'activate', 'listWindows',
  'listActions', 'getActionSchema', 'invoke', 'performAction',
  'getState', 'screenshot', 'click', 'scroll', 'setValue', 'typeText', 'pressKey',
])
const controlActions = ['ACTION_CLICK', 'ACTION_CONTEXT_CLICK', 'ACTION_LONG_CLICK']
const PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/
const SAFE_CODE = /^[A-Za-z0-9_./-]{1,80}$/
function fail(code, message, cause) {
  const error = new Error(message)
  error.code = code
  if (cause !== undefined) error.cause = cause
  return error
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function safeCode(value, fallback) {
  if (typeof value === 'string' && SAFE_CODE.test(value)) return value
  return fallback
}

function appIdFor(pkg, user) {
  return `android:${user}:${pkg}`
}

function requireContent(result) {
  if (!isObject(result) || !isObject(result.content)) {
    throw fail('INVALID_TOOL_RESULT', 'Deck phone tool result has no content object')
  }
  const content = result.content
  if (content.ok === false || (typeof content.error === 'string' && content.error.length > 0)) {
    const code = safeCode(content.error, 'PHONE_ACTION_FAILED')
    const agentMessage = typeof content.agentMessage === 'string' &&
      content.agentMessage.length > 0 && content.agentMessage.length <= 2000
      ? content.agentMessage : null
    const error = fail(code, agentMessage ?? `Deck phone operation failed (${code})`)
    error.deviceFailure = true
    error.hasAgentMessage = agentMessage !== null
    throw error
  }
  if (content.ok !== true) throw fail('INVALID_TOOL_RESULT', 'Missing Deck phone result status')
  return content
}

function receipt(result) {
  const content = requireContent(result)
  if (typeof content.dispatched !== 'boolean') {
    throw fail('INVALID_TOOL_RESULT', 'Missing dispatch confirmation. Observe the window before further input.')
  }
  return content
}

function readApps(content) {
  if (!Array.isArray(content.apps)) {
    throw fail('INVALID_PAYLOAD', 'phone_list_apps result has no apps list')
  }
  const rows = new Map()
  for (const entry of content.apps) {
    if (!isObject(entry) || typeof entry.package !== 'string' || !PACKAGE.test(entry.package)) {
      throw fail('INVALID_PAYLOAD', 'phone_list_apps returned an invalid application entry')
    }
    const user = entry.user === undefined ? 0 : entry.user
    if (!Number.isSafeInteger(user) || user < 0 || user > 2147483647) {
      throw fail('INVALID_PAYLOAD', 'phone_list_apps returned an invalid Android user')
    }
    const label = typeof entry.label === 'string' && entry.label.length > 0
      ? entry.label : entry.package
    const identity = entry.cuaIdentity
    if (!isObject(identity) || typeof identity.id !== 'string' ||
        !/^[a-f0-9]{64}$/.test(identity.id) || typeof identity.persistable !== 'boolean') {
      throw fail('INVALID_PAYLOAD', 'Deck supplied an invalid application identity')
    }
    const id = appIdFor(entry.package, user)
    if (rows.has(id)) throw fail('INVALID_PAYLOAD', 'Ambiguous Android application identity')
    rows.set(id, {
      id,
      package: entry.package,
      user,
      label,
      copy: entry.user !== undefined,
      identity,
      blocked: entry.blocked === true,
      // Deck marks the app that is currently on its authorized display. An
      // already-open app must not be launched again just because this handle
      // has not been bound to a window yet.
      running: entry.isRunning === true,
    })
  }
  return [...rows.values()]
}

function listEntry(row) {
  return {
    id: row.id,
    identity: null,
    name: row.label,
    bundleId: row.package,
    isRunning: row.running === true,
  }
}

function findEntry(row) {
  return {
    id: row.id,
    identity: null,
    displayName: row.label,
    isRunning: row.running === true,
  }
}

function metadataTarget(payload, handle) {
  if (!isObject(payload) || !isObject(payload.androidUse)) {
    throw fail('INVALID_METADATA', 'Trusted androidUse window metadata is required')
  }
  const metadata = payload.androidUse
  if (metadata.package !== handle.package || metadata.user !== handle.user) {
    throw fail('TARGET_MISMATCH', 'Device metadata does not match the selected application')
  }
  if (typeof metadata.displayInstance !== 'string' || !metadata.displayInstance.trim() || metadata.displayInstance.length > 200) {
    throw fail('INVALID_METADATA', 'Android display instance is required')
  }
  if (!validDisplay(metadata.displayId, metadata.displayInstance)) {
    throw fail('INVALID_METADATA', 'Device metadata must target the configured display')
  }
  const previous = handle.metadata
  if (previous && (previous.displayId !== metadata.displayId ||
      previous.displayInstance !== metadata.displayInstance)) {
    throw fail('TARGET_MISMATCH', 'The authorized display changed; select the application again')
  }
  if (previous && previous.generation > metadata.generation) {
    throw fail('STALE_GENERATION', 'The device returned an older window')
  }
  if (!Number.isSafeInteger(metadata.generation) || metadata.generation < 0) {
    throw fail('INVALID_METADATA', 'Device metadata generation is invalid')
  }
  if (typeof metadata.windowId !== 'string' || metadata.windowId.length === 0) {
    throw fail('INVALID_METADATA', 'Device metadata windowId is invalid')
  }
  validateGeometry(metadata)
  return {
    appHandle: handle.appHandle,
    package: handle.package,
    user: handle.user,
    windowId: metadata.windowId,
    generation: metadata.generation,
    displayId: metadata.displayId,
    metadata,
  }
}

function sameWindow(before, after) {
  return before.windowId === after.windowId && before.generation === after.generation &&
    before.displayWidth === after.displayWidth && before.displayHeight === after.displayHeight &&
    ['x', 'y', 'width', 'height'].every(key => before.bounds[key] === after.bounds[key])
}

// The device owns stable identity and re-resolves it immediately before input.
// A tree read admits only the IDs the model could see. Screenshots do not retire them.
function observedRefs(content) {
  const refs = new Map()
  if (Array.isArray(content.elements)) {
    for (const element of content.elements) {
      if (!isObject(element)) continue
      const ref = element.ref
      if (typeof ref === 'string' && ref) {
        const actions = []
        if (element.enabled !== false) {
          if (element.clickable === true) actions.push('ACTION_CLICK')
          if (element.contextClickable === true) actions.push('ACTION_CONTEXT_CLICK')
          if (element.longClickable === true) actions.push('ACTION_LONG_CLICK')
        }
        refs.set(ref, { ref, actions })
      }
      const parent = element.actionableParent
      if (typeof parent === 'string' && parent && !refs.has(parent)) refs.set(parent, parent)
    }
  } else if (typeof content.tree === 'string') {
    for (const [, ref] of content.tree.matchAll(/^\s*\[([^\]\s]+)\]/gm)) refs.set(ref, ref)
  }
  return refs
}

function admitObservation(handle, target) {
  handle.metadata = target.metadata
  handle.pending = false
  handle.observed = true
}

function invalidateObservation(handle) {
  handle.observed = false
  handle.refs = null
  handle.snapshotId = undefined
}

function negotiate(caps) {
  if (!isObject(caps)) {
    throw fail('INVALID_RESPONSE', 'Android capabilities response is not an object')
  }
  if (caps.schemaVersion !== 1) {
    throw fail('INVALID_RESPONSE', 'Unsupported Android capabilities schemaVersion')
  }
  if (!Array.isArray(caps.tools) || !caps.tools.every(tool => typeof tool === 'string')) {
    throw fail('INVALID_RESPONSE', 'Android capabilities tools list is invalid')
  }
  const offered = new Set(caps.tools)
  const methods = ['getCapabilities']
  // The host selects a signed application before granting a window or input.
  if (offered.has('phone_list_apps')) {
    methods.push('listApps', 'findApps')
    if (offered.has('phone_launch_app')) {
      methods.push('getApp', 'launchApp')
      if (offered.has('phone_list_elements')) {
        methods.push('listWindows', 'getState')
        if (offered.has('phone_tap')) methods.push('activate')
        // 旧版 App 的 tap 可退回坐标，不能承诺 invoke 的纯控件语义。
        // 所有在用 APK 均支持原生控件单击后可删除 nativeClick 协商。
        if (offered.has('phone_tap') && caps.nativeClick === true) {
          methods.push('listActions', 'getActionSchema', 'invoke', 'performAction')
        }
        if (offered.has('phone_screenshot') || offered.has('phone_observe')) methods.push('screenshot')
        if (offered.has('phone_tap')) methods.push('click')
        if (offered.has('phone_scroll')) methods.push('scroll')
        if (offered.has('phone_type_text') && offered.has('phone_clear_text')) methods.push('setValue')
        if (offered.has('phone_type_text') && caps.focusedTextInsertion === true) methods.push('typeText')
        if (offered.has('phone_back') || offered.has('phone_press_key')) methods.push('pressKey')
      }
    }
  }
  return { methods, tools: offered, sessionLocked: caps.sessionLocked,
    disconnected: caps.unavailableReason === 'accessibility_disconnected' && !offered.has('phone_tap') }
}

/**
 * Create the single CUA-to-Deck dispatcher shared by every native channel.
 * @param deps - Trusted transport, session manager and optional logger.
 * @returns Dispatch function accepting (binding, {id, method, params}, signal).
 */
export function createDispatcher(deps) {
  if (!isObject(deps) || !isObject(deps.transport) ||
      typeof deps.transport.rpc !== 'function' || typeof deps.transport.call !== 'function') {
    throw fail('INVALID_OPTIONS', 'createDispatcher requires the Deck transport')
  }
  if (!isObject(deps.session) || typeof deps.session.claim !== 'function') {
    throw fail('INVALID_OPTIONS', 'createDispatcher requires the session manager')
  }
  const transport = deps.transport
  const session = deps.session
  const connections = new WeakMap()

  function connectionFor(binding) {
    if (!isObject(binding) || !isObject(binding.agent)) {
      throw fail('INVALID_BINDING', 'A trusted Agent binding is required')
    }
    let connection = connections.get(binding)
    if (!connection) {
      connection = { token: null, handles: new Map() }
      connections.set(binding, connection)
    }
    return connection
  }

  function clearObservations(connection) {
    for (const handle of connection.handles.values()) invalidateObservation(handle)
  }

  function handleFor(connection, appHandle) {
    if (typeof appHandle !== 'string' || appHandle.length === 0) {
      throw fail('INVALID_ARGUMENT', 'A trusted appHandle is required')
    }
    const handle = connection.handles.get(appHandle)
    if (!handle) {
      throw fail('UNKNOWN_APP', 'This application handle expired. Select the original application by exact id and read its current window before acting.')
    }
    return handle
  }

  function signalWithTurn(binding, signal) {
    const turnSignal = typeof session.signal === 'function' ? session.signal(binding) : undefined
    if (turnSignal && signal) return AbortSignal.any([signal, turnSignal])
    return turnSignal || signal
  }

  async function callTool(binding, tool, args, expected, signal) {
    const bound = expected === undefined ? binding : { ...binding, androidUse: expected }
    const promise = transport.call(tool, args, bound, signal)
    if (typeof session.track === 'function') session.track(binding, promise)
    const result = await promise
    signal.throwIfAborted()
    return result
  }

  async function rpcCall(binding, method, params, signal) {
    const promise = transport.rpc(method, params, binding, signal)
    if (typeof session.track === 'function') session.track(binding, promise)
    return promise
  }

  async function sendInput(method, connection, binding, params, signal) {
    const handle = handleFor(connection, params.appHandle)
    const byRef = params.elementId !== undefined
    // After an explicit dispatch receipt, an element-addressed action can be
    // resolved by the device again without a fresh tree. Coordinate/scroll/back
    // input still needs a fresh observation because the previous action may
    // have moved the page under those coordinates. Every error or uncertain
    // receipt leaves pending as "input" and blocks replay until observation.
    if (!handle.observed ||
        (handle.pending && !(byRef && handle.pending === 'dispatched'))) {
      throw fail('NEEDS_OBSERVATION', 'No input sent by this call. Read app.getWindows() and the latest window tree before input. Do not replay an unconfirmed action.')
    }
    // The host attaches its most recent tree ID to pixel operations, too.
    // Only element operations need it; relative coordinates are already converted by DSH.
    const expected = handle.metadata
    const contextClick = method === 'click' && params.mouseButton === 'right'
    if (contextClick && (!byRef || !connection.capabilities.methods.includes('performAction') ||
        params.useSystemInput === true || params.x !== undefined || params.y !== undefined ||
        (params.clickCount ?? 1) !== 1 || (params.modifiers?.length ?? 0) !== 0)) {
      throw fail('UNSUPPORTED_INPUT', 'A context click requires one observed control with ACTION_CONTEXT_CLICK. A long press is a different action.')
    }
    const nativeClick = contextClick || method === 'invoke' || method === 'performAction' || method === 'listActions'
    const action = contextClick ? 'ACTION_CONTEXT_CLICK' : method === 'performAction' ? params.action : 'ACTION_CLICK'
    const input = nativeClick
      ? { elementId: params.elementId, snapshotId: params.snapshotId, windowId: params.windowId }
      : byRef ? params : { ...params, snapshotId: undefined }
    const command = mapInput(nativeClick ? 'click' : method, input, {
      ...expected, windowId: handle.windowId,
      refs: handle.refs, snapshotId: handle.snapshotId,
    })
    if (nativeClick) {
      // Never infer an action from a label, its parent or a coordinate.
      const actions = handle.refs.get(params.elementId)?.actions ?? []
      if (method === 'listActions') return [...actions]
      if (method === 'invoke' && !actions.includes(action)) return { dispatched: false }
      if (!actions.includes(action) || params.argument != null) {
        throw fail('UNSUPPORTED_INPUT', 'Only an advertised action from listActions is available. No input was sent. Context click and long press are distinct.')
      }
    }
    if (!connection.capabilities.tools.has(command.name)) {
      throw fail('UNSUPPORTED_INPUT', 'This key is unavailable on the connected device. Do not send it again.')
    }
    // A refusal may arrive after Android has already started the input. Only
    // an explicit receipt can say it wasn't dispatched. Never infer that from an error code.
    handle.pending = 'input'
    // DSH resolves the per-call system input route and any consent before this backend runs.
    // Only the signed transport sees this intent. Never turn a failed click into a second call.
    const route = nativeClick ? { ...binding, refSystemInput: false, nativeAction: action }
      : byRef && method === 'click' && command.arguments.clicks === 1
      ? { ...binding, refSystemInput: params.useSystemInput === true } : binding
    const result = await callTool(route, command.name, command.arguments, expected, signal)
    const { dispatched } = receipt(result)
    handle.pending = dispatched ? 'dispatched' : false
    return { dispatched }
  }

  async function listDeviceApps(connection, binding, signal) {
    const result = await callTool(binding, 'phone_list_apps', {}, undefined, signal)
    const content = requireContent(result)
    return readApps(content)
  }

  async function resolveSelector(connection, binding, selector, signal) {
    if (typeof selector !== 'string' || selector.length === 0) {
      throw fail('INVALID_ARGUMENT', 'A non-empty application selector is required')
    }
    const rows = await listDeviceApps(connection, binding, signal)
    let matches = rows.filter(row => row.id === selector)
    // A disappeared profile must never resolve to another app with that ID as its label.
    if (!matches.length && selector.startsWith('android:')) {
      throw fail('APP_NOT_FOUND', 'The selected Android app and profile are no longer listed.')
    }
    if (matches.length === 0) matches = rows.filter(row => row.package === selector)
    if (matches.length === 0) matches = rows.filter(row => row.label === selector)
    if (matches.length === 0) {
      const lower = selector.toLowerCase()
      matches = rows.filter(row => row.label.toLowerCase() === lower)
    }
    if (matches.length === 0) throw fail('APP_NOT_FOUND', 'No Android application matches the selector')
    if (matches.length > 1) throw fail('AMBIGUOUS_APP', 'The selector matches more than one Android application')
    if (matches[0].blocked) throw fail('APP_BLOCKED', 'Deck does not allow this application')
    return matches[0]
  }

  function ensureHandle(connection, row) {
    const id = row.identity.id
    for (const handle of connection.handles.values()) {
      if (handle.package === row.package && handle.user === row.user &&
          handle.authorization.id === id) {
        // Only an explicit re-selection after a display or application change
        // may replace this handle. Never drop an uncertain action.
        if (!handle.reselect || (handle.pending && handle.pending !== 'dispatched')) return handle
        connection.handles.delete(handle.appHandle)
        break
      }
    }
    const appHandle = `android-app-${randomUUID()}`
    const authorization = {
      id,
      name: row.label,
      ...(row.identity.persistable ? {} : { persistable: false }),
    }
    const handle = {
      appHandle,
      package: row.package,
      user: row.user,
      copy: row.copy,
      name: row.label,
      authorization,
      // CUA's window handle is logical and stable for this app session. The
      // device-side Accessibility window id can change between observations.
      windowId: `android-window-${randomUUID()}`,
      observed: false,
      pending: false,
    }
    connection.handles.set(appHandle, handle)
    return handle
  }

  // A handback invalidates every old observation. Only renew the requested read,
  // at most once, with the original signed app and display. Never replay an action.
  async function readWindow(connection, binding, expected, signal, screenshot = false) {
    const tool = !screenshot ? 'phone_list_elements'
      : connection.capabilities.tools.has('phone_screenshot') ? 'phone_screenshot' : 'phone_observe'
    const scope = tool === 'phone_observe' ? { ...binding, captureOnly: true } : binding
    const read = async () => {
      const result = await callTool(scope, tool, {}, expected, signal)
      requireContent(result)
      return result
    }
    try {
      return await read()
    } catch (error) {
      if (error?.code !== 'manual_control_changed' || connection.token !== binding.turnToken) throw error
      clearObservations(connection)
      signal.throwIfAborted()
      return read()
    }
  }

  // Deck binds window queries to the last launched application. After a
  // confirmed switch, probing an earlier app's metadata before launching it
  // would query the wrong signed target. Renew it on the next explicit getApp.
  function confirmLaunch(connection, handle) {
    if (handle.pending !== 'launch' && handle.pending !== 'opening') return
    handle.pending = false
    for (const other of connection.handles.values()) {
      if (other !== handle && other.metadata && !other.pending) other.reselect = true
    }
  }

  // Keep the logical handle across page changes. Only Deck can establish current visibility.
  async function locateWindow(connection, handle, binding, signal) {
    let result
    try {
      result = await readWindow(connection, { ...binding, windowOnly: true }, handle.metadata, signal)
    } catch (error) {
      // Both structured tool failures and MCP isError replies reach this path.
      if (!['phone_app_not_ready', 'phone_metadata_unavailable'].includes(error?.code)) throw error
      // 旧版 App 兼容：Dev.15 前的只读通道把权限不足和窗口为空都报为 metadata_unavailable。
      // 所有在用 APK 都返回 phone_setup_required 后删掉这条转换，保留正常的空窗口语义。
      if (error.code === 'phone_metadata_unavailable' && !connection.capabilities.tools.has('phone_tap')) {
        throw fail('phone_setup_required', connection.capabilities.disconnected
          ? '手机助手的无障碍服务已断开，请用户重新开启无障碍。'
          : '当前只能尝试读取窗口文字，未能读取此窗口。请用户检查无障碍服务，停止重复查询。')
      }
      invalidateObservation(handle)
      // Retain the last display as an expectation only. A later query cannot silently
      // attach an old handle to a different display instance.
      if (handle.pending === 'launch') handle.pending = false
      return null
    }
    const { content } = result
    if (content.currentApp !== undefined && content.currentApp !== handle.package) {
      throw fail('TARGET_MISMATCH', 'Android reported another application')
    }
    const { metadata } = metadataTarget(result, handle)
    if (handle.metadata && !sameWindow(handle.metadata, metadata)) invalidateObservation(handle)
    handle.metadata = metadata
    confirmLaunch(connection, handle)
    return metadata
  }

  async function readObservation(connection, handle, binding, signal) {
    invalidateObservation(handle)
    const result = await readWindow(connection, binding, handle.metadata, signal)
    const { content } = result
    const target = metadataTarget(result, handle)
    const state = decodeObservation(result, target)
    confirmLaunch(connection, handle)
    admitObservation(handle, target)
    state.windowId = handle.windowId
    state.windows = state.windows.filter(window => window.windowId === target.windowId)
      .map(window => ({ ...window, windowId: handle.windowId }))
    handle.refs = observedRefs(content)
    handle.snapshotId = state.snapshotId
    return state
  }

  const handlers = {
    async getCapabilities(connection, binding, params, signal) {
      const caps = connection.capabilities
      return {
        methods: caps.methods,
        supportedKeys: caps.methods.includes('pressKey') ? supportedKeys(caps.tools) : [],
        permissions: {
          // Read-only window text is not an interactive accessibility grant.
          accessibility: caps.methods.includes('click'),
          screenRecording: caps.methods.includes('screenshot'),
        },
        sessionLocked: typeof caps.sessionLocked === 'boolean' ? caps.sessionLocked : null,
      }
    },

    async listApps(connection, binding, params, signal) {
      const rows = await listDeviceApps(connection, binding, signal)
      return rows.map(listEntry)
    },

    async findApps(connection, binding, params, signal) {
      const query = params.query
      if (query !== null && typeof query !== 'string') {
        throw fail('INVALID_ARGUMENT', 'findApps query must be a string or null')
      }
      if (typeof query === 'string' && query.length > 0 && query.trim().length === 0) {
        throw fail('INVALID_ARGUMENT', 'findApps query cannot be whitespace only')
      }
      const rows = await listDeviceApps(connection, binding, signal)
      const matches = query === null || query === ''
        ? rows
        : rows.filter(row => row.package.toLowerCase().includes(query.toLowerCase()) ||
            row.label.toLowerCase().includes(query.toLowerCase()))
      const limit = params.maxAppMatches === undefined ? 20 : params.maxAppMatches
      if (!Number.isInteger(limit) || limit < 1) {
        throw fail('INVALID_ARGUMENT', 'maxAppMatches must be a positive integer')
      }
      if (matches.length > limit) {
        throw fail('TOO_MANY_APPS', 'The application query matches too many applications')
      }
      return matches.map(findEntry)
    },

    async getApp(connection, binding, params, signal) {
      delete connection.capabilities.window
      const row = await resolveSelector(connection, binding, params.selector, signal)
      const handle = ensureHandle(connection, row)
      return {
        appHandle: handle.appHandle,
        name: handle.name,
        bundleId: handle.package,
        // DSH owns consent and auto-launch. An existing handle is not evidence of a live app.
        running: row.running,
        authorization: { ...handle.authorization },
      }
    },

    async getActionSchema(_connection, _binding, params) {
      if (!controlActions.includes(params.action)) throw fail('UNSUPPORTED_INPUT', 'Unknown Android control action.')
      return { type: 'object', properties: { argument: { type: 'null' } }, required: [], additionalProperties: false }
    },

    // DSH calls activate after the first system-input approval, before sending the
    // original action. A live window needs no launch and keeps its current snapshot.
    async activate(connection, binding, params, signal) {
      const handle = handleFor(connection, params.appHandle)
      const visible = await locateWindow(connection, handle, binding, signal)
      if (visible) return { dispatched: false, foregroundChanged: false }
      const result = await handlers.launchApp(connection, binding, params, signal, true)
      if (!result.running) throw fail('phone_app_not_ready', 'Check the authorized window before continuing.')
      return { dispatched: result.dispatched, foregroundChanged: true }
    },

    async launchApp(connection, binding, params, signal, checkedMissing = false) {
      const handle = handleFor(connection, params.appHandle)
      const canObserve = connection.capabilities.methods.includes('listWindows')
      if (!canObserve && handle.pending) {
        throw fail('NEEDS_OBSERVATION', 'The previous launch is unverified. Ask the user to check the phone.')
      }
      // A confirmed Back can close the app. Check visibility before reselecting, but
      // never treat a missing window as a receipt for an uncertain input.
      const visible = !checkedMissing && canObserve && handle.pending !== 'input' &&
        (handle.metadata || handle.pending === 'launch' || handle.pending === 'opening') &&
        await locateWindow(connection, handle, binding, signal)
      if (!visible && handle.pending === 'opening') {
        throw fail('NEEDS_OBSERVATION', 'Launch was dispatched. Ask the user to check the phone instead of launching again.')
      }
      if (handle.pending === 'input' || (visible && handle.pending === 'dispatched')) {
        throw fail('NEEDS_OBSERVATION', 'Verify the previous action before launching the application again')
      }
      let dispatched = false
      if (!visible) {
        delete connection.capabilities.window
        clearObservations(connection)
        handle.pending = 'launch'
        const result = await callTool(binding, 'phone_launch_app', {
          package: handle.package,
          ...(handle.copy ? { user: handle.user } : {}),
        }, handle.metadata, signal)
        const content = receipt(result)
        if (content.currentApp !== undefined && content.currentApp !== handle.package) {
          throw fail('TARGET_MISMATCH', 'Android launched another application')
        }
        dispatched = content.dispatched
        handle.metadata = result.androidUse == null ? undefined : metadataTarget(result, handle).metadata
        if (!handle.metadata && (content.windowConfirmed === false || !canObserve)) {
          // startActivity is a dispatch receipt only. Let getWindows perform the
          // first live read if one is available, without opening the app twice.
          handle.pending = dispatched ? 'opening' : false
          return {
            appHandle: handle.appHandle, name: handle.name, bundleId: handle.package,
            running: false, dispatched,
          }
        }
        if (!handle.metadata && !(await locateWindow(connection, handle, binding, signal))) {
          throw fail('phone_app_not_ready', 'The authorized application has no visible window.')
        }
        confirmLaunch(connection, handle)
      }
      return {
        appHandle: handle.appHandle,
        name: handle.name,
        bundleId: handle.package,
        running: true,
        dispatched,
      }
    },

    async listWindows(connection, binding, params, signal) {
      const handle = handleFor(connection, params.appHandle)
      const window = await locateWindow(connection, handle, binding, signal)
      if (!window) return []
      return [{
        windowId: handle.windowId, appName: handle.name, title: '',
        bounds: { ...window.bounds }, isOnScreen: true, onCurrentSpace: null,
      }]
    },

    async getState(connection, binding, params, signal) {
      const handle = handleFor(connection, params.appHandle)
      if (params.windowId !== undefined) {
        if (typeof params.windowId !== 'string' || params.windowId.length === 0) {
          throw fail('INVALID_ARGUMENT', 'windowId must be a non-empty string')
        }
        if (params.windowId !== handle.windowId) {
          throw fail('WINDOW_MISMATCH', 'The requested window is not the verified target window')
        }
      }
      return readObservation(connection, handle, binding, signal)
    },

    async screenshot(connection, binding, params, signal) {
      const handle = handleFor(connection, params.appHandle)
      if (typeof params.windowId !== 'string' || params.windowId.length === 0) {
        throw fail('INVALID_ARGUMENT', 'screenshot requires a verified windowId')
      }
      if (params.windowId !== handle.windowId) {
        throw fail('WINDOW_MISMATCH', 'The screenshot window is not the verified target window')
      }
      const expected = handle.metadata
      const result = await readWindow(connection, binding, expected, signal, true)
      const target = metadataTarget(result, handle)
      const changed = !expected || !sameWindow(expected, target.metadata)
      if (changed && expected && target.metadata.generation <= expected.generation) {
        invalidateObservation(handle)
        throw fail('WINDOW_MISMATCH', 'The replaced window has no newer generation; read the current tree before input')
      }
      if (changed) invalidateObservation(handle)
      const shot = decodeScreenshot(result, target)
      shot.windowId = handle.windowId
      admitObservation(handle, target)
      if (changed) {
        // The new screenshot is usable for coordinates, but references and
        // snapshot ids from the previous page must never be accepted.
        handle.refs = null
        handle.snapshotId = undefined
      }
      return shot
    },
  }

  return async function dispatch(binding, request, signal) {
    if (!isObject(request) || typeof request.method !== 'string') {
      throw fail('INVALID_REQUEST', 'A native request with a method is required')
    }
    if (!ANDROID_METHODS.includes(request.method)) {
      throw fail('UNSUPPORTED_METHOD', `Unsupported native method: ${request.method}`)
    }
    const params = request.params === undefined ? {} : request.params
    if (!isObject(params)) {
      throw fail('INVALID_ARGUMENT', 'Native request params must be an object')
    }
    if (signal !== undefined && (!signal || typeof signal.aborted !== 'boolean')) {
      throw fail('INVALID_REQUEST', 'An AbortSignal is required')
    }
    if (signal?.aborted) {
      throw fail('CANCELLED', 'Native operation was cancelled before dispatch')
    }
    const connection = connectionFor(binding)
    const claim = await session.claim(binding, signal, request.method)
    const token = claim?.token
    if (typeof token !== 'string' || !token) {
      throw fail('INVALID_BINDING', 'A claimed Android turn is required')
    }
    if (connection.token !== token) {
      connection.token = token
      connection.capabilities = undefined
      for (const handle of connection.handles.values()) {
        if (handle.metadata?.displayId > 0) handle.reselect = true
        if (handle.pending === 'opening') handle.pending = false
      }
      clearObservations(connection)
    }
    const activeSignal = signalWithTurn(binding, signal) || new AbortController().signal
    if (activeSignal.aborted) {
      throw fail('CANCELLED', 'Native operation was cancelled before dispatch')
    }
    // Agents can start with getApp. Negotiate before any phone tool, once per turn.
    if (!connection.capabilities) {
      const caps = await rpcCall(binding, 'phone/capabilities', {}, activeSignal)
      activeSignal.throwIfAborted()
      connection.capabilities = negotiate(caps)
      await deps.onCapabilities?.(binding, connection.capabilities)
      activeSignal.throwIfAborted()
    }
    const { methods, disconnected } = connection.capabilities
    if (disconnected && (methods.length === 1 || (!methods.includes(request.method) &&
        ['listWindows', 'getState', 'click', 'scroll', 'setValue', 'pressKey'].includes(request.method)))) {
      // Do not cache the loss. A subsequent call may already have a restored service.
      connection.capabilities = undefined
      clearObservations(connection)
      await deps.onCapabilities?.(binding, undefined)
      throw fail('phone_permission_changed', '手机助手的无障碍服务已断开，请用户重新开启无障碍。')
    }
    if (!methods.includes(request.method)) {
      throw fail('UNSUPPORTED_METHOD', `${request.method} is unavailable. Check the current capabilities for a supported equivalent. Respect access restrictions.`)
    }
    try {
      // The app-selection identity is plugin-internal. Deck uses it to verify
      // that an authorized app handle still belongs to the same installed app.
      const selected = connection.handles.get(params.appHandle)
      const scoped = { ...binding, turnToken: token }
      if (selected && !['getApp', 'findApps', 'listApps'].includes(request.method)) {
        scoped.cuaApplicationId = selected.authorization.id
      }
      if (Object.hasOwn(handlers, request.method)) {
        return await handlers[request.method](connection, scoped, params, activeSignal)
      }
      return await sendInput(request.method, connection, scoped, params, activeSignal)
    } catch (error) {
      if (connection.token === token && !activeSignal.aborted &&
          ['phone_permission_changed', 'phone_setup_required', 'phone_plugin_disabled', 'phone_connection_lost'].includes(error?.code)) {
        connection.capabilities = undefined
        clearObservations(connection)
        await deps.onCapabilities?.(binding, undefined)
      }
      const affected = connection.handles.get(params.appHandle)
      if (affected && ['screenshot', 'listWindows'].includes(request.method)) invalidateObservation(affected)
      if (affected && ['phone_target_changed', 'TARGET_MISMATCH'].includes(error?.code)) {
        if (connection.capabilities?.window?.appHandle === params.appHandle) delete connection.capabilities.window
        invalidateObservation(affected)
        // A pending action must keep its fence, even if its display disappeared.
        if (affected.pending) {
          throw fail(error.code, 'The window binding changed with an action still unverified. Verify the result by observation or ask the user if unavailable. Do not relaunch or replay the action.', error)
        }
        connection.handles.delete(params.appHandle)
        // Only the provider knows this handle was retired. Older Deck versions
        // incorrectly inferred backgrounding here. Never copy their recovery advice.
        const id = appIdFor(affected.package, affected.user)
        throw fail(error.code, `The old window binding expired. Select the same app once with getApp using the exact id "${id}". DSH checks access and opens it if needed. Read the current window and navigate to the requested page. Do not replay a previous input.`, error)
      }
      if (error && error.code === 'manual_control_changed') {
        clearObservations(connection)
        if (error.hasAgentMessage) throw error
        throw fail('manual_control_changed',
          'Control returned after the user operated the phone. Get a fresh observation and retry only steps still needed. ' +
          'If an authorized app handle is still available, call app.getWindows() once; otherwise rediscover the app. ' +
          'This does not mean the user still holds control. Do not repeat a dispatched action, request takeover again, or inspect the host.')
      }
      if (affected && ['phone_screen_changed', 'phone_permission_changed',
        'phone_permission_denied', 'ref_expired', 'phone_ref_expired', 'phone_metadata_unavailable', 'phone_app_not_ready', 'STALE_GENERATION'].includes(error?.code)) {
        invalidateObservation(affected)
      }
      throw error
    }
  }
}
