/** Pure validation and decoding of trusted Deck observations and screenshots. */
import { Buffer } from 'node:buffer'
import { crc32, inflateSync } from 'node:zlib'

function fail(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function validateTarget(target) {
  if (!isObject(target)) throw fail('INVALID_TARGET', 'A trusted target is required')
  if (!isNonEmptyString(target.appHandle)) {
    throw fail('INVALID_TARGET', 'target.appHandle must be a non-empty string')
  }
  if (!isNonEmptyString(target.package)) {
    throw fail('INVALID_TARGET', 'target.package must be a non-empty string')
  }
  if (!Number.isInteger(target.user) || target.user < 0) {
    throw fail('INVALID_TARGET', 'target.user must be a non-negative integer')
  }
  if (!isNonEmptyString(target.windowId)) {
    throw fail('INVALID_TARGET', 'target.windowId must be a non-empty string')
  }
  if (!Number.isInteger(target.generation) || target.generation < 0) {
    throw fail('INVALID_TARGET', 'target.generation must be a non-negative integer')
  }
  if (!Number.isInteger(target.displayId) || target.displayId <= 0) {
    throw fail('INVALID_TARGET', 'target.displayId must be a positive secondary display id')
  }
  return target
}

function validateBounds(bounds, positive) {
  if (!isObject(bounds)) throw fail('INVALID_METADATA', 'Window bounds are required')
  for (const key of ['x', 'y', 'width', 'height']) {
    if (!finiteNumber(bounds[key])) {
      throw fail('INVALID_METADATA', `bounds.${key} must be finite`)
    }
  }
  if (bounds.x < 0 || bounds.y < 0) {
    throw fail('INVALID_METADATA', 'Window bounds must be non-negative')
  }
  if (positive ? (bounds.width <= 0 || bounds.height <= 0) : (bounds.width < 0 || bounds.height < 0)) {
    throw fail('INVALID_METADATA', 'Window bounds have an invalid size')
  }
  return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
}

function validateMetadata(payload, target) {
  if (!isObject(payload)) throw fail('INVALID_PAYLOAD', 'Observation payload must be an object')
  if (!isObject(payload.content)) {
    throw fail('INVALID_PAYLOAD', 'Observation payload content must be a parsed text object')
  }
  if (!Array.isArray(payload.images)) {
    throw fail('INVALID_PAYLOAD', 'Observation payload images must be an array')
  }
  const metadata = payload.androidUse
  if (!isObject(metadata)) {
    throw fail('INVALID_METADATA', 'Trusted androidUse window metadata is required')
  }
  if (!isNonEmptyString(metadata.package) || metadata.package !== target.package) {
    throw fail('TARGET_MISMATCH', 'Metadata package does not match the trusted target')
  }
  if (!Number.isInteger(metadata.user) || metadata.user !== target.user) {
    throw fail('TARGET_MISMATCH', 'Metadata user does not match the trusted target')
  }
  if (!Number.isInteger(metadata.displayId) || metadata.displayId <= 0) {
    throw fail('INVALID_METADATA', 'metadata.displayId must be a positive secondary display id')
  }
  if (metadata.displayId !== target.displayId) {
    throw fail('TARGET_MISMATCH', 'Metadata display does not match the trusted target display')
  }
  if (!isNonEmptyString(metadata.windowId) || metadata.windowId !== target.windowId) {
    throw fail('WINDOW_MISMATCH', 'Metadata window does not match the trusted target')
  }
  if (!Number.isInteger(metadata.generation) || metadata.generation !== target.generation) {
    throw fail('STALE_GENERATION', 'Observation generation does not match the trusted target')
  }
  if (!Number.isInteger(metadata.displayWidth) || metadata.displayWidth < 2 ||
      !Number.isInteger(metadata.displayHeight) || metadata.displayHeight < 2) {
    throw fail('INVALID_METADATA', 'Display dimensions must be integers greater than one')
  }
  const bounds = validateBounds(metadata.bounds, true)
  if (bounds.x + bounds.width > metadata.displayWidth ||
      bounds.y + bounds.height > metadata.displayHeight) {
    throw fail('INVALID_METADATA', 'Window bounds exceed the display')
  }
  return {
    metadata,
    content: payload.content,
    images: payload.images,
    bounds,
    displayWidth: metadata.displayWidth,
    displayHeight: metadata.displayHeight,
  }
}

function rejectProtected(payload, content, metadata) {
  if (payload.protected === true || metadata.protected === true || content.protected === true ||
      content.error === 'protected_content') {
    throw fail('PROTECTED_PAGE', 'Protected screen content cannot be observed')
  }
  if (content.ok === false || (typeof content.error === 'string' && content.error.length > 0)) {
    throw fail('OBSERVATION_FAILED', 'The device reported that the observation failed')
  }
}

function rejectContentWindow(content, target) {
  if (content.windowId !== undefined && content.windowId !== target.windowId) {
    throw fail('WINDOW_MISMATCH', 'Observation content belongs to another window')
  }
}

function rejectContentConflicts(payload, content, metadata, target, options = {}) {
  if (content.currentApp !== undefined) {
    if (!isNonEmptyString(content.currentApp) || content.currentApp !== target.package) {
      throw fail('TARGET_MISMATCH', 'Observation foreground application conflicts with the trusted target')
    }
  }
  if (content.displayId !== undefined && content.displayId !== metadata.displayId) {
    throw fail('TARGET_MISMATCH', 'Observation display conflicts with the trusted target display')
  }
  for (const key of ['displayInstance', 'displayInstanceId']) {
    if (content[key] !== undefined && metadata[key] !== undefined && content[key] !== metadata[key]) {
      throw fail('TARGET_MISMATCH', 'Observation display instance conflicts with the trusted metadata')
    }
  }
  if (content.screenChangedDuringRead !== undefined) {
    if (typeof content.screenChangedDuringRead !== 'boolean') {
      throw fail('INVALID_PAYLOAD', 'Observation screenChangedDuringRead must be a boolean')
    }
    if (content.screenChangedDuringRead && options.allowChanged !== true) {
      throw fail('SCREEN_CHANGED', 'The screen changed while it was being read; observe again')
    }
  }
  if (options.allowChanged === true && options.requireChanged !== false &&
      typeof content.screenChangedDuringRead !== 'boolean') {
    throw fail('INVALID_PAYLOAD', 'Negotiated state observation must carry screenChangedDuringRead')
  }
  if (content.stability !== undefined && content.stability !== 'unverified') {
    throw fail('INVALID_PAYLOAD', 'Observation stability marker is invalid')
  }
  if (content.viewport !== undefined) {
    if (!isObject(content.viewport)) {
      throw fail('INVALID_PAYLOAD', 'Observation viewport must be an object')
    }
    const { width, height } = content.viewport
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      throw fail('INVALID_PAYLOAD', 'Observation viewport dimensions are invalid')
    }
    if (width !== metadata.displayWidth || height !== metadata.displayHeight) {
      throw fail('GEOMETRY_MISMATCH', 'Observation viewport conflicts with the trusted display dimensions')
    }
  }
  if (content.readable === false) {
    throw fail('OBSERVATION_FAILED', 'The device reported an unreadable screen')
  }
}

function treeFromElements(elements) {
  if (!Array.isArray(elements)) {
    throw fail('INVALID_PAYLOAD', 'Observation content has no readable tree')
  }
  return elements.map(element => {
    if (typeof element === 'string') return element
    if (!isObject(element)) throw fail('INVALID_PAYLOAD', 'Observation elements are invalid')
    const parts = []
    if (isNonEmptyString(element.ref)) parts.push(`[${element.ref}]`)
    if (typeof element.role === 'string' && element.role.length > 0) parts.push(element.role)
    const label = element.name ?? element.text ?? element.description
    if (typeof label === 'string' && label.length > 0) parts.push(JSON.stringify(label))
    const flags = []
    if (element.editable === true) flags.push('editable')
    if (element.clickable === true) flags.push('clickable')
    if (element.enabled === false) flags.push('disabled')
    if (element.focused === true) flags.push('focused')
    if (element.checked === true) flags.push('checked')
    if (flags.length > 0) parts.push(`(${flags.join(', ')})`)
    return parts.join(' ')
  }).join('\n')
}

function decodeWindowEntries(content, target, bounds) {
  if (content.windows === undefined) {
    return [{
      windowId: target.windowId,
      appName: typeof content.appName === 'string' && content.appName.length > 0
        ? content.appName : target.package,
      title: typeof content.title === 'string' ? content.title : '',
      bounds: { ...bounds },
      isOnScreen: true,
      onCurrentSpace: null,
    }]
  }
  if (!Array.isArray(content.windows)) {
    throw fail('INVALID_PAYLOAD', 'Observation windows must be an array')
  }
  const windows = content.windows.map(entry => {
    if (!isObject(entry)) throw fail('INVALID_PAYLOAD', 'Observation window entry is invalid')
    if (!isNonEmptyString(entry.windowId)) {
      throw fail('INVALID_PAYLOAD', 'Observation window id is invalid')
    }
    if (typeof entry.appName !== 'string' || typeof entry.title !== 'string') {
      throw fail('INVALID_PAYLOAD', 'Observation window labels must be strings')
    }
    if (typeof entry.isOnScreen !== 'boolean') {
      throw fail('INVALID_PAYLOAD', 'Observation window isOnScreen must be a boolean')
    }
    if (entry.onCurrentSpace !== null && typeof entry.onCurrentSpace !== 'boolean') {
      throw fail('INVALID_PAYLOAD', 'Observation window onCurrentSpace is invalid')
    }
    return {
      windowId: entry.windowId,
      appName: entry.appName,
      title: entry.title,
      bounds: validateBounds(entry.bounds, false),
      isOnScreen: entry.isOnScreen,
      onCurrentSpace: entry.onCurrentSpace,
    }
  })
  const selected = windows.find(entry => entry.windowId === target.windowId)
  if (!selected) throw fail('WINDOW_MISMATCH', 'Observation windows do not contain the target window')
  if (selected.bounds.x !== bounds.x || selected.bounds.y !== bounds.y ||
      selected.bounds.width !== bounds.width || selected.bounds.height !== bounds.height) {
    throw fail('GEOMETRY_MISMATCH', 'Observation window bounds conflict with trusted metadata')
  }
  return windows
}

/** Decode an already-unwrapped Deck observation into an official CUA StateResult. */
export function decodeObservation(payload, target, options = {}) {
  const validTarget = validateTarget(target)
  const decoded = validateMetadata(payload, validTarget)
  const { content, metadata, bounds } = decoded
  rejectProtected(payload, content, metadata)
  rejectContentWindow(content, validTarget)
  rejectContentConflicts(payload, content, metadata, validTarget, options)
  if (!isNonEmptyString(content.snapshotId)) {
    throw fail('INVALID_PAYLOAD', 'Observation requires a snapshotId')
  }
  let tree
  if (typeof content.tree === 'string') {
    tree = content.tree
  } else if (content.elements !== undefined) {
    tree = treeFromElements(content.elements)
  } else {
    throw fail('INVALID_PAYLOAD', 'Observation requires a tree string or structured elements')
  }
  if (options.allowChanged === true && (content.screenChangedDuringRead === true || content.stability === 'unverified')) {
    tree = '# Content changed while reading or stability is unverified; use this tree for planning only and re-read before input.\n' + tree
  }
  if (content.truncated !== undefined && typeof content.truncated !== 'boolean') {
    throw fail('INVALID_PAYLOAD', 'Observation truncated must be a boolean')
  }
  if (content.hasUnreadableElements !== undefined &&
      typeof content.hasUnreadableElements !== 'boolean') {
    throw fail('INVALID_PAYLOAD', 'Observation hasUnreadableElements must be a boolean')
  }
  if (content.focusedWindowId !== undefined && content.focusedWindowId !== null &&
      !isNonEmptyString(content.focusedWindowId)) {
    throw fail('INVALID_PAYLOAD', 'Observation focusedWindowId is invalid')
  }
  const result = {
    appHandle: validTarget.appHandle,
    windowId: validTarget.windowId,
    snapshotId: content.snapshotId,
    tree,
    windows: decodeWindowEntries(content, validTarget, bounds),
    truncated: content.truncated === undefined ? false : content.truncated,
  }
  if (content.focusedWindowId !== undefined) result.focusedWindowId = content.focusedWindowId
  if (content.hasUnreadableElements !== undefined) result.hasUnreadableElements = content.hasUnreadableElements
  return result
}

/** Decode a windows-only response; no tree, snapshot or images are accepted/created. */
export function decodeWindows(payload, target) {
  const validTarget = validateTarget(target)
  const decoded = validateMetadata(payload, validTarget)
  const { content, metadata, bounds } = decoded
  rejectProtected(payload, content, metadata)
  rejectContentWindow(content, validTarget)
  rejectContentConflicts(payload, content, metadata, validTarget, { allowChanged: true, requireChanged: false })
  if (content.ok !== true) throw fail('INVALID_PAYLOAD', 'Window query response is incomplete')
  if (!Array.isArray(content.windows) || content.windows.length === 0) {
    throw fail('INVALID_PAYLOAD', 'Window query requires a non-empty windows array')
  }
  for (const key of ['snapshotId', 'tree', 'elements']) {
    if (content[key] !== undefined) throw fail('INVALID_PAYLOAD', 'Window query must not return a tree or snapshot')
  }
  return decodeWindowEntries(content, validTarget, bounds)
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const MAX_PNG_BYTES = 64 * 1024 * 1024
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
const DEPTHS = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
}
const ADAM7 = {
  xStart: [0, 4, 0, 2, 0, 1, 0],
  yStart: [0, 0, 4, 0, 2, 0, 1],
  xStep: [8, 8, 4, 4, 2, 2, 1],
  yStep: [8, 8, 8, 4, 4, 2, 2],
}

function expectedRawBytes(width, height, bitDepth, colorType, interlace) {
  const channels = CHANNELS[colorType]
  const bitsPerPixel = channels * bitDepth
  if (interlace === 0) {
    const rowBytes = Math.ceil(width * bitsPerPixel / 8)
    return height * (1 + rowBytes)
  }
  let total = 0
  for (let pass = 0; pass < 7; pass += 1) {
    const passWidth = width <= ADAM7.xStart[pass]
      ? 0
      : Math.ceil((width - ADAM7.xStart[pass]) / ADAM7.xStep[pass])
    const passHeight = height <= ADAM7.yStart[pass]
      ? 0
      : Math.ceil((height - ADAM7.yStart[pass]) / ADAM7.yStep[pass])
    if (passWidth === 0 || passHeight === 0) continue
    total += passHeight * (1 + Math.ceil(passWidth * bitsPerPixel / 8))
  }
  return total
}

function decodePng(data) {
  if (!isNonEmptyString(data)) throw fail('MISSING_IMAGE', 'Screenshot image data is required')
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw fail('INVALID_PNG', 'Screenshot image is not canonical base64')
  }
  const bytes = Buffer.from(data, 'base64')
  if (bytes.length === 0 || bytes.toString('base64') !== data) {
    throw fail('INVALID_PNG', 'Screenshot image is not canonical base64')
  }
  if (bytes.length > MAX_PNG_BYTES) {
    throw fail('INVALID_PNG', 'Screenshot PNG exceeds the supported size')
  }
  if (bytes.length < PNG_SIGNATURE.length + 12 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw fail('INVALID_PNG', 'Screenshot is not a PNG image')
  }
  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  let sawIhdr = false
  let sawIdat = false
  let sawIend = false
  const idatParts = []
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) throw fail('INVALID_PNG', 'PNG chunk header is truncated')
    const length = bytes.readUInt32BE(offset)
    if (length > bytes.length - offset - 12) {
      throw fail('INVALID_PNG', 'PNG chunk data is truncated')
    }
    const typeStart = offset + 4
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    const type = bytes.toString('ascii', typeStart, typeStart + 4)
    if (!/^[A-Za-z]{4}$/.test(type)) throw fail('INVALID_PNG', 'PNG chunk type is invalid')
    if (crc32(bytes.subarray(typeStart, dataEnd)) !== bytes.readUInt32BE(dataEnd)) {
      throw fail('INVALID_PNG', 'PNG chunk checksum does not match')
    }
    if (!sawIhdr) {
      if (type !== 'IHDR' || length !== 13) {
        throw fail('INVALID_PNG', 'PNG must start with a valid IHDR chunk')
      }
      width = bytes.readUInt32BE(dataStart)
      height = bytes.readUInt32BE(dataStart + 4)
      if (width < 1 || height < 1) {
        throw fail('INVALID_PNG', 'PNG dimensions are invalid')
      }
      bitDepth = bytes[dataStart + 8]
      colorType = bytes[dataStart + 9]
      const compression = bytes[dataStart + 10]
      const filter = bytes[dataStart + 11]
      interlace = bytes[dataStart + 12]
      if (!Object.hasOwn(CHANNELS, colorType) || !DEPTHS[colorType].includes(bitDepth)) {
        throw fail('INVALID_PNG', 'PNG header uses an invalid color type or bit depth')
      }
      if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
        throw fail('INVALID_PNG', 'PNG header uses unsupported encoding parameters')
      }
      sawIhdr = true
    } else if (type === 'IHDR') {
      throw fail('INVALID_PNG', 'PNG contains more than one IHDR chunk')
    } else if (type === 'IDAT') {
      if (sawIend) throw fail('INVALID_PNG', 'PNG has data after IEND')
      sawIdat = true
      idatParts.push(bytes.subarray(dataStart, dataEnd))
    } else if (type === 'IEND') {
      if (length !== 0 || dataEnd + 4 !== bytes.length) {
        throw fail('INVALID_PNG', 'PNG IEND chunk is invalid')
      }
      sawIend = true
      offset = dataEnd + 4
      break
    }
    offset = dataEnd + 4
  }
  if (!sawIhdr || !sawIdat || !sawIend) {
    throw fail('INVALID_PNG', 'PNG is missing required chunks')
  }
  const rawSize = expectedRawBytes(width, height, bitDepth, colorType, interlace)
  if (!Number.isSafeInteger(rawSize) || rawSize <= 0 || rawSize > MAX_PNG_BYTES) {
    throw fail('INVALID_PNG', 'PNG decoded size is outside the supported bounds')
  }
  try {
    const inflated = inflateSync(Buffer.concat(idatParts), { maxOutputLength: rawSize })
    if (inflated.length !== rawSize) {
      throw fail('INVALID_PNG', 'PNG image data is truncated')
    }
  } catch (error) {
    if (error && error.code === 'INVALID_PNG') throw error
    throw fail('INVALID_PNG', 'PNG image data is corrupt')
  }
  return { width, height }
}

/** Decode an already-unwrapped Deck screenshot into an official NativeScreenshotResult. */
export function decodeScreenshot(payload, target) {
  const validTarget = validateTarget(target)
  const decoded = validateMetadata(payload, validTarget)
  const { content, metadata, images, bounds } = decoded
  rejectProtected(payload, content, metadata)
  rejectContentWindow(content, validTarget)
  rejectContentConflicts(payload, content, metadata, validTarget)
  if (images.length !== 1) {
    throw fail('MISSING_IMAGE', 'Screenshot requires exactly one image')
  }
  const image = images[0]
  if (!isObject(image)) throw fail('MISSING_IMAGE', 'Screenshot image entry is invalid')
  if (image.mimeType !== 'image/png') {
    throw fail('INVALID_IMAGE_TYPE', 'Screenshot must be a PNG image')
  }
  const png = decodePng(image.data)
  if (png.width !== bounds.width || png.height !== bounds.height) {
    throw fail('SCREENSHOT_SIZE_MISMATCH', 'Screenshot dimensions must match the target window bounds')
  }
  for (const key of ['width', 'height']) {
    if (content[key] !== undefined) {
      if (!Number.isInteger(content[key]) || content[key] <= 0) {
        throw fail('INVALID_PAYLOAD', `Screenshot content.${key} is invalid`)
      }
      if (content[key] !== (key === 'width' ? png.width : png.height)) {
        throw fail('SCREENSHOT_SIZE_MISMATCH', 'Reported screenshot size conflicts with the PNG')
      }
    }
  }
  return {
    mimeType: 'image/png',
    data: image.data,
    pixelWidth: png.width,
    pixelHeight: png.height,
    windowId: validTarget.windowId,
    bounds: { ...bounds },
    coordinateSpace: 'window-pixels',
  }
}
