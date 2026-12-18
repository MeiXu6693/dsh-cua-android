/** Dispatcher translating CUA native operations to authorized Deck phone calls. */
import { createHash, randomUUID } from 'node:crypto'
import { mapInput } from './input.js'
import { decodeObservation, decodeScreenshot, decodeWindows } from './observation.js'
import { createTargetState } from './target-state.js'
import { classifyInput } from './target-policy.js'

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
    throw fail(code, `Deck phone operation failed (${code})`)
  }
  if (typeof content.error === 'string' && content.error.length > 0) {
    const code = safeCode(content.error, 'PHONE_ACTION_FAILED')
    throw fail(code, `Deck phone operation failed (${code})`)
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
  if (handle.displayId !== undefined && metadata.displayId !== handle.displayId) {
    throw fail('TARGET_MISMATCH', 'Device metadata changed the secondary display')
  }
  if (!Number.isInteger(metadata.generation) || metadata.generation < 0) {
    throw fail('INVALID_METADATA', 'Device metadata generation is invalid')
  }
  if (handle.generation !== undefined && metadata.generation < handle.generation) {
    throw fail('STALE_GENERATION', 'Device observation belongs to an older generation')
  }
  if (typeof metadata.windowId !== 'string' || metadata.windowId.length === 0) {
    throw fail('INVALID_METADATA', 'Device metadata windowId is invalid')
  }
  if (expectedWindowId !== undefined && metadata.windowId !== expectedWindowId) {
    throw fail('WINDOW_MISMATCH', 'Device observation belongs to another window')
  }
  if (handle.windowId !== undefined && handle.windowId !== metadata.windowId) {
    const changedGeneration = allowWindowChange &&
      handle.generation !== undefined && metadata.generation > handle.generation
    if (!changedGeneration) {
      throw fail('WINDOW_MISMATCH', 'Device window changed without a fresh generation')
    }
  }
  if (handle.generation !== undefined && metadata.generation === handle.generation &&
      handle.windowId !== undefined && handle.windowId === metadata.windowId &&
      handle.displayWidth !== undefined && handle.bounds !== undefined) {
    if (metadata.displayWidth !== handle.displayWidth ||
        metadata.displayHeight !== handle.displayHeight ||
        !sameBounds(metadata.bounds, handle.bounds)) {
      throw fail('GEOMETRY_MISMATCH', 'Device geometry changed without a new generation')
    }
  }
  for (const key of ['displayInstance', 'displayInstanceId']) {
    if (handle[key] !== undefined && handle[key] !== metadata[key]) {
      throw fail('TARGET_MISMATCH', 'Device metadata changed the secondary display instance')
    }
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
  const changed = handle.generation !== undefined &&
    (handle.generation !== target.generation || handle.windowId !== target.windowId ||
      handle.displayId !== target.displayId)
  if (changed) {
    handle.observation = null
    handle.geometry = null
  }
  handle.displayId = target.displayId
  handle.generation = target.generation
  handle.windowId = target.windowId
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

function geometryFrame(handle) {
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
    windowId: handle.windowId,
    displayWidth: handle.displayWidth,
    displayHeight: handle.displayHeight,
    bounds: { ...handle.bounds },
  }
}

function destroyObservation(handle) {
  handle.observation = null
  handle.geometry = null
}

function requiredTools(caps, binding) {
  if (!isObject(caps)) {
    throw fail('INVALID_RESPONSE', 'Android capabilities response is not an object')
  }
  if (typeof caps.schemaVersion !== 'number' || !Number.isFinite(caps.schemaVersion)) {
    throw fail('INVALID_RESPONSE', 'Android capabilities schemaVersion is missing')
  }
  if (caps.androidUseVersion !== 1) {
    throw fail('ANDROID_USE_UNSUPPORTED', 'Android device does not provide Android Use v1 metadata')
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
      connection = { token: null, handles: new Map(), targetState: createTargetState() }
      connections.set(binding, connection)
    }
    return connection
  }

  function clearObservations(connection) {
    for (const handle of connection.handles.values()) destroyObservation(handle)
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

  async function callTool(binding, tool, args, expected, signal, targetValidation) {
    let bound = expected === undefined ? binding : { ...binding, androidUse: expected }
    if (targetValidation !== undefined) bound = { ...bound, targetValidation }
    const promise = transport.call(tool, args, bound, signal)
    if (typeof session.track === 'function') session.track(binding, promise)
    return promise
  }

  async function rpcCall(binding, method, params, signal) {
    const promise = transport.rpc(method, params, binding, signal)
    if (typeof session.track === 'function') session.track(binding, promise)
    return promise
  }

  function supportsTargetValidation(connection) {
    return connection.capabilities?.targetValidationVersion === 1
  }

  function hasMetadata(handle) {
    try {
      expectedMetadata(handle)
      return true
    } catch {
      return false
    }
  }

  function targetScope(connection, binding, handle) {
    const session = binding?.sessionId !== undefined
      ? binding.sessionId
      : isObject(binding?.agent) && isObject(binding.agent.session) ? binding.agent.session.id : undefined
    return {
      session,
      turn: connection.token,
      appHandle: handle.appHandle,
      authorization: handle.authorization?.id,
      package: handle.package,
      user: handle.user,
      displayId: handle.displayId,
      displayInstance: handle.displayInstance ?? handle.displayInstanceId,
      windowId: handle.windowId,
      generation: handle.generation,
    }
  }

  function failureStable(connection, binding, handle) {
    const session = binding?.sessionId !== undefined
      ? binding.sessionId
      : isObject(binding?.agent) && isObject(binding.agent.session) ? binding.agent.session.id : undefined
    const stable = {
      session, turn: connection.token, authorization: handle.authorization?.id,
      package: handle.package, user: handle.user,
    }
    if (handle.displayId !== undefined) stable.displayId = handle.displayId
    const instance = handle.displayInstance ?? handle.displayInstanceId
    if (instance !== undefined) stable.displayInstance = instance
    return stable
  }

  function failureParts(connection, binding, handle) {
    const stable = failureStable(connection, binding, handle)
    const hasWindow = handle.windowId !== undefined && handle.generation !== undefined
    const windowKey = hasWindow ? JSON.stringify([handle.windowId, handle.generation]) : null
    return { stable, hasWindow, windowKey, key: JSON.stringify([stable, windowKey]) }
  }

  function sameStable(failure, current) {
    const keys = new Set([
      ...Object.keys(failure.stable || {}),
      ...(failure.hasWindow ? Object.keys(current.stable) : []),
    ])
    for (const key of keys) {
      if (failure.stable?.[key] !== current.stable[key]) return false
    }
    return true
  }

  // A failure recorded before the first trusted window binding has no window
  // baseline (and may not yet know the display/instance). The first confirmed
  // window completes that identity; it is not a window change and must not
  // clear the stop record. Only a later known-window or stable-scope change,
  // a new turn/session or a changed authorization resets it.
  function syncFailureIdentity(connection, binding, handle) {
    const failure = connection.readFailure
    if (!failure) return null
    const parts = failureParts(connection, binding, handle)
    if (!sameStable(failure, parts)) {
      connection.readFailure = null
      return null
    }
    if (!failure.hasWindow) {
      failure.stable = parts.stable
      failure.windowKey = parts.windowKey
      failure.hasWindow = parts.hasWindow
      failure.key = parts.key
      return failure
    }
    if (failure.windowKey !== parts.windowKey) {
      connection.readFailure = null
      return null
    }
    failure.stable = parts.stable
    failure.key = parts.key
    return failure
  }

  function stoppedReadFailure(connection, binding, handle) {
    const failure = syncFailureIdentity(connection, binding, handle)
    if (!failure || !failure.stoppedCode) return null
    return failure
  }

  function noteReadFailure(connection, binding, handle, code) {
    const current = syncFailureIdentity(connection, binding, handle)
    const parts = failureParts(connection, binding, handle)
    if (current && current.code === code) {
      current.count += 1
      current.stable = parts.stable
      current.hasWindow = current.hasWindow || parts.hasWindow
      current.windowKey = current.windowKey ?? parts.windowKey
      current.key = parts.key
    } else {
      connection.readFailure = {
        stable: parts.stable, key: parts.key, windowKey: parts.windowKey,
        hasWindow: parts.hasWindow, code, count: 1, stoppedCode: null,
      }
    }
    const failure = connection.readFailure
    if (failure.count >= 2) failure.stoppedCode = code
    connection.targetState.recordFailure(targetScope(connection, binding, handle), code)
    return failure
  }

  function confirmReadWindow(connection, binding, handle) {
    syncFailureIdentity(connection, binding, handle)
  }

  const STOP_READ_MESSAGE = 'Repeated observation failed without progress for the same target and reason. ' +
    'Stop expensive reads; re-read only after the user refreshes, the authorized window changes, or authorization is renewed.'

  function targetInput(connection, binding, handle, method, params) {
    if (!supportsTargetValidation(connection)) return null
    const action = classifyInput(method, params)
    if (action === null) return null
    const scope = targetScope(connection, binding, handle)
    const frame = connection.targetState.beforeInput(scope, action)
    return { action, scope, frame, extension: { version: 1, mode: 'input' } }
  }

  function mapTargetInput(connection, live, method, params, frame) {
    try {
      return mapInput(method, params, frame)
    } catch (error) {
      if (live) connection.targetState.afterInput(live.scope, live.action, 'NO_PROGRESS')
      throw error
    }
  }

  async function sendInput(connection, binding, command, expected, signal, live) {
    // An interrupted network request may already have changed the screen.
    // Consume every observation before dispatch, including those for other apps.
    clearObservations(connection)
    try {
      const result = await callTool(
        binding, command.name, command.arguments, expected, signal,
        live ? live.extension : undefined,
      )
      const content = requireContent(result)
      if (live) {
        connection.targetState.afterInput(
          live.scope, live.action, content.dispatched === true ? content.targetEffect : 'UNKNOWN',
        )
      }
      return { dispatched: content.dispatched !== false }
    } catch (error) {
      if (live) {
        if (['manual_control_changed', 'phone_permission_changed', 'phone_permission_denied', 'CANCELLED', 'APP_ACCESS_REVOKED'].includes(error.code)) {
          connection.targetState.invalidate()
        } else {
          const effect = ['WINDOW_MISMATCH', 'phone_screen_changed', 'SCOPE_CHANGED', 'TARGET_MISMATCH', 'STALE_GENERATION'].includes(error.code)
            ? 'SCOPE_CHANGED'
            : ['STALE_SNAPSHOT', 'STALE_REFERENCE', 'ref_expired', 'phone_ref_expired', 'INVALID_INPUT', 'NOT_EDITABLE'].includes(error.code)
              ? 'NO_PROGRESS' : 'UNKNOWN'
          connection.targetState.afterInput(live.scope, live.action, effect)
        }
      }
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
      connection,
      appHandle,
      package: row.package,
      user: row.user,
      copy: row.copy,
      name: row.label,
      authorization,
      cuaApplicationId: row.identity?.id,
      displayId: undefined,
      generation: undefined,
      windowId: undefined,
      displayWidth: undefined,
      displayHeight: undefined,
      bounds: undefined,
      observation: null,
      geometry: null,
    }
    connection.handles.set(appHandle, handle)
    return handle
  }

  async function readObservation(handle, binding, signal, options) {
    const connection = handle.connection
    const expected = options.expectedWindowId
    const args = {}
    let expectedMeta
    try {
      expectedMeta = expectedMetadata(handle)
    } catch {
      expectedMeta = undefined
    }
    const targetMode = options.targetMode === 'state' &&
        supportsTargetValidation(connection) ? 'state' : undefined
    const result = await callTool(
      binding, 'phone_list_elements', args, expectedMeta, signal,
      targetMode ? { version: 1, mode: 'state' } : undefined,
    )
    requireContent(result)
    const target = metadataTarget(result, handle, expected, options.allowWindowChange === true)
    const state = decodeObservation(result, target, targetMode ? { allowChanged: true } : undefined)
    commitMetadata(handle, target)
    const { refs, editable } = extractRefs(result.content)
    handle.observation = {
      snapshotId: state.snapshotId,
      refs,
      editable,
    }
    const geometry = {
      windowId: target.windowId,
      generation: target.generation,
      displayId: target.displayId,
      bounds: { ...handle.bounds },
      displayWidth: handle.displayWidth,
      displayHeight: handle.displayHeight,
    }
    handle.geometry = geometry
    if (targetMode && options.observeTarget !== false) {
      connection.targetState.observe(targetScope(connection, binding, handle), {
        snapshotId: state.snapshotId,
        windowId: target.windowId,
        generation: target.generation,
        displayId: target.displayId,
        bounds: { ...handle.bounds },
        displayWidth: handle.displayWidth,
        displayHeight: handle.displayHeight,
        geometry: { ...geometry, bounds: { ...geometry.bounds } },
        refs,
        editable,
      })
      connection.readFailure = null
    }
    return { state, target }
  }

  async function readWindows(handle, binding, signal) {
    const connection = handle.connection
    let expected
    try {
      expected = expectedMetadata(handle)
    } catch {
      expected = undefined
    }
    const result = await callTool(
      binding, 'phone_list_elements', {}, expected, signal,
      { version: 1, mode: 'windows' },
    )
    requireContent(result)
    const target = metadataTarget(result, handle, undefined, true)
    const windows = decodeWindows(result, target)
    const previousWindow = handle.windowId
    const previousGeneration = handle.generation
    commitMetadata(handle, target)
    // A lightweight window query never creates an element snapshot, geometry
    // or input basis. It only confirms whether the authorized target changed.
    if (previousWindow !== target.windowId || previousGeneration !== target.generation) {
      connection.targetState.invalidate()
    }
    confirmReadWindow(connection, binding, handle)
    return windows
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
        androidUseVersion: 1,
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
        running: false,
        authorization: { ...handle.authorization },
      }
    },

    async launchApp(connection, binding, params, signal) {
      const handle = handleFor(connection, params.appHandle)
      let expected
      try {
        expected = expectedMetadata(handle)
      } catch {
        expected = undefined
      }
      clearObservations(connection)
      connection.targetState.invalidate()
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
      if (supportsTargetValidation(connection)) {
        return readWindows(handle, binding, signal)
      }
      const { state } = await readObservation(handle, binding, signal, {
        expectedWindowId: undefined,
        allowWindowChange: true,
        observeTarget: false,
      })
      return state.windows.filter(entry => entry.windowId === handle.windowId)
    },

    async getState(connection, binding, params, signal) {
      const handle = handleFor(connection, params.appHandle)
      checkAppHandle(handle, params)
      let expectedWindowId = params.windowId
      if (expectedWindowId !== undefined) {
        if (typeof expectedWindowId !== 'string' || expectedWindowId.length === 0) {
          throw fail('INVALID_ARGUMENT', 'windowId must be a non-empty string')
        }
        if (handle.windowId !== undefined && expectedWindowId !== handle.windowId) {
          throw fail('WINDOW_MISMATCH', 'The requested window is not the verified target window')
        }
      } else {
        expectedWindowId = handle.windowId
      }
      if (supportsTargetValidation(connection)) {
        const failure = stoppedReadFailure(connection, binding, handle)
        if (failure) {
          const error = fail(failure.stoppedCode, STOP_READ_MESSAGE)
          error.stopLimit = true
          error.stopPreflight = true
          throw error
        }
      }
      const { state } = await readObservation(handle, binding, signal, {
        expectedWindowId,
        allowWindowChange: false,
        targetMode: 'state',
        observeTarget: true,
      })
      return state
    },

    async screenshot(connection, binding, params, signal) {
      const handle = handleFor(connection, params.appHandle)
      checkAppHandle(handle, params)
      if (typeof params.windowId !== 'string' || params.windowId.length === 0) {
        throw fail('INVALID_ARGUMENT', 'screenshot requires a verified windowId')
      }
      if (handle.windowId !== undefined && params.windowId !== handle.windowId) {
        throw fail('WINDOW_MISMATCH', 'The screenshot window is not the verified target window')
      }
      const expected = expectedMetadata(handle)
      const capture = connection.capabilities.tools.includes('phone_screenshot') ? 'phone_screenshot' : 'phone_observe'
      const result = await callTool(binding, capture, {}, expected, signal)
      const content = requireContent(result)
      const target = metadataTarget(result, handle, params.windowId, false)
      const shot = decodeScreenshot(result, target)
      const previousWindow = handle.windowId
      const previousGeneration = handle.generation
      commitMetadata(handle, target)
      // Old Web devices can ignore captureOnly and advance their node registry.
      // Never associate a stored reference with the ID of a newer observation.
      const preservesTree = capture === 'phone_screenshot' ||
        (content.snapshotPreserved === true && content.snapshotId === undefined &&
          content.elements === undefined && content.tree === undefined && content.currentApp === target.package)
      if (!preservesTree || previousWindow !== target.windowId || previousGeneration !== target.generation) {
        handle.observation = null
        connection.targetState.invalidate()
      }
      handle.geometry = {
        windowId: target.windowId,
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
      const live = targetInput(connection, binding, handle, 'click', params)
      let frame
      if (live) {
        frame = live.frame
        if (params.windowId !== undefined && params.windowId !== frame.windowId) {
          throw fail('WINDOW_MISMATCH', 'Click targets another window than the current geometry')
        }
        if (params.elementId !== undefined) {
          if (typeof params.snapshotId !== 'string' || params.snapshotId !== frame.snapshotId) {
            throw fail('STALE_SNAPSHOT', 'The element reference belongs to an older observation')
          }
        } else if (params.snapshotId !== undefined && params.snapshotId !== frame.snapshotId) {
          throw fail('STALE_SNAPSHOT', 'The click belongs to an older observation')
        }
      } else {
        frame = geometryFrame(handle)
        if (params.windowId !== undefined && params.windowId !== frame.windowId) {
          throw fail('WINDOW_MISMATCH', 'Click targets another window than the current geometry')
        }
        if (params.elementId !== undefined) {
          if (!handle.observation) {
            throw fail('STALE_SNAPSHOT', 'Read the accessibility tree before clicking an element')
          }
          if (params.snapshotId !== handle.observation.snapshotId) {
            throw fail('STALE_SNAPSHOT', 'The element reference belongs to an older observation')
          }
        } else if (params.snapshotId !== undefined &&
            (!handle.observation || params.snapshotId !== handle.observation.snapshotId)) {
          throw fail('STALE_SNAPSHOT', 'The click belongs to an older observation')
        }
      }
      const command = mapTargetInput(connection, live, 'click', params, frame)
      const expected = expectedMetadata(handle)
      return sendInput(connection, binding, command, expected, signal, live)
    },

    async scroll(connection, binding, params, signal) {
      const handle = handleFor(connection, params.appHandle)
      checkAppHandle(handle, params)
      const live = targetInput(connection, binding, handle, 'scroll', params)
      let frame
      if (live) {
        frame = live.frame
        if (params.windowId !== undefined && params.windowId !== frame.windowId) {
          throw fail('WINDOW_MISMATCH', 'Scroll targets another window than the current geometry')
        }
        if (params.snapshotId !== undefined && params.snapshotId !== frame.snapshotId) {
          throw fail('STALE_SNAPSHOT', 'The scroll belongs to an older observation')
        }
      } else {
        frame = geometryFrame(handle)
        if (params.windowId !== undefined && params.windowId !== frame.windowId) {
          throw fail('WINDOW_MISMATCH', 'Scroll targets another window than the current geometry')
        }
        if (params.snapshotId !== undefined &&
            (!handle.observation || params.snapshotId !== handle.observation.snapshotId)) {
          throw fail('STALE_SNAPSHOT', 'The scroll belongs to an older observation')
        }
      }
      const command = mapTargetInput(connection, live, 'scroll', params, frame)
      const expected = expectedMetadata(handle)
      return sendInput(connection, binding, command, expected, signal, live)
    },

    async setValue(connection, binding, params, signal) {
      const handle = handleFor(connection, params.appHandle)
      checkAppHandle(handle, params)
      const live = targetInput(connection, binding, handle, 'setValue', params)
      let frame
      if (live) {
        frame = live.frame
        if (typeof params.elementId !== 'string' || params.elementId.length === 0) {
          throw fail('INVALID_ARGUMENT', 'setValue requires a verified elementId')
        }
        if (typeof params.snapshotId !== 'string' || params.snapshotId !== frame.snapshotId) {
          throw fail('STALE_SNAPSHOT', 'The field belongs to an older observation')
        }
        if (frame.editable.get(params.elementId) !== true) {
          throw fail('NOT_EDITABLE', 'The target element is not a verified editable field in the latest observation')
        }
      } else {
        if (!handle.observation) {
          throw fail('STALE_SNAPSHOT', 'Read the accessibility tree before setting a field value')
        }
        if (params.snapshotId !== handle.observation.snapshotId) {
          throw fail('STALE_SNAPSHOT', 'The field belongs to an older observation')
        }
        if (typeof params.elementId !== 'string' || params.elementId.length === 0) {
          throw fail('INVALID_ARGUMENT', 'setValue requires a verified elementId')
        }
        if (handle.observation.editable.get(params.elementId) !== true) {
          throw fail('NOT_EDITABLE', 'The target element is not a verified editable field in the latest observation')
        }
        frame = geometryFrame(handle)
      }
      if (typeof params.value !== 'string') {
        throw fail('INVALID_ARGUMENT', 'setValue accepts only a whole string replacement')
      }
      if (params.windowId !== undefined && params.windowId !== frame.windowId) {
        throw fail('WINDOW_MISMATCH', 'setValue targets another window than the current geometry')
      }
      const command = mapTargetInput(connection, live, 'setValue', params, frame)
      const expected = expectedMetadata(handle)
      return sendInput(connection, binding, command, expected, signal, live)
    },

    async pressKey(connection, binding, params, signal) {
      const handle = handleFor(connection, params.appHandle)
      checkAppHandle(handle, params)
      const live = targetInput(connection, binding, handle, 'pressKey', params)
      let frame
      if (live) {
        frame = live.frame
        if (params.windowId !== undefined && params.windowId !== frame.windowId) {
          throw fail('WINDOW_MISMATCH', 'pressKey targets another verified window')
        }
      } else {
        if (params.windowId !== undefined && handle.windowId !== undefined &&
            params.windowId !== handle.windowId) {
          throw fail('WINDOW_MISMATCH', 'pressKey targets another verified window')
        }
      }
      const expected = expectedMetadata(handle)
      if (!frame) frame = geometryFrame(handle)
      const command = mapTargetInput(connection, live, 'pressKey', params, frame)
      return sendInput(connection, binding, command, expected, signal, live)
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
      connection.targetState.invalidate()
      connection.readFailure = null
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
      // installCua authorizes the selected handle before launch/observation/input.
      // Never take consent metadata from model parameters or attach it to discovery.
      const selected = connection.handles.get(params.appHandle)
      const scoped = selected?.cuaApplicationId && !['getApp', 'findApps', 'listApps'].includes(request.method)
        ? { ...binding, cuaApplicationId: selected.cuaApplicationId } : binding
      return await handlers[request.method](connection, scoped, params, activeSignal)
    } catch (error) {
      if (['getState', 'listWindows', 'screenshot'].includes(request.method)) {
        if (['getState', 'listWindows'].includes(request.method) && typeof params.appHandle === 'string') {
          const handle = connection.handles.get(params.appHandle)
          if (handle && supportsTargetValidation(connection) && error.stopPreflight !== true) {
            const failure = noteReadFailure(connection, binding, handle, error.code)
            if (failure.stoppedCode) error.stopLimit = true
          }
        }
        clearObservations(connection)
        connection.targetState.invalidate()
      } else if (['click', 'scroll', 'setValue', 'pressKey'].includes(request.method) &&
          ['WINDOW_MISMATCH', 'phone_screen_changed', 'phone_target_changed', 'TARGET_MISMATCH',
            'STALE_GENERATION', 'STALE_SNAPSHOT', 'STALE_REFERENCE', 'ref_expired', 'phone_ref_expired',
            'NOT_EDITABLE', 'INVALID_INPUT', 'INVALID_ARGUMENT', 'UNSUPPORTED_INPUT', 'NEEDS_OBSERVATION',
            'INVALID_FRAME'].includes(error.code)) {
        connection.targetState.invalidate()
      }
      if (error.code === 'manual_control_changed') {
        clearObservations(connection)
        connection.targetState.invalidate()
        throw fail('manual_control_changed',
          'Control returned and the screen changed; start from a fresh observation. ' +
          'If an authorized app handle is still available, call app.getWindows() once; otherwise rediscover the app. ' +
          'This does not mean the user still holds control. Do not repeat a dispatched action, request takeover again, or inspect the host.')
      }
      if (error.stopLimit === true) {
        throw fail(error.code, STOP_READ_MESSAGE)
      }
      if (['WINDOW_MISMATCH', 'phone_screen_changed', 'SCREEN_CHANGED'].includes(error.code)) {
        throw fail(error.code, 'Discard the old window. Recheck app.getWindows() once and read the unique authorized window. Never repeat a dispatched action.')
      }
      if (['STALE_SNAPSHOT', 'STALE_REFERENCE', 'ref_expired', 'phone_ref_expired'].includes(error.code)) {
        throw fail(error.code, 'Target could not be verified. Inspect await win.getAccessibilityTree() now, keeping the exact @ prefix. Do not replay input.')
      }
      throw error
    }
  }
}
