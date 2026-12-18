/** Per-connection execution basis for target validation; never an authority to send input. */
import { TARGET_ACTIONS, classifyInput, mayRequest } from './target-policy.js'

function fail(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function scopeCopy(scope) {
  if (!isObject(scope)) return scope ?? null
  const copy = {}
  for (const key of [
    'session', 'turn', 'appHandle', 'authorization', 'package', 'user',
    'displayId', 'displayInstance', 'windowId', 'generation',
  ]) {
    if (scope[key] !== undefined) copy[key] = scope[key]
  }
  return copy
}

function sameScope(left, right) {
  if (left === right) return left !== undefined && left !== null
  if (!isObject(left) || !isObject(right)) return false
  for (const key of [
    'session', 'turn', 'appHandle', 'authorization', 'package', 'user',
    'displayId', 'displayInstance', 'windowId', 'generation',
  ]) {
    if ((left[key] ?? null) !== (right[key] ?? null)) return false
  }
  return true
}

function scopeKey(scope) {
  if (!isObject(scope)) return String(scope ?? '')
  return [
    scope.session, scope.turn, scope.authorization,
    scope.package, scope.user, scope.displayId, scope.displayInstance,
    scope.windowId, scope.generation,
  ].map(value => value === undefined || value === null ? '' : String(value)).join('\u0000')
}

function copyFrame(frame) {
  if (!isObject(frame)) {
    throw fail('INVALID_STATE', 'A verified target frame is required')
  }
  const sourceGeometry = isObject(frame.geometry) ? frame.geometry : frame
  const bounds = isObject(frame.bounds) ? frame.bounds
    : isObject(sourceGeometry.bounds) ? sourceGeometry.bounds : null
  if (!bounds) throw fail('INVALID_STATE', 'A verified target frame needs bounds')
  const geometry = {
    windowId: sourceGeometry.windowId,
    generation: sourceGeometry.generation,
    displayId: sourceGeometry.displayId,
    displayWidth: sourceGeometry.displayWidth,
    displayHeight: sourceGeometry.displayHeight,
    bounds: { ...bounds },
  }
  const toMap = value => {
    if (value instanceof Map) return new Map(value)
    if (Array.isArray(value)) return new Map(value)
    if (isObject(value)) return new Map(Object.entries(value))
    return new Map()
  }
  return {
    snapshotId: typeof frame.snapshotId === 'string' ? frame.snapshotId : '',
    windowId: frame.windowId ?? sourceGeometry.windowId,
    generation: frame.generation ?? sourceGeometry.generation,
    displayId: frame.displayId ?? sourceGeometry.displayId,
    bounds: { ...bounds },
    displayWidth: frame.displayWidth ?? sourceGeometry.displayWidth,
    displayHeight: frame.displayHeight ?? sourceGeometry.displayHeight,
    geometry,
    refs: toMap(frame.refs),
    editable: toMap(frame.editable),
  }
}

function readOnlyFrame(frame) {
  const copy = copyFrame(frame)
  copy.geometry = Object.freeze(copy.geometry)
  copy.bounds = Object.freeze(copy.bounds)
  Object.freeze(copy.refs)
  Object.freeze(copy.editable)
  return Object.freeze(copy)
}

function isEffect(value) {
  return value === 'CONFIRMED' || value === 'NO_PROGRESS' || value === 'UNKNOWN' || value === 'SCOPE_CHANGED'
}

/**
 * Create one connection-local target state. It stores only read-only target
 * descriptions; the device remains the authority for every dispatch.
 */
export function createTargetState() {
  let scope = null
  let frame = null
  let basis = 'NONE'
  let failure = { key: '', count: 0 }
  let disposed = false
  let pending = false

  function observe(nextScope, basisData) {
    if (disposed) throw fail('CANCELLED', 'The target state is no longer active')
    scope = scopeCopy(nextScope)
    frame = copyFrame(basisData)
    basis = 'FRESH'
    failure = { key: '', count: 0 }
    pending = false
  }

  function beforeInput(nextScope, action) {
    if (!TARGET_ACTIONS.includes(action)) {
      throw fail('INVALID_INPUT', 'The target action is not supported')
    }
    if (!scope || !frame || !sameScope(scope, nextScope)) {
      if (scope) throw fail('STALE_SNAPSHOT', 'The target scope changed; observe the current window again')
      throw fail('NEEDS_OBSERVATION', 'Observe the current window before using input')
    }
    if (basis === 'UNCERTAIN') {
      throw fail('STALE_SNAPSHOT', 'The previous action outcome is unconfirmed; observe the current state before input')
    }
    if (pending) {
      throw fail('STALE_SNAPSHOT', 'Another input is already in flight; wait for its device result or observe again')
    }
    if (!mayRequest(basis, action)) {
      throw fail('STALE_SNAPSHOT', 'This action is not allowed from the current observation; inspect the current tree')
    }
    pending = true
    return readOnlyFrame(frame)
  }

  function afterInput(nextScope, action, effect) {
    pending = false
    if (disposed) return
    if (!scope || !sameScope(scope, nextScope)) {
      scope = null
      frame = null
      basis = 'NONE'
      return
    }
    if (!TARGET_ACTIONS.includes(action)) {
      basis = 'NONE'
      frame = null
      return
    }
    const actual = isEffect(effect) ? effect
      : typeof effect === 'string' && isEffect(effect.toUpperCase()) ? effect.toUpperCase()
        : 'UNKNOWN'
    if (actual === 'UNKNOWN') {
      basis = 'UNCERTAIN'
      frame = null
      return
    }
    if (actual === 'CONFIRMED') {
      basis = action === 'SCROLL' ? 'AFTER_SCROLL' : action === 'ELEMENT' ? 'AFTER_ELEMENT' : 'NONE'
      if (basis === 'NONE') frame = null
      failure = { key: '', count: 0 }
      return
    }
    // NO_PROGRESS and SCOPE_CHANGED consume the previous executable basis.
    basis = 'NONE'
    frame = null
  }

  function recordFailure(nextScope, code) {
    const key = scopeKey(nextScope) + '\u0001' + String(code ?? '')
    if (failure.key === key) failure.count += 1
    else failure = { key, count: 1 }
    return failure.count >= 2
  }

  function invalidate() {
    scope = null
    frame = null
    basis = 'NONE'
    pending = false
    // Failure counters deliberately survive a target reset: discovery and
    // loss of a window must not erase the stop limit.
  }

  // Keep unused imported helper referenced for future pure tests without
  // adding a new public method.
  void classifyInput

  return { observe, beforeInput, afterInput, recordFailure, invalidate }
}
