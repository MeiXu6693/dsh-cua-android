/** Pure conversion from CUA input calls to Deck phone tool calls. */

function fail(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

export function validateGeometry(frame) {
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
    throw fail('INVALID_FRAME', 'A window frame is required')
  }
  const { bounds, displayWidth, displayHeight } = frame
  if (!bounds || typeof bounds !== 'object' || Array.isArray(bounds)) {
    throw fail('INVALID_FRAME', 'Frame bounds are required')
  }
  if (!Number.isInteger(displayWidth) || displayWidth < 2 ||
      !Number.isInteger(displayHeight) || displayHeight < 2) {
    throw fail('INVALID_FRAME', 'Display dimensions must be integers greater than one')
  }
  for (const key of ['x', 'y', 'width', 'height']) {
    if (!Number.isSafeInteger(bounds[key])) {
      throw fail('INVALID_FRAME', `Frame bounds.${key} must be an integer`)
    }
  }
  if (bounds.x < 0 || bounds.y < 0 || bounds.width <= 0 || bounds.height <= 0) {
    throw fail('INVALID_FRAME', 'Frame bounds must be positive and inside the display')
  }
  if (bounds.x + bounds.width > displayWidth || bounds.y + bounds.height > displayHeight) {
    throw fail('INVALID_FRAME', 'Frame bounds exceed the display')
  }
  return { bounds, displayWidth, displayHeight }
}

function validateParams(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw fail('INVALID_INPUT', 'Input parameters must be an object')
  }
  return params
}

function sameWindow(params, frame) {
  if (params.windowId !== undefined && frame.windowId !== undefined &&
      params.windowId !== frame.windowId) {
    throw fail('WINDOW_MISMATCH', 'Input targets a different window than the observed frame')
  }
}

function requireFrameObject(frame) {
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
    throw fail('INVALID_FRAME', 'A window frame is required')
  }
  return frame
}

function deckRefFor(frame, elementId) {
  const refs = frame.refs
  if (refs === undefined || refs === null) {
    throw fail('STALE_REFERENCE', 'No element references are available for this frame')
  }
  let value
  if (refs instanceof Map) {
    value = refs.get(elementId)
  } else if (Array.isArray(refs)) {
    const found = refs.find(entry => entry &&
      (entry.elementId === elementId || entry.id === elementId))
    value = found && (found.ref !== undefined ? found.ref : found.value)
  } else if (typeof refs === 'object') {
    if (Object.hasOwn(refs, elementId)) value = refs[elementId]
  } else {
    throw fail('STALE_REFERENCE', 'Element references are invalid')
  }
  if (value && typeof value === 'object') value = value.ref
  if (typeof value !== 'string' || value.length === 0) {
    throw fail('STALE_REFERENCE', 'Element reference is not part of the latest snapshot; keep the complete opaque id shown in the tree (for [@e92] pass @e92) and never guess or change its prefix')
  }
  return value
}

function refTarget(params, frame) {
  if (typeof params.elementId !== 'string' || params.elementId.length === 0) {
    throw fail('INVALID_INPUT', 'An element reference is required')
  }
  if (typeof frame.snapshotId !== 'string' || frame.snapshotId.length === 0) {
    throw fail('STALE_SNAPSHOT', 'The frame has no current snapshot')
  }
  if (params.snapshotId !== frame.snapshotId) {
    throw fail('STALE_SNAPSHOT', 'The element reference belongs to an older snapshot')
  }
  return {
    ref: deckRefFor(frame, params.elementId),
    snapshotId: frame.snapshotId,
  }
}

function rejectPointerOptions(params) {
  if (params.mouseButton !== undefined && params.mouseButton !== 'left') {
    throw fail('UNSUPPORTED_INPUT', 'Only the left mouse button is supported')
  }
  if (params.modifiers !== undefined) {
    if (!Array.isArray(params.modifiers) || params.modifiers.length > 0) {
      throw fail('UNSUPPORTED_INPUT', 'Keyboard modifiers are not supported')
    }
  }
  if (params.holdMs !== undefined) {
    throw fail('UNSUPPORTED_INPUT', 'Holding a click is not supported')
  }
  if (params.relative === true) {
    throw fail('UNSUPPORTED_INPUT', 'Relative coordinates are resolved before input mapping')
  }
  if (params.relative !== undefined && params.relative !== false) {
    throw fail('INVALID_INPUT', 'relative must be false when present')
  }
  if (params.useSystemInput !== undefined && typeof params.useSystemInput !== 'boolean') {
    throw fail('INVALID_INPUT', 'useSystemInput must be a boolean when present')
  }
}

function click(params, frame) {
  requireFrameObject(frame)
  rejectPointerOptions(params)
  sameWindow(params, frame)
  if (params.clickCount !== undefined && params.clickCount !== 1 && params.clickCount !== 2) {
    throw fail('UNSUPPORTED_INPUT', 'Only single or double left clicks are supported')
  }
  const clicks = params.clickCount === undefined ? 1 : params.clickCount
  const hasRef = params.elementId !== undefined
  const hasPoint = params.x !== undefined || params.y !== undefined
  if (hasRef && hasPoint) {
    throw fail('INVALID_INPUT', 'Give either an element reference or coordinates, not both')
  }
  if (hasRef) {
    if (params.snapshotId !== frame.snapshotId) {
      throw fail('STALE_SNAPSHOT', 'The element reference belongs to an older snapshot')
    }
    const target = refTarget(params, frame)
    return {
      name: 'phone_tap',
      arguments: { ref: target.ref, snapshotId: target.snapshotId, clicks },
    }
  }
  if (!hasPoint) {
    throw fail('INVALID_INPUT', 'A click requires an element reference or both x and y')
  }
  if (params.snapshotId !== undefined && params.snapshotId !== frame.snapshotId) {
    throw fail('STALE_SNAPSHOT', 'Coordinates belong to an older snapshot')
  }
  const point = toDeckPoint({ x: params.x, y: params.y }, frame)
  return {
    name: 'phone_tap',
    arguments: { x: point.x, y: point.y, clicks },
  }
}

function scroll(params, frame) {
  requireFrameObject(frame)
  validateGeometry(frame)
  sameWindow(params, frame)
  if (params.relative === true) {
    throw fail('UNSUPPORTED_INPUT', 'Relative coordinates are resolved before input mapping')
  }
  if (params.relative !== undefined && params.relative !== false) {
    throw fail('INVALID_INPUT', 'relative must be false when present')
  }
  if (params.snapshotId !== undefined && params.snapshotId !== frame.snapshotId) {
    throw fail('STALE_SNAPSHOT', 'Coordinates belong to an older snapshot')
  }
  const dx = params.deltaLinesX
  const dy = params.deltaLinesY
  if (!Number.isInteger(dx) || !Number.isInteger(dy) || dx < -10 || dx > 10 || dy < -10 || dy > 10) {
    throw fail('INVALID_INPUT', 'Scroll deltas must be integers from -10 to 10')
  }
  if (dx === 0 && dy === 0) {
    throw fail('INVALID_INPUT', 'Scroll deltas cannot both be zero')
  }
  if (dx !== 0 && dy !== 0) {
    throw fail('UNSUPPORTED_INPUT', 'Diagonal scrolling is not supported')
  }
  const point = toDeckPoint({ x: params.x, y: params.y }, frame)
  let direction
  if (dy < 0) direction = 'down'
  else if (dy > 0) direction = 'up'
  else if (dx < 0) direction = 'right'
  else direction = 'left'
  return {
    name: 'phone_scroll',
    arguments: {
      direction,
      amount: Math.abs(dx !== 0 ? dx : dy),
      x: point.x,
      y: point.y,
    },
  }
}

function setValue(params, frame) {
  requireFrameObject(frame)
  sameWindow(params, frame)
  if (typeof params.value !== 'string') {
    throw fail('INVALID_INPUT', 'setValue accepts only a string value')
  }
  if (params.value.length > 10000) {
    throw fail('INVALID_INPUT', 'Text exceeds the supported length')
  }
  const target = refTarget(params, frame)
  if (params.value.length === 0) {
    return {
      name: 'phone_clear_text',
      arguments: { ref: target.ref, snapshotId: target.snapshotId },
    }
  }
  return {
    name: 'phone_type_text',
    arguments: { ref: target.ref, snapshotId: target.snapshotId, text: params.value },
  }
}

function typeText(params, frame) {
  requireFrameObject(frame)
  sameWindow(params, frame)
  if (params.elementId !== undefined || typeof params.text !== 'string' ||
      params.text.length === 0 || params.text.length > 10000) {
    throw fail('INVALID_INPUT', 'typeText inserts 1–10000 characters at the verified selection. Use setValue for a field ID.')
  }
  return { name: 'phone_type_text', arguments: { text: params.text } }
}

const KEYS = Object.freeze({
  Enter: 'ENTER', Return: 'ENTER', Backspace: 'DEL', Delete: 'FORWARD_DEL',
  Tab: 'TAB', Space: 'SPACE', Escape: 'ESCAPE', ArrowUp: 'DPAD_UP',
  ArrowDown: 'DPAD_DOWN', ArrowLeft: 'DPAD_LEFT', ArrowRight: 'DPAD_RIGHT',
  PageUp: 'PAGE_UP', PageDown: 'PAGE_DOWN',
})

export function supportedKeys(tools) {
  return [
    ...(tools.has('phone_back') ? ['Back'] : []),
    ...(tools.has('phone_press_key') ? Object.keys(KEYS) : []),
  ]
}

function pressKey(params, frame) {
  requireFrameObject(frame)
  sameWindow(params, frame)
  if (typeof params.key !== 'string' || (params.key !== 'Back' && !Object.hasOwn(KEYS, params.key))) {
    throw fail('UNSUPPORTED_INPUT', 'Only Back and supported editing or navigation keys are available')
  }
  if (params.modifiers !== undefined) {
    if (!Array.isArray(params.modifiers) || params.modifiers.length > 0) {
      throw fail('UNSUPPORTED_INPUT', 'Keyboard modifiers are not supported')
    }
  }
  if (params.useSystemInput !== undefined && typeof params.useSystemInput !== 'boolean') {
    throw fail('INVALID_INPUT', 'useSystemInput must be a boolean when present')
  }
  if (params.key === 'Back') return { name: 'phone_back', arguments: {} }
  return { name: 'phone_press_key', arguments: { key: 'KEYCODE_' + KEYS[params.key] } }
}

/**
 * Convert one window-local native point into the integer 0..999 Deck grid.
 * The window offset is applied first and the grid conversion exactly once.
 */
export function toDeckPoint(point, frame) {
  const geometry = validateGeometry(frame)
  if (!point || typeof point !== 'object' || Array.isArray(point)) {
    throw fail('INVALID_POINT', 'A point with x and y is required')
  }
  if (!finiteNumber(point.x) || !finiteNumber(point.y)) {
    throw fail('INVALID_POINT', 'Point coordinates must be finite numbers')
  }
  if (point.x < 0 || point.y < 0 ||
      point.x >= geometry.bounds.width || point.y >= geometry.bounds.height) {
    throw fail('OUT_OF_BOUNDS', 'Point is outside the observed window bounds')
  }
  // A rounded 0..999 coordinate may decode to a pixel outside a narrow dialog.
  // Choose the nearest representable point in that dialog or refuse the action.
  function axis(local, origin, length, display) {
    const max = display - 1
    let grid = Math.round((origin + Math.min(local, length - 1)) * 999 / max)
    const native = () => Math.round(grid * max / 999)
    if (native() < origin) ++grid
    else if (native() >= origin + length) --grid
    if (native() < origin || native() >= origin + length) {
      throw fail('OUT_OF_BOUNDS', 'No Deck grid point falls inside this window')
    }
    return grid
  }
  const { bounds, displayWidth, displayHeight } = geometry
  return {
    x: axis(point.x, bounds.x, bounds.width, displayWidth),
    y: axis(point.y, bounds.y, bounds.height, displayHeight),
  }
}

/** Map one supported model input call to a Deck phone tool call without side effects. */
export function mapInput(method, params, frame) {
  if (typeof method !== 'string' || method.length === 0) {
    throw fail('UNSUPPORTED_INPUT', 'A supported input method is required')
  }
  const input = validateParams(params)
  // The host must resolve normalized coordinates before calling the native provider.
  if (input.normalized !== undefined && input.normalized !== false || input.moveBy !== undefined) {
    throw fail('UNSUPPORTED_INPUT', 'Expected resolved window coordinates, not normalized or relative motion')
  }
  switch (method) {
    case 'click':
      return click(input, frame)
    case 'scroll':
      return scroll(input, frame)
    case 'setValue':
      return setValue(input, frame)
    case 'typeText':
      return typeText(input, frame)
    case 'pressKey':
      return pressKey(input, frame)
    default:
      throw fail('UNSUPPORTED_INPUT', `Unsupported input method: ${method}`)
  }
}
