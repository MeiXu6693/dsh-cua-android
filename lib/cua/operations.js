/** Dispatcher translating CUA native operations to authorized Deck phone calls. */
import { randomUUID } from 'node:crypto'
import { mapInput, validateGeometry } from './input.js'
import { decodeObservation, decodeScreenshot } from './observation.js'

export const ANDROID_METHODS = Object.freeze([
  'getCapabilities', 'listApps', 'findApps', 'getApp', 'launchApp', 'listWindows',
  'getState', 'screenshot', 'click', 'scroll', 'setValue', 'pressKey',
])
const REQUIRED_TOOLS = [
  'phone_list_apps', 'phone_launch_app', 'phone_list_elements',
  'phone_tap', 'phone_scroll', 'phone_type_text', 'phone_clear_text', 'phone_back',
]
const PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/
const SAFE_CODE = /^[A-Za-z0-9_./-]{1,80}$/
/**
 * Recovery advice attached only to device-side failures. Dynamic page content
 * never appears here: a changed animation or clock does not invalidate a window.
 */
const DEVICE_FAILURE_MESSAGES = Object.freeze({
  phone_app_not_ready:
    'The authorized app has no ready window on the secondary display yet. ' +
    'Wait briefly and read the window with win.getAccessibilityTree() once. ' +
    'Do not call getWindows repeatedly or launch an already-open app. Do not send input until observed.',
  phone_metadata_unavailable:
    'The app has not produced a usable window yet. Wait briefly and read win.getAccessibilityTree() once; ' +
    'do not call getWindows in a loop or replay input.',
  phone_screen_changed:
    'The verified target is no longer the authorized application foreground. Read win.getAccessibilityTree() once; ' +
    'do not call getWindows in a loop or replay the previous input.',
  phone_ref_expired:
    'The element is no longer uniquely identifiable on the current screen. Read win.getAccessibilityTree() once and choose a fresh element; ' +
    'do not guess a coordinate from the old reference and do not replay the failed input.',
  phone_target_changed:
    'The authorized app is no longer foreground. Do not continue automatic input; observe once if needed, or stop and report. Do not replay the previous input.',
  SCOPE_CHANGED:
    'The verified target window changed. Call app.getWindows() once, use the unique authorized window, then read its tree.',
  WINDOW_MISMATCH:
    'The requested window does not match the verified target. Call app.getWindows() once, then use the unique authorized window.',
  TARGET_MISMATCH:
    'The device metadata no longer matches the authorized target. Call app.getWindows() once and read the unique authorized window again.',
  STALE_GENERATION:
    'The window geometry belongs to an older generation. Call app.getWindows() once and read the window again.',
  STALE_SNAPSHOT:
    'The tree snapshot is stale. Read the same window tree again with win.getAccessibilityTree() and use the new snapshotId and @e ids; do not replay the previous input.',
  STALE_REFERENCE:
    'The element reference is stale. Read the same window tree again with win.getAccessibilityTree() and use the new @e ids; do not replay the previous input.',
  ref_expired:
    'The element is no longer uniquely identifiable on the current screen. Read win.getAccessibilityTree() once and choose a fresh element; ' +
    'do not guess a coordinate from the old reference and do not replay the failed input.',
  NEEDS_OBSERVATION:
    'Observe the current window with win.getAccessibilityTree() (or take a screenshot) before sending input.',
  NEEDS_SCREENSHOT:
    'Take a fresh window screenshot before using coordinate input.',
  NEEDS_WINDOW_LISTING:
    'Call app.getWindows() and select the authorized window with app.getWindow(windowId) before reading or input.',
  phone_execution_unconfirmed:
    'The previous input may have already executed. Observe the current screen with win.getAccessibilityTree() before deciding anything; do not replay it.',
  task_paused:
    'The task was paused by the user or stopped. Stop sending input and wait for the next user message.',
})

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
    const error = fail(code, `Deck phone operation failed (${code})`)
    error.deviceFailure = true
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
    isRunning: false,
  }
}

function findEntry(row) {
  return {
    id: row.id,
    identity: null,
    displayName: row.label,
    isRunning: false,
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
  if (!Number.isSafeInteger(metadata.displayId) || metadata.displayId <= 0) {
    throw fail('INVALID_METADATA', 'Device metadata must target a positive secondary display')
  }
  const previous = handle.metadata
  if (previous && (previous.displayId !== metadata.displayId ||
      previous.displayInstance !== metadata.displayInstance)) {
    throw fail('TARGET_MISMATCH', 'The authorized secondary display changed; select the application again')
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
      for (const ref of [element.ref, element.actionableParent]) {
        if (typeof ref === 'string' && ref) refs.set(ref, ref)
      }
    }
  } else if (typeof content.tree === 'string') {
    for (const [, ref] of content.tree.matchAll(/^\s*\[([^\]\s]+)\]/gm)) refs.set(ref, ref)
  }
  return refs
}

function admitObservation(handle, target) {
  handle.metadata = target.metadata
  handle.attached = true
  handle.pending = false
  handle.observed = true
}

function invalidateObservation(handle) {
  handle.observed = false
  handle.refs = null
  handle.snapshotId = undefined
}

function requiredTools(caps) {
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
  if ((!offered.has('phone_screenshot') && !offered.has('phone_observe')) || REQUIRED_TOOLS.some(tool => !offered.has(tool))) {
    throw fail('ANDROID_USE_UNSUPPORTED', 'Android device does not offer all required Android Use tools')
  }
  return caps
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
      throw fail('UNKNOWN_APP', 'The application handle is not valid for this connection')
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
      throw fail('NEEDS_OBSERVATION', 'Read the current window before input. Do not replay an unconfirmed action.')
    }
    // The host attaches its most recent tree ID to pixel operations, too.
    // Only element operations need it; relative coordinates are already converted by DSH.
    const expected = handle.metadata
    const command = mapInput(method, byRef ? params : { ...params, snapshotId: undefined }, {
      ...expected, windowId: handle.windowId,
      refs: handle.refs, snapshotId: handle.snapshotId,
    })
    // A refusal may arrive after Android has already started the input. Only
    // an explicit receipt can say it wasn't dispatched. Never infer that from an error code.
    handle.pending = 'input'
    const result = await callTool(binding, command.name, command.arguments, expected, signal)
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
          handle.authorization.id === id) return handle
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
      attached: false,
      observed: false,
      pending: false,
    }
    connection.handles.set(appHandle, handle)
    return handle
  }

  // Used only after host consent. A bounds lookup attaches the logical
  // window, without exposing a tree or acknowledging any previous action.
  async function locateWindow(handle, binding, signal) {
    const result = await callTool(binding, 'phone_list_elements', {}, handle.metadata, signal)
    const content = requireContent(result)
    if (content.currentApp !== undefined && content.currentApp !== handle.package) {
      throw fail('TARGET_MISMATCH', 'Android reported another application')
    }
    handle.metadata = metadataTarget(result, handle).metadata
    handle.attached = true
  }

  async function readObservation(handle, binding, signal) {
    const expected = handle.metadata
    invalidateObservation(handle)
    const result = await callTool(binding, 'phone_list_elements', {}, expected, signal)
    const content = requireContent(result)
    const target = metadataTarget(result, handle)
    const state = decodeObservation(result, target)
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
      const tools = new Set(caps.tools)
      return {
        permissions: {
          accessibility: tools.has('phone_list_elements') && tools.has('phone_tap'),
          screenRecording: tools.has('phone_screenshot') || tools.has('phone_observe'),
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
      const row = await resolveSelector(connection, binding, params.selector, signal)
      const handle = ensureHandle(connection, row)
      return {
        appHandle: handle.appHandle,
        name: handle.name,
        bundleId: handle.package,
        // Upstream getApp auto-launches an application reported as not running.
        // A window already bound to this handle proves it is running; report that
        // so the consent path does not launch it a second time.
        running: handle.attached === true,
        authorization: { ...handle.authorization },
      }
    },

    async launchApp(connection, binding, params, signal) {
      const handle = handleFor(connection, params.appHandle)
      // Upstream may select this app again after losing the launch response.
      // In that case only verify the original target. Never repeat the launch.
      let dispatched = false
      if (handle.pending === 'launch' && !handle.attached) {
        try {
          await locateWindow(handle, binding, signal)
          handle.pending = false
        } catch (error) {
          // An authorized observation proving that no target window exists
          // clears the host's launch-only uncertainty. The caller's launch
          // request can then proceed once, based on that observation; never
          // treat an input fence or a visible window this way.
          if (error?.code !== 'phone_app_not_ready' && error?.code !== 'phone_metadata_unavailable') throw error
          handle.pending = false
        }
      } else if (handle.pending) {
        throw fail('NEEDS_OBSERVATION', 'Verify the previous action before launching the application again')
      }
      if (!handle.attached) {
        clearObservations(connection)
        for (const other of connection.handles.values()) other.attached = false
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
        if (!dispatched && !handle.metadata) await locateWindow(handle, binding, signal)
        handle.attached = true
        handle.pending = false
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
      if (!handle.attached || !handle.metadata) await locateWindow(handle, binding, signal)
      return [{
        windowId: handle.windowId, appName: handle.name, title: '',
        bounds: { ...handle.metadata.bounds }, isOnScreen: true, onCurrentSpace: null,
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
      return readObservation(handle, binding, signal)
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
      const capture = connection.capabilities.tools.includes('phone_screenshot') ? 'phone_screenshot' : 'phone_observe'
      const captureBinding = capture === 'phone_observe' ? { ...binding, captureOnly: true } : binding
      const result = await callTool(captureBinding, capture, {}, expected, signal)
      requireContent(result)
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
    const claim = await session.claim(binding, signal)
    const token = claim?.token
    if (typeof token !== 'string' || !token) {
      throw fail('INVALID_BINDING', 'A claimed Android turn is required')
    }
    if (connection.token !== token) {
      connection.token = token
      connection.capabilities = undefined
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
      connection.capabilities = requiredTools(caps)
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
      const affected = connection.handles.get(params.appHandle)
      if (request.method === 'screenshot' && affected) invalidateObservation(affected)
      if (['phone_target_changed', 'TARGET_MISMATCH'].includes(error?.code)) {
        // A new display or target needs fresh selection and authorization, never an old binding.
        if (affected && !affected.pending) connection.handles.delete(params.appHandle)
        if (affected) invalidateObservation(affected)
      }
      if (error && error.code === 'manual_control_changed') {
        clearObservations(connection)
        throw fail('manual_control_changed',
          'Control returned and the screen changed; start from a fresh observation. ' +
          'If an authorized app handle is still available, call app.getWindows() once; otherwise rediscover the app. ' +
          'This does not mean the user still holds control. Do not repeat a dispatched action, request takeover again, or inspect the host.')
      }
      if (affected && ['TARGET_MISMATCH', 'phone_target_changed', 'phone_screen_changed', 'phone_permission_changed',
        'phone_permission_denied', 'ref_expired', 'phone_ref_expired', 'phone_metadata_unavailable', 'phone_app_not_ready', 'STALE_GENERATION'].includes(error?.code)) {
        invalidateObservation(affected)
      }
      if (error && error.deviceFailure && error.code &&
          Object.hasOwn(DEVICE_FAILURE_MESSAGES, error.code)) {
        const mapped = fail(error.code, DEVICE_FAILURE_MESSAGES[error.code], error)
        mapped.deviceFailure = true
        throw mapped
      }
      throw error
    }
  }
}
