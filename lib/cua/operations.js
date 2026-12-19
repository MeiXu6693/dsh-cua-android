/** Dispatcher translating CUA native operations to authorized Deck phone calls. */
import { createHash, randomUUID } from 'node:crypto'
import { mapInput } from './input.js'
import { decodeObservation, decodeScreenshot } from './observation.js'

const METHODS = new Set([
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
 * Device-side refusals that are guaranteed to happen before the gesture is
 * dispatched. They never leave an "unconfirmed action" behind.
 */
const PRE_DISPATCH_ERRORS = new Set([
  'phone_app_not_ready', 'phone_metadata_unavailable', 'phone_screen_changed',
  'phone_target_changed', 'phone_permission_changed', 'phone_permission_denied',
  'phone_setup_required', 'phone_screen_missing', 'no_app_open',
  'phone_execution_unconfirmed', 'WINDOW_MISMATCH', 'TARGET_MISMATCH',
  'STALE_GENERATION', 'STALE_SNAPSHOT', 'STALE_REFERENCE', 'ref_expired',
  'phone_ref_expired', 'SCOPE_CHANGED', 'NEEDS_OBSERVATION', 'NEEDS_SCREENSHOT',
  'NEEDS_WINDOW_LISTING', 'NOT_EDITABLE', 'INVALID_INPUT', 'INVALID_ARGUMENT',
  'UNSUPPORTED_INPUT', 'OUT_OF_BOUNDS', 'APP_ACCESS_DENIED', 'APP_ACCESS_REVOKED',
  'task_paused',
])
/**
 * Recovery advice attached only to device-side failures. Dynamic page content
 * never appears here: a changed animation or clock does not invalidate a window.
 */
const DEVICE_FAILURE_MESSAGES = Object.freeze({
  phone_app_not_ready:
    'The authorized app has no ready window on the secondary display yet. ' +
    'If the app is not open, call app.launch() once; otherwise call getState() once after a short wait. ' +
    'Do not call getWindows repeatedly or launch an already-open app. Do not send input until observed.',
  phone_metadata_unavailable:
    'The app has not produced a usable window yet. Wait briefly and call getState() once; ' +
    'only call app.launch() if the app is not open. Do not call getWindows in a loop or replay input.',
  phone_screen_changed:
    'The verified target is no longer the authorized application foreground. Read the state once; ' +
    'do not call getWindows in a loop or replay the previous input.',
  phone_ref_expired:
    'The element is no longer uniquely identifiable on the current screen. Read the state once and choose a fresh element; ' +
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
    'The element is no longer uniquely identifiable on the current screen. Read the state once and choose a fresh element; ' +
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

function authorizationId(pkg, user) {
  return createHash('sha256').update(`android\u0000${user}\u0000${pkg}`, 'utf8').digest('hex')
}

function sameBounds(a, b) {
  return a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function requireContent(result) {
  if (!isObject(result) || !isObject(result.content)) {
    throw fail('INVALID_TOOL_RESULT', 'Deck phone tool result has no content object')
  }
  const content = result.content
  if (content.ok === false) {
    const code = safeCode(content.error, 'PHONE_ACTION_FAILED')
    const error = fail(code, `Deck phone operation failed (${code})`)
    error.deviceFailure = true
    throw error
  }
  if (typeof content.error === 'string' && content.error.length > 0) {
    const code = safeCode(content.error, 'PHONE_ACTION_FAILED')
    const error = fail(code, `Deck phone operation failed (${code})`)
    error.deviceFailure = true
    throw error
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
    if (!Number.isInteger(user) || user < 0) {
      throw fail('INVALID_PAYLOAD', 'phone_list_apps returned an invalid Android user')
    }
    const label = typeof entry.label === 'string' && entry.label.length > 0
      ? entry.label : entry.package
    const identity = entry.cuaIdentity
    if (identity !== undefined && (!isObject(identity) || typeof identity.id !== 'string' ||
        !/^[a-f0-9]{64}$/.test(identity.id) || typeof identity.persistable !== 'boolean')) {
      throw fail('INVALID_PAYLOAD', 'Deck supplied an invalid application identity')
    }
    const id = appIdFor(entry.package, user)
    if (!rows.has(id)) {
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

function metadataTarget(payload, handle, expectedWindowId, allowWindowChange) {
  if (!isObject(payload) || !isObject(payload.androidUse)) {
    throw fail('INVALID_METADATA', 'Trusted androidUse window metadata is required')
  }
  const metadata = payload.androidUse
  if (metadata.package !== handle.package || metadata.user !== handle.user) {
    throw fail('TARGET_MISMATCH', 'Device metadata does not match the selected application')
  }
  if (!Number.isInteger(metadata.displayId) || metadata.displayId <= 0) {
    throw fail('INVALID_METADATA', 'Device metadata must target a positive secondary display')
  }
  if (!Number.isInteger(metadata.generation) || metadata.generation < 0) {
    throw fail('INVALID_METADATA', 'Device metadata generation is invalid')
  }
  if (typeof metadata.windowId !== 'string' || metadata.windowId.length === 0) {
    throw fail('INVALID_METADATA', 'Device metadata windowId is invalid')
  }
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

function commitMetadata(handle, target) {
  handle.displayId = target.displayId
  handle.generation = target.generation
  // The CUA window handle is logical and session-scoped. The native
  // Accessibility window id may change during navigation; the dispatcher resolves the
  // current app window on the device and returns it as diagnostic metadata.
  handle.deviceWindowId = target.windowId
  handle.displayWidth = target.metadata.displayWidth
  handle.displayHeight = target.metadata.displayHeight
  for (const key of ['displayInstance', 'displayInstanceId']) {
    if (target.metadata[key] !== undefined) handle[key] = target.metadata[key]
  }
  handle.bounds = {
    x: target.metadata.bounds.x,
    y: target.metadata.bounds.y,
    width: target.metadata.bounds.width,
    height: target.metadata.bounds.height,
  }
  handle.windowInfo = {
    windowId: handle.windowId,
    appName: handle.name,
    title: '',
    bounds: { ...handle.bounds },
    isOnScreen: true,
    onCurrentSpace: null,
  }
}

function extractRefs(content) {
  const refs = new Map()
  const editable = new Map()
  if (Array.isArray(content.elements)) {
    for (const element of content.elements) {
      if (!isObject(element) || typeof element.ref !== 'string' || element.ref.length === 0) continue
      const id = typeof element.elementId === 'string' && element.elementId.length > 0
        ? element.elementId : element.ref
      refs.set(id, element.ref)
      if (element.ref !== id) refs.set(element.ref, element.ref)
      editable.set(id, element.editable === true)
      if (element.ref !== id) editable.set(element.ref, element.editable === true)
    }
  } else if (typeof content.tree === 'string') {
    for (const match of content.tree.matchAll(/\[([^\]\s]+)\]/g)) {
      if (!refs.has(match[1])) {
        refs.set(match[1], match[1])
        editable.set(match[1], false)
      }
    }
  }
  return { refs, editable }
}

/**
 * Unlabeled clickable icons have no name/resourceId for the device to
 * relocate when WebView re-renders a node. Keep their last verified 0-999
 * center so an expired reference can fall back to a coordinate tap inside the
 * same authorized window. Labeled elements keep the stricter relocation path.
 */
function geometryFrame(handle) {
  if (handle.windowId === undefined) {
    throw fail('NEEDS_WINDOW_LISTING', 'Call app.getWindows() and app.getWindow(windowId) to select the current window')
  }
  const geometry = handle.geometry
  if (!geometry) {
    throw fail('NEEDS_OBSERVATION', 'Observe the current window before using coordinates or input')
  }
  if (handle.windowId !== undefined && geometry.windowId !== handle.windowId) {
    throw fail('WINDOW_MISMATCH', 'Window geometry belongs to another window')
  }
  if (handle.generation !== undefined && geometry.generation !== handle.generation) {
    throw fail('STALE_GENERATION', 'Window geometry belongs to an older generation')
  }
  if (handle.displayId !== undefined && geometry.displayId !== handle.displayId) {
    throw fail('TARGET_MISMATCH', 'Window geometry belongs to another display')
  }
  return {
    windowId: geometry.windowId,
    snapshotId: handle.observation ? handle.observation.snapshotId : undefined,
    generation: geometry.generation,
    displayId: geometry.displayId,
    refs: handle.observation ? handle.observation.refs : new Map(),
    bounds: { ...geometry.bounds },
    displayWidth: geometry.displayWidth,
    displayHeight: geometry.displayHeight,
  }
}

function treeFrame(handle) {
  if (!handle.observation) {
    throw fail('STALE_SNAPSHOT', 'Read the accessibility tree before using element references; a screenshot or window listing invalidates the previous tree')
  }
  if (handle.windowId === undefined) {
    throw fail('NEEDS_WINDOW_LISTING', 'Call app.getWindows() and app.getWindow(windowId) to select the current window')
  }
  const frame = geometryFrame(handle)
  return {
    ...frame,
    snapshotId: handle.observation.snapshotId,
    refs: handle.observation.refs,
  }
}

function coordinateFrame(handle, snapshotId) {
  // Coordinates are window-local pixels. The upstream host already requires a
  // returned window screenshot before absolute coordinate input; a tree read
  // afterwards in the same window keeps those pixel coordinates valid, as long
  // as the verified geometry (window, generation, display, bounds) is unchanged.
  const frame = geometryFrame(handle)
  return {
    ...frame,
    snapshotId,
    refs: new Map(),
  }
}

function knownTreeSnapshot(handle, snapshotId) {
  if (typeof snapshotId !== 'string' || snapshotId.length === 0) return false
  if (handle.observation && handle.observation.snapshotId === snapshotId) return true
  return handle.treeSnapshots !== undefined && handle.treeSnapshots.has(snapshotId)
}

function coordinateSnapshot(handle, params) {
  if (params.snapshotId === undefined) return undefined
  if (!knownTreeSnapshot(handle, params.snapshotId)) {
    throw fail('STALE_SNAPSHOT', 'The coordinate request is not bound to a known observation of this window; take a fresh screenshot')
  }
  // A fresh screenshot is the authority for pixel coordinates. The upstream bridge
  // may still attach the snapshot id of the last tree read, which is verified above
  // but does not resurrect an old tree for element references.
  return params.snapshotId
}

function expectedMetadata(handle) {
  if (handle.displayId === undefined || handle.generation === undefined ||
      handle.windowId === undefined || handle.displayWidth === undefined ||
      handle.displayHeight === undefined || handle.bounds === undefined) {
    throw fail('NEEDS_OBSERVATION', 'A trusted device window binding is required before this operation')
  }
  return {
    package: handle.package,
    user: handle.user,
    displayId: handle.displayId,
    ...(handle.displayInstance === undefined ? {} : { displayInstance: handle.displayInstance }),
    generation: handle.generation,
    windowId: handle.deviceWindowId ?? handle.windowId,
    displayWidth: handle.displayWidth,
    displayHeight: handle.displayHeight,
    bounds: { ...handle.bounds },
  }
}

function destroyObservation(handle) {
  handle.observation = null
  handle.geometry = null
  handle.screenshot = null
}

function resetWindow(handle) {
  destroyObservation(handle)
  handle.treeSnapshots = new Set()
  handle.windowId = undefined
  handle.generation = undefined
  handle.displayWidth = undefined
  handle.displayHeight = undefined
  handle.bounds = undefined
  handle.pending = null
}

function requiredTools(caps, binding) {
  if (!isObject(caps)) {
    throw fail('INVALID_RESPONSE', 'Android capabilities response is not an object')
  }
  if (typeof caps.schemaVersion !== 'number' || !Number.isFinite(caps.schemaVersion)) {
    throw fail('INVALID_RESPONSE', 'Android capabilities schemaVersion is missing')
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
    for (const handle of connection.handles.values()) destroyObservation(handle)
  }

  function clearTarget(connection, handle) {
    if (handle) {
      resetWindow(handle)
      return
    }
    for (const entry of connection.handles.values()) resetWindow(entry)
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

  function checkAppHandle(handle, params) {
    if (params.appHandle !== undefined && params.appHandle !== handle.appHandle) {
      throw fail('UNKNOWN_APP', 'The operation targets another application handle')
    }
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
    return promise
  }

  async function rpcCall(binding, method, params, signal) {
    const promise = transport.rpc(method, params, binding, signal)
    if (typeof session.track === 'function') session.track(binding, promise)
    return promise
  }

  async function sendInput(connection, handle, binding, command, expected, signal) {
    if (handle.needsObservation) {
      throw fail('NEEDS_OBSERVATION',
        'Observe the current screen before using input; control or the target changed since the last observation.')
    }
    if (handle.pending) {
      throw fail('NEEDS_OBSERVATION',
        'Observe the current screen before sending another input; the previous action may have changed it.')
    }
    handle.pending = { tool: command.name, state: 'unconfirmed' }
    try {
      const result = await callTool(binding, command.name, command.arguments, expected, signal)
      const dispatched = requireContent(result).dispatched !== false
      handle.pending = dispatched ? { tool: command.name, state: 'dispatched-awaiting-confirmation' } : null
      return { dispatched }
    } catch (error) {
      // The write may already be on the device. Keep it marked as unconfirmed so a
      // later observation can verify it instead of replaying the same input.
      handle.pending = error && PRE_DISPATCH_ERRORS.has(error.code)
        ? null
        : { tool: command.name, state: 'unconfirmed' }
      throw error
    }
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
    const id = row.identity?.id ?? authorizationId(row.package, row.user)
    for (const handle of connection.handles.values()) {
      if (handle.package === row.package && handle.user === row.user &&
          handle.authorization.id === id && handle.cuaApplicationId === row.identity?.id) return handle
    }
    const appHandle = `android-app-${randomUUID()}`
    const authorization = {
      id,
      name: row.label,
      ...(row.identity?.persistable === true ? {} : { persistable: false }),
    }
    const handle = {
      appHandle,
      package: row.package,
      user: row.user,
      copy: row.copy,
      name: row.label,
      authorization,
      cuaApplicationId: row.identity?.id,
      // CUA's window handle is logical and stable for this app session. The
      // device-side Accessibility window id can change between observations.
      windowId: `android-window-${randomUUID()}`,
      deviceWindowId: undefined,
      attached: false,
      displayId: undefined,
      generation: undefined,
      displayWidth: undefined,
      displayHeight: undefined,
      bounds: undefined,
      observation: null,
      geometry: null,
      screenshot: null,
      treeSnapshots: new Set(),
      pending: null,
      needsObservation: false,
    }
    connection.handles.set(appHandle, handle)
    return handle
  }

  async function readObservation(handle, binding, signal, options) {
    const args = {}
    let expectedMeta
    try {
      expectedMeta = expectedMetadata(handle)
    } catch {
      expectedMeta = undefined
    }
    const result = await callTool(binding, 'phone_list_elements', args, expectedMeta, signal)
    requireContent(result)
    const target = metadataTarget(result, handle, undefined, true)
    const state = decodeObservation(result, target)
    commitMetadata(handle, target)
    state.windowId = handle.windowId
    state.windows = state.windows.map(window => ({ ...window, windowId: handle.windowId }))
    handle.attached = true
    handle.needsObservation = false
    const { refs, editable } = extractRefs(result.content)
    handle.observation = {
      snapshotId: state.snapshotId,
      refs,
      editable,
      treeAvailable: state.tree.length > 0,
      windowInfo: state.windows[0],
    }
    handle.treeSnapshots.add(state.snapshotId)
    while (handle.treeSnapshots.size > 16) {
      handle.treeSnapshots.delete(handle.treeSnapshots.values().next().value)
    }
    handle.screenshot = null
    handle.pending = null
    handle.geometry = {
      windowId: handle.windowId,
      generation: target.generation,
      displayId: target.displayId,
      bounds: { ...handle.bounds },
      displayWidth: handle.displayWidth,
      displayHeight: handle.displayHeight,
    }
    return { state, target }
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
      // A verified/bound window for the authorized app means it is already open;
      // the upstream consent path must not launch it a second time.
      if (handle.attached && handle.pending === null) {
        return {
          appHandle: handle.appHandle,
          name: handle.name,
          bundleId: handle.package,
          running: true,
          dispatched: false,
        }
      }
      let expected
      try {
        expected = expectedMetadata(handle)
      } catch {
        expected = undefined
      }
      clearObservations(connection)
      const result = await callTool(binding, 'phone_launch_app', {
        package: handle.package,
        // In Deck an explicit user selects an app copy, even for user 0.
        ...(handle.copy ? { user: handle.user } : {}),
      }, expected, signal)
      const content = requireContent(result)
      if (content.currentApp !== undefined && content.currentApp !== handle.package) {
        throw fail('TARGET_MISMATCH', 'Android launched another application')
      }
      if (isObject(result.androidUse)) {
        const target = metadataTarget(result, handle, undefined, true)
        commitMetadata(handle, target)
      }
      handle.attached = true
      return {
        appHandle: handle.appHandle,
        name: handle.name,
        bundleId: handle.package,
        running: true,
        dispatched: true,
      }
    },

    async listWindows(connection, binding, params, signal) {
      const handle = handleFor(connection, params.appHandle)
      if (!handle.windowInfo && !handle.observation) {
        await readObservation(handle, binding, signal, { allowWindowChange: true })
      }
      const info = handle.windowInfo ?? handle.observation?.windowInfo
      if (info) return [{ ...info, windowId: handle.windowId }]
      throw fail('NEEDS_OBSERVATION', 'Observe the authorized application before listing its window')
    },

    async getState(connection, binding, params, signal) {
      const handle = handleFor(connection, params.appHandle)
      checkAppHandle(handle, params)
      if (params.windowId !== undefined) {
        if (typeof params.windowId !== 'string' || params.windowId.length === 0) {
          throw fail('INVALID_ARGUMENT', 'windowId must be a non-empty string')
        }
        if (params.windowId !== handle.windowId) {
          throw fail('WINDOW_MISMATCH', 'The requested window is not the verified target window')
        }
      }
      const { state } = await readObservation(handle, binding, signal, {
        allowWindowChange: true,
      })
      return state
    },

    async screenshot(connection, binding, params, signal) {
      const handle = handleFor(connection, params.appHandle)
      checkAppHandle(handle, params)
      if (typeof params.windowId !== 'string' || params.windowId.length === 0) {
        throw fail('INVALID_ARGUMENT', 'screenshot requires a verified windowId')
      }
      if (params.windowId !== handle.windowId) {
        throw fail('WINDOW_MISMATCH', 'The screenshot window is not the verified target window')
      }
      let expected
      try {
        expected = expectedMetadata(handle)
      } catch {
        expected = undefined
      }
      const capture = connection.capabilities.tools.includes('phone_screenshot') ? 'phone_screenshot' : 'phone_observe'
      const captureBinding = capture === 'phone_observe' ? { ...binding, captureOnly: true } : binding
      const result = await callTool(captureBinding, capture, {}, expected, signal)
      const content = requireContent(result)
      const target = metadataTarget(result, handle, undefined, true)
      const shot = decodeScreenshot(result, target)
      shot.windowId = handle.windowId
      commitMetadata(handle, target)
      handle.attached = true
      handle.screenshot = {
        windowId: handle.windowId,
        generation: target.generation,
        displayId: target.displayId,
        bounds: { ...handle.bounds },
        displayWidth: handle.displayWidth,
        displayHeight: handle.displayHeight,
      }
      handle.pending = null
      handle.needsObservation = false
      handle.geometry = {
        windowId: handle.windowId,
        generation: target.generation,
        displayId: target.displayId,
        bounds: { ...handle.bounds },
        displayWidth: handle.displayWidth,
        displayHeight: handle.displayHeight,
      }
      return shot
    },

    async click(connection, binding, params, signal) {
      const handle = handleFor(connection, params.appHandle)
      checkAppHandle(handle, params)
      if (params.elementId !== undefined) {
        if (typeof params.elementId !== 'string' || params.elementId.length === 0) {
          throw fail('INVALID_ARGUMENT', 'elementId must be a non-empty string')
        }
        const snapshotId = typeof params.snapshotId === 'string' && params.snapshotId.length > 0
          ? params.snapshotId
          : handle.observation?.snapshotId
        if (typeof snapshotId !== 'string' || snapshotId.length === 0) {
          throw fail('NEEDS_OBSERVATION', 'Observe the application before clicking an element')
        }
        const clicks = params.clickCount === undefined ? 1 : params.clickCount
        if (clicks !== 1 && clicks !== 2) {
          throw fail('UNSUPPORTED_INPUT', 'Only single or double taps are supported')
        }
        if (params.x !== undefined || params.y !== undefined) {
          throw fail('INVALID_INPUT', 'Give either elementId or x+y, not both')
        }
        const command = {
          name: 'phone_tap',
          arguments: { ref: params.elementId, snapshotId, clicks },
        }
        return await sendInput(connection, handle, binding, command, expectedMetadata(handle), signal)
      }
      const frame = geometryFrame(handle)
      if (params.windowId !== undefined && params.windowId !== handle.windowId) {
        throw fail('WINDOW_MISMATCH', 'Click targets another window than the current geometry')
      }
      const clean = { ...params }
      delete clean.snapshotId
      delete clean.windowId
      const command = mapInput('click', clean, frame)
      return await sendInput(connection, handle, binding, command, expectedMetadata(handle), signal)
    },

    async scroll(connection, binding, params, signal) {
      const handle = handleFor(connection, params.appHandle)
      checkAppHandle(handle, params)
      const frame = geometryFrame(handle)
      if (params.windowId !== undefined && params.windowId !== frame.windowId) {
        throw fail('WINDOW_MISMATCH', 'Scroll targets another window than the current geometry')
      }
      const clean = { ...params }
      delete clean.snapshotId
      delete clean.windowId
      const command = mapInput('scroll', clean, frame)
      const expected = expectedMetadata(handle)
      return sendInput(connection, handle, binding, command, expected, signal)
    },

    async setValue(connection, binding, params, signal) {
      const handle = handleFor(connection, params.appHandle)
      checkAppHandle(handle, params)
      if (typeof params.elementId !== 'string' || params.elementId.length === 0) {
        throw fail('INVALID_ARGUMENT', 'setValue requires a verified elementId')
      }
      if (typeof params.value !== 'string') {
        throw fail('INVALID_ARGUMENT', 'setValue accepts only a whole string replacement')
      }
      if (params.value.length > 10000) {
        throw fail('INVALID_INPUT', 'Text exceeds the supported length')
      }
      if (params.windowId !== undefined && params.windowId !== handle.windowId) {
        throw fail('WINDOW_MISMATCH', 'setValue targets another window than the current geometry')
      }
      const snapshotId = typeof params.snapshotId === 'string' && params.snapshotId.length > 0
        ? params.snapshotId
        : handle.observation?.snapshotId
      if (typeof snapshotId !== 'string' || snapshotId.length === 0) {
        throw fail('NEEDS_OBSERVATION', 'Observe the application before setting a field value')
      }
      const command = params.value.length === 0
        ? { name: 'phone_clear_text', arguments: { ref: params.elementId, snapshotId } }
        : {
            name: 'phone_type_text',
            arguments: { ref: params.elementId, snapshotId, text: params.value },
          }
      const expected = expectedMetadata(handle)
      return sendInput(connection, handle, binding, command, expected, signal)
    },

    async pressKey(connection, binding, params, signal) {
      const handle = handleFor(connection, params.appHandle)
      checkAppHandle(handle, params)
      if (params.windowId !== undefined && params.windowId !== handle.windowId) {
        throw fail('WINDOW_MISMATCH', 'pressKey targets another verified window')
      }
      if (params.key !== 'Back') {
        throw fail('UNSUPPORTED_INPUT', 'Only the Android Back key is supported')
      }
      const command = { name: 'phone_back', arguments: {} }
      return sendInput(connection, handle, binding, command, expectedMetadata(handle), signal)
    },
  }

  return async function dispatch(binding, request, signal) {
    if (!isObject(request) || typeof request.method !== 'string') {
      throw fail('INVALID_REQUEST', 'A native request with a method is required')
    }
    if (!METHODS.has(request.method)) {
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
    const token = claim && typeof claim.token === 'string' ? claim.token : null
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
    if (!connection.capabilities || request.method === 'getCapabilities') {
      connection.capabilities = undefined
      const caps = await rpcCall(binding, 'phone/capabilities', {}, activeSignal)
      activeSignal.throwIfAborted()
      connection.capabilities = requiredTools(caps, binding)
    }
    try {
      // The app-selection identity is plugin-internal. Deck uses it to verify
      // that an authorized app handle still belongs to the same installed app.
      const selected = connection.handles.get(params.appHandle)
      const scoped = selected?.cuaApplicationId &&
          !['getApp', 'findApps', 'listApps'].includes(request.method)
        ? { ...binding, cuaApplicationId: selected.cuaApplicationId }
        : binding
      return await handlers[request.method](connection, scoped, params, activeSignal)
    } catch (error) {
      if (error && error.code === 'manual_control_changed') {
        clearObservations(connection)
        for (const handle of connection.handles.values()) handle.needsObservation = true
        throw fail('manual_control_changed',
          'Control returned and the screen changed; start from a fresh observation. ' +
          'If an authorized app handle is still available, call app.getWindows() once; otherwise rediscover the app. ' +
          'This does not mean the user still holds control. Do not repeat a dispatched action, request takeover again, or inspect the host.')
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
