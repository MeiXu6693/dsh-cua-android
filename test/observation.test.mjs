import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { crc32 as zlibCrc32, deflateSync } from 'node:zlib'
import { test } from 'node:test'
import { decodeObservation, decodeScreenshot } from '../lib/cua/observation.js'

function chunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(zlibCrc32(Buffer.concat([typeBytes, data])))
  return Buffer.concat([length, typeBytes, data, checksum])
}

function pngData(width, height, corruptCrc = false) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 0
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  const raw = Buffer.alloc((width + 1) * height)
  const idat = deflateSync(raw)
  const png = Buffer.concat([
    signature, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0)),
  ])
  if (corruptCrc) png[png.length - 1] ^= 0xff
  return png.toString('base64')
}

const target = {
  appHandle: 'app-1', package: 'com.example.probe', user: 0, windowId: 'win-1', generation: 7,
  displayId: 2,
}

const metadata = {
  package: 'com.example.probe',
  user: 0,
  displayId: 2,
  generation: 7,
  windowId: 'win-1',
  displayWidth: 1000,
  displayHeight: 2000,
  bounds: { x: 100, y: 200, width: 600, height: 800 },
}

function observationPayload(contentOverride = {}, payloadOverride = {}) {
  return {
    content: {
      snapshotId: 'snap-1',
      tree: 'button "Mark probe" [r1]',
      truncated: false,
      ...contentOverride,
    },
    images: [],
    androidUse: metadata,
    ...payloadOverride,
  }
}

function screenshotPayload(imageOverride = {}, contentOverride = {}, payloadOverride = {}) {
  return {
    content: { windowId: 'win-1', ...contentOverride },
    images: [{ data: pngData(600, 800), mimeType: 'image/png', ...imageOverride }],
    androidUse: metadata,
    ...payloadOverride,
  }
}

function rejectsWith(fn, code) {
  assert.throws(fn, error => {
    assert.equal(error.code, code)
    return true
  })
}

test('decodeObservation returns the official StateResult shape', () => {
  const payload = observationPayload({
    focusedWindowId: 'win-1',
    hasUnreadableElements: false,
    windows: [{
      windowId: 'win-1', appName: 'Probe', title: 'Probe',
      bounds: { ...metadata.bounds }, isOnScreen: true, onCurrentSpace: null,
    }],
  })
  const result = decodeObservation(payload, target)
  assert.deepEqual(result, {
    appHandle: 'app-1',
    windowId: 'win-1',
    focusedWindowId: 'win-1',
    snapshotId: 'snap-1',
    tree: 'button "Mark probe" [r1]',
    windows: [{
      windowId: 'win-1', appName: 'Probe', title: 'Probe',
      bounds: { ...metadata.bounds }, isOnScreen: true, onCurrentSpace: null,
    }],
    truncated: false,
    hasUnreadableElements: false,
  })
})

test('decodeObservation derives the selected window from trusted metadata when absent', () => {
  const result = decodeObservation(observationPayload({ title: 'Probe page' }), target)
  assert.deepEqual(result.windows, [{
    windowId: 'win-1', appName: 'com.example.probe', title: 'Probe page',
    bounds: { ...metadata.bounds }, isOnScreen: true, onCurrentSpace: null,
  }])
  assert.equal(result.truncated, false)
  assert.equal('focusedWindowId' in result, false)
})

test('decodeObservation accepts structured elements as tree input', () => {
  const payload = observationPayload({
    tree: undefined,
    elements: [
      { ref: 'r1', role: 'button', name: 'Mark probe', clickable: true },
      { ref: 'r2', role: 'textbox', text: 'Name', editable: true, focused: true },
    ],
  })
  const result = decodeObservation(payload, target)
  assert.equal(typeof result.tree, 'string')
  assert.match(result.tree, /Mark probe/)
  assert.match(result.tree, /editable/)
})

test('decodeObservation rejects unmarked main display metadata and screen conflicts', () => {
  assert.throws(() => decodeObservation(observationPayload({}, {
    androidUse: { ...metadata, displayId: 0 },
  }), target))
  rejectsWith(() => decodeObservation(observationPayload({ currentApp: 'com.example.other' }), target), 'TARGET_MISMATCH')
  // Dynamic content during a read is metadata, not a target change.
  assert.match(decodeObservation(observationPayload({ screenChangedDuringRead: true }), target).tree, /Mark probe/)
  rejectsWith(() => decodeObservation(observationPayload({ viewport: { width: 1000, height: 1999 } }), target), 'GEOMETRY_MISMATCH')
  assert.throws(() => decodeObservation(observationPayload(), { ...target, displayId: 3 }))
  assert.throws(() => decodeObservation(observationPayload(), { ...target, displayId: 0 }))
})

test('decodeObservation rejects wrong packets, stale generations, wrong windows and protected pages', () => {
  for (const payload of [
    null, [], {}, { content: 'text', images: [], androidUse: metadata },
    { content: {}, images: 'no', androidUse: metadata },
    observationPayload({}, { androidUse: null }),
  ]) {
    assert.throws(() => decodeObservation(payload, target), error =>
      ['INVALID_PAYLOAD', 'INVALID_METADATA'].includes(error.code))
  }
  rejectsWith(() => decodeObservation(observationPayload({ snapshotId: '' }), target), 'INVALID_PAYLOAD')
  rejectsWith(() => decodeObservation(observationPayload({ tree: undefined }), target), 'INVALID_PAYLOAD')
  rejectsWith(() => decodeObservation(observationPayload({ truncated: 'yes' }), target), 'INVALID_PAYLOAD')
  rejectsWith(() => decodeObservation(observationPayload({}, {
    androidUse: { ...metadata, generation: 6 },
  }), target), 'STALE_GENERATION')
  rejectsWith(() => decodeObservation(observationPayload({}, {
    androidUse: { ...metadata, windowId: 'win-2' },
  }), target), 'WINDOW_MISMATCH')
  rejectsWith(() => decodeObservation(observationPayload({ windowId: 'win-2' }), target), 'WINDOW_MISMATCH')
  rejectsWith(() => decodeObservation(observationPayload({}, {
    androidUse: { ...metadata, package: 'com.example.other' },
  }), target), 'TARGET_MISMATCH')
  rejectsWith(() => decodeObservation(observationPayload({}, {
    androidUse: { ...metadata, user: 10 },
  }), target), 'TARGET_MISMATCH')
  rejectsWith(() => decodeObservation(observationPayload({}, {
    androidUse: { ...metadata, bounds: { x: 100, y: 200, width: 901, height: 800 } },
  }), target), 'INVALID_METADATA')
  rejectsWith(() => decodeObservation(observationPayload({}, {
    androidUse: { ...metadata, bounds: { x: 500, y: 200, width: 600, height: 800 } },
  }), target), 'INVALID_METADATA')
  rejectsWith(() => decodeObservation(observationPayload({ protected: true }), target), 'PROTECTED_PAGE')
  rejectsWith(() => decodeObservation(observationPayload({ error: 'protected_content' }), target), 'PROTECTED_PAGE')
  rejectsWith(() => decodeObservation(observationPayload({}, {
    androidUse: { ...metadata, protected: true },
  }), target), 'PROTECTED_PAGE')
  rejectsWith(() => decodeObservation(observationPayload({ ok: false, error: 'busy' }), target), 'OBSERVATION_FAILED')
  rejectsWith(() => decodeObservation(observationPayload({
    windows: [{
      windowId: 'win-1', appName: 'Probe', title: 'Probe',
      bounds: { x: 101, y: 200, width: 600, height: 800 }, isOnScreen: true, onCurrentSpace: null,
    }],
  }), target), 'GEOMETRY_MISMATCH')
  rejectsWith(() => decodeObservation(observationPayload({
    windows: [{
      windowId: 'win-2', appName: 'Other', title: 'Other',
      bounds: { ...metadata.bounds }, isOnScreen: true, onCurrentSpace: null,
    }],
  }), target), 'WINDOW_MISMATCH')
  assert.throws(() => decodeObservation(observationPayload(), { ...target, generation: 8 }))
  assert.throws(() => decodeObservation(observationPayload(), null))
})

test('decodeScreenshot returns NativeScreenshotResult for window or display pixels', () => {
  const windowShot = screenshotPayload({}, { width: 600, height: 800 })
  const result = decodeScreenshot(windowShot, target)
  assert.deepEqual(result, {
    mimeType: 'image/png',
    data: windowShot.images[0].data,
    pixelWidth: 600,
    pixelHeight: 800,
    windowId: 'win-1',
    bounds: { ...metadata.bounds },
    coordinateSpace: 'window-pixels',
  })
  // A full-display window is still a window screenshot and is accepted.
  const fullWindowPayload = {
    ...screenshotPayload({ data: pngData(1000, 2000) }),
    androidUse: { ...metadata, bounds: { x: 0, y: 0, width: 1000, height: 2000 } },
  }
  assert.equal(decodeScreenshot(fullWindowPayload, target).pixelWidth, 1000)
  assert.equal(decodeScreenshot(fullWindowPayload, target).pixelHeight, 2000)
  // A smaller window must not accept a full-display screenshot.
  rejectsWith(() => decodeScreenshot(screenshotPayload({ data: pngData(1000, 2000) }), target), 'SCREENSHOT_SIZE_MISMATCH')
  // Wrong display, current app, viewport and screen-change conflicts are rejected.
  assert.throws(() => decodeScreenshot(screenshotPayload(), { ...target, displayId: 3 }))
  rejectsWith(() => decodeScreenshot(screenshotPayload({}, { currentApp: 'com.example.other' }), target), 'TARGET_MISMATCH')
  // Dynamic content during a read does not invalidate the window screenshot.
  assert.equal(decodeScreenshot(screenshotPayload({}, { screenChangedDuringRead: true }), target).pixelWidth, 600)
  rejectsWith(() => decodeScreenshot(screenshotPayload({}, { viewport: { width: 1000, height: 1999 } }), target), 'GEOMETRY_MISMATCH')
  assert.throws(() => decodeScreenshot(screenshotPayload(), { ...target, displayId: 0 }))
})

test('decodeScreenshot rejects missing, extra, wrong-type and bad PNG images', () => {
  rejectsWith(() => decodeScreenshot(screenshotPayload({}, {}, {
    images: [],
  }), target), 'MISSING_IMAGE')
  rejectsWith(() => decodeScreenshot(screenshotPayload({}, {}, {
    images: [
      { data: pngData(600, 800), mimeType: 'image/png' },
      { data: pngData(600, 800), mimeType: 'image/png' },
    ],
  }), target), 'MISSING_IMAGE')
  rejectsWith(() => decodeScreenshot(screenshotPayload({ mimeType: 'image/jpeg' }), target), 'INVALID_IMAGE_TYPE')
  rejectsWith(() => decodeScreenshot(screenshotPayload({ data: '' }), target), 'MISSING_IMAGE')
  rejectsWith(() => decodeScreenshot(screenshotPayload({ data: 'not base64!' }), target), 'INVALID_PNG')
  rejectsWith(() => decodeScreenshot(screenshotPayload({
    data: `${pngData(600, 800)}=`,
  }), target), 'INVALID_PNG')
  rejectsWith(() => decodeScreenshot(screenshotPayload({
    data: Buffer.from('not a png').toString('base64'),
  }), target), 'INVALID_PNG')
  rejectsWith(() => decodeScreenshot(screenshotPayload({
    data: pngData(600, 800).slice(0, 40),
  }), target), 'INVALID_PNG')
  rejectsWith(() => decodeScreenshot(screenshotPayload({
    data: pngData(600, 800, true),
  }), target), 'INVALID_PNG')
})

test('decodeScreenshot rejects size conflicts, protected pages, wrong windows and stale targets', () => {
  rejectsWith(() => decodeScreenshot(screenshotPayload({ data: pngData(512, 512) }), target), 'SCREENSHOT_SIZE_MISMATCH')
  rejectsWith(() => decodeScreenshot(screenshotPayload({}, { width: 601 }), target), 'SCREENSHOT_SIZE_MISMATCH')
  rejectsWith(() => decodeScreenshot(screenshotPayload({}, { width: '600' }), target), 'INVALID_PAYLOAD')
  rejectsWith(() => decodeScreenshot(screenshotPayload({}, { windowId: 'win-2' }), target), 'WINDOW_MISMATCH')
  rejectsWith(() => decodeScreenshot(screenshotPayload({}, { protected: true }), target), 'PROTECTED_PAGE')
  rejectsWith(() => decodeScreenshot(screenshotPayload({}, {}, {
    androidUse: { ...metadata, protected: true },
  }), target), 'PROTECTED_PAGE')
  rejectsWith(() => decodeScreenshot(screenshotPayload({}, {}, {
    androidUse: { ...metadata, generation: 9 },
  }), target), 'STALE_GENERATION')
  rejectsWith(() => decodeScreenshot(screenshotPayload({}, {}, {
    androidUse: { ...metadata, windowId: 'win-2' },
  }), target), 'WINDOW_MISMATCH')
  rejectsWith(() => decodeScreenshot(screenshotPayload({}, {}, {
    androidUse: { ...metadata, displayWidth: 1, displayHeight: 1 },
  }), target), 'INVALID_METADATA')
  rejectsWith(() => decodeScreenshot(screenshotPayload({}, {}, { images: null }), target), 'INVALID_PAYLOAD')
  assert.throws(() => decodeScreenshot(screenshotPayload(), { ...target, package: 'com.other' }))
})

test('decodeObservation renders clickable, enabled, editable and actionable-ancestor metadata from the same snapshot', () => {
  const payload = observationPayload({
    tree: undefined,
    elements: [
      { ref: '@e1', role: 'button', name: 'Close', clickable: true, enabled: false, editable: false, focused: true, checked: true, selected: true, expanded: true },
      { ref: '@e93', role: 'text', name: 'Label', actionableParent: '@e1' },
    ],
  })
  const result = decodeObservation(payload, { ...target, windowId: 'win-1' })
  assert.match(result.tree, /\[@e1\] button "Close" \(clickable, disabled, focused, checked, selected, expanded\)/)
  assert.match(result.tree, /\[@e93\] text "Label" \(clickable-ancestor=@e1\)/)
})

test('main screen observations require the same host-issued instance', () => {
  const main = { ...metadata, displayId: 0, displayInstance: 'main:0:gen:1' }
  const authorized = { ...target, displayId: 0, metadata: main }
  decodeObservation(observationPayload({}, { androidUse: main }), authorized)
  decodeScreenshot(screenshotPayload({}, {}, { androidUse: main }), authorized)
  const changed = { ...main, displayInstance: 'main:0:gen:2' }
  assert.throws(() => decodeObservation(observationPayload({}, { androidUse: changed }), authorized))
})
