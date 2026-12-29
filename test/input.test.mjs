import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mapInput, toDeckPoint } from '../lib/cua/input.js'

const frame = {
  displayWidth: 1000,
  displayHeight: 2000,
  bounds: { x: 100, y: 200, width: 600, height: 800 },
  windowId: 'win-1',
  snapshotId: 'snap-1',
  generation: 7,
  refs: { el1: 'r1', el2: { ref: 'r2' }, 'r3': 'el3' },
}

function rejectsWith(fn, code) {
  assert.throws(fn, error => {
    assert.equal(error.code, code)
    return true
  })
}

test('toDeckPoint adds window offset and converts to the 0..999 grid once', () => {
  assert.deepEqual(toDeckPoint({ x: 0, y: 0 }, frame), { x: 100, y: 100 })
  assert.deepEqual(toDeckPoint({ x: 300, y: 400 }, frame), { x: 400, y: 300 })
  assert.deepEqual(toDeckPoint({ x: 599, y: 799 }, frame), { x: 699, y: 499 })
  assert.deepEqual(toDeckPoint({ x: 599.9, y: 799.9 }, frame), { x: 699, y: 499 })
  assert.deepEqual(toDeckPoint({ x: 0.5, y: 0.5 }, frame), { x: 101, y: 100 })
})

test('toDeckPoint checks both axes, the local boundary and exact edge', () => {
  assert.deepEqual(toDeckPoint({ x: 0, y: 799 }, frame), { x: 100, y: 499 })
  assert.deepEqual(toDeckPoint({ x: 599, y: 0 }, frame), { x: 699, y: 100 })
  for (const point of [
    { x: -0.01, y: 0 }, { x: 0, y: -0.01 }, { x: 600, y: 0 }, { x: 0, y: 800 },
    { x: 600.1, y: 1 }, { x: 1, y: 800.1 },
    { x: NaN, y: 1 }, { x: 1, y: Infinity }, { x: '2', y: 7 }, { x: null, y: 7 },
    { x: -Infinity, y: 0 }, { x: 1, y: undefined },
  ]) {
    rejectsWith(() => toDeckPoint(point, frame), point.x !== point.x || point.x === '2' || point.x === null || point.y === undefined || !Number.isFinite(point.x) || !Number.isFinite(point.y)
      ? 'INVALID_POINT' : 'OUT_OF_BOUNDS')
  }
  assert.throws(() => toDeckPoint(null, frame))
  assert.throws(() => toDeckPoint({ x: 0, y: 0 }, null))
})

test('geometry rejects malformed frames', () => {
  const badFrames = [
    { ...frame, displayWidth: 1 },
    { ...frame, displayHeight: 0 },
    { ...frame, displayWidth: 1000.5 },
    { ...frame, bounds: { x: -1, y: 0, width: 10, height: 10 } },
    { ...frame, bounds: { x: 0, y: 0, width: 0, height: 10 } },
    { ...frame, bounds: { x: 950, y: 0, width: 100, height: 10 } },
    { ...frame, bounds: { x: 0, y: 0, width: NaN, height: 10 } },
    { ...frame, bounds: null },
  ]
  for (const bad of badFrames) {
    assert.throws(() => toDeckPoint({ x: 0, y: 0 }, bad))
  }
})

test('click coordinates map to phone_tap with click count', () => {
  assert.deepEqual(mapInput('click', { windowId: 'win-1', x: 300, y: 400 }, frame), {
    name: 'phone_tap', arguments: { x: 400, y: 300, clicks: 1 },
  })
  assert.deepEqual(mapInput('click', {
    windowId: 'win-1', x: 300, y: 400, clickCount: 2, mouseButton: 'left', modifiers: [],
  }, frame), {
    name: 'phone_tap', arguments: { x: 400, y: 300, clicks: 2 },
  })
})

test('click element references require the current snapshot and known ref', () => {
  assert.deepEqual(mapInput('click', {
    windowId: 'win-1', elementId: 'el1', snapshotId: 'snap-1',
  }, frame), {
    name: 'phone_tap', arguments: { ref: 'r1', snapshotId: 'snap-1', clicks: 1 },
  })
  assert.deepEqual(mapInput('click', {
    windowId: 'win-1', elementId: 'el2', snapshotId: 'snap-1', clickCount: 2,
  }, frame), {
    name: 'phone_tap', arguments: { ref: 'r2', snapshotId: 'snap-1', clicks: 2 },
  })
  rejectsWith(() => mapInput('click', {
    windowId: 'win-1', elementId: 'el1', snapshotId: 'snap-old',
  }, frame), 'STALE_SNAPSHOT')
  rejectsWith(() => mapInput('click', {
    windowId: 'win-1', elementId: 'missing', snapshotId: 'snap-1',
  }, frame), 'STALE_REFERENCE')
  rejectsWith(() => mapInput('click', {
    windowId: 'win-1', elementId: 'el1', snapshotId: 'snap-1', x: 1, y: 2,
  }, frame), 'INVALID_INPUT')
})

test('click rejects unsupported pointer options and wrong windows', () => {
  for (const extra of [
    { mouseButton: 'right' }, { mouseButton: 'middle' }, { modifiers: ['shift'] },
    { holdMs: 100 }, { clickCount: 3 }, { relative: true },
  ]) {
    assert.throws(() => mapInput('click', {
      windowId: 'win-1', x: 300, y: 400, ...extra,
    }, frame))
  }
  rejectsWith(() => mapInput('click', {
    windowId: 'other', x: 300, y: 400,
  }, frame), 'WINDOW_MISMATCH')
  rejectsWith(() => mapInput('click', { windowId: 'win-1' }, frame), 'INVALID_INPUT')
  assert.deepEqual(mapInput('click', {
    windowId: 'win-1', x: 300, y: 400, useSystemInput: true,
  }, frame), {
    name: 'phone_tap', arguments: { x: 400, y: 300, clicks: 1 },
  })
})

test('four scroll directions name the content destination and preserve amount', () => {
  for (const [dx, dy, direction] of [
    [0, -2, 'down'], [0, 2, 'up'], [-2, 0, 'right'], [2, 0, 'left'],
    [0, -10, 'down'], [0, 10, 'up'], [-10, 0, 'right'], [10, 0, 'left'],
  ]) {
    const command = mapInput('scroll', {
      windowId: 'win-1', x: 300, y: 400, deltaLinesX: dx, deltaLinesY: dy,
    }, frame)
    assert.equal(command.name, 'phone_scroll')
    assert.deepEqual(command.arguments, {
      direction, amount: Math.abs(dx || dy), x: 400, y: 300,
    })
  }
})

test('scroll rejects diagonal, zero, out-of-range and bad points', () => {
  const base = { windowId: 'win-1', x: 300, y: 400 }
  rejectsWith(() => mapInput('scroll', { ...base, deltaLinesX: -1, deltaLinesY: 1 }, frame), 'UNSUPPORTED_INPUT')
  rejectsWith(() => mapInput('scroll', { ...base, deltaLinesX: 0, deltaLinesY: 0 }, frame), 'INVALID_INPUT')
  rejectsWith(() => mapInput('scroll', { ...base, deltaLinesX: 0, deltaLinesY: 11 }, frame), 'INVALID_INPUT')
  rejectsWith(() => mapInput('scroll', { ...base, deltaLinesX: 0.5, deltaLinesY: 0 }, frame), 'INVALID_INPUT')
  rejectsWith(() => mapInput('scroll', { ...base, deltaLinesX: 0, deltaLinesY: 1, relative: true }, frame), 'UNSUPPORTED_INPUT')
  rejectsWith(() => mapInput('scroll', { ...base, x: 600, deltaLinesX: 0, deltaLinesY: 1 }, frame), 'OUT_OF_BOUNDS')
  rejectsWith(() => mapInput('scroll', { ...base, windowId: 'other', deltaLinesX: 0, deltaLinesY: 1 }, frame), 'WINDOW_MISMATCH')
})

test('setValue writes whole field or clears empty string', () => {
  assert.deepEqual(mapInput('setValue', {
    windowId: 'win-1', elementId: 'el1', snapshotId: 'snap-1', value: '杭州',
  }, frame), {
    name: 'phone_type_text', arguments: { ref: 'r1', snapshotId: 'snap-1', text: '杭州' },
  })
  assert.deepEqual(mapInput('setValue', {
    windowId: 'win-1', elementId: 'el1', snapshotId: 'snap-1', value: '',
  }, frame), {
    name: 'phone_clear_text', arguments: { ref: 'r1', snapshotId: 'snap-1' },
  })
  for (const value of [null, 1, true, {}, []]) {
    rejectsWith(() => mapInput('setValue', {
      windowId: 'win-1', elementId: 'el1', snapshotId: 'snap-1', value,
    }, frame), 'INVALID_INPUT')
  }
  rejectsWith(() => mapInput('setValue', {
    windowId: 'win-1', elementId: 'el1', snapshotId: 'snap-old', value: 'x',
  }, frame), 'STALE_SNAPSHOT')
  rejectsWith(() => mapInput('setValue', {
    windowId: 'win-1', elementId: 'missing', snapshotId: 'snap-1', value: 'x',
  }, frame), 'STALE_REFERENCE')
  rejectsWith(() => mapInput('setValue', {
    windowId: 'win-1', elementId: 'el1', snapshotId: 'snap-1', value: 'x'.repeat(10001),
  }, frame), 'INVALID_INPUT')
})

test('typeText inserts without a reference and cannot replace or clear a field', () => {
  assert.deepEqual(mapInput('typeText', { windowId: 'win-1', text: ' 写入📝' }, frame), {
    name: 'phone_type_text', arguments: { text: ' 写入📝' },
  })
  for (const params of [{ text: '' }, { text: 'x'.repeat(10001) }, { elementId: 'el1', text: 'x' }]) {
    rejectsWith(() => mapInput('typeText', params, frame), 'INVALID_INPUT')
  }
  rejectsWith(() => mapInput('typeText', { windowId: 'other', text: 'hello' }, frame), 'WINDOW_MISMATCH')
})

test('pressKey maps only window navigation and editing keys without modifiers', () => {
  assert.deepEqual(mapInput('pressKey', { windowId: 'win-1', key: 'Back' }, frame), {
    name: 'phone_back', arguments: {},
  })
  for (const [key, code] of Object.entries({
    Enter: 'ENTER', Backspace: 'DEL', Delete: 'FORWARD_DEL', ArrowLeft: 'DPAD_LEFT', PageDown: 'PAGE_DOWN',
  })) {
    assert.deepEqual(mapInput('pressKey', { key }, frame), {
      name: 'phone_press_key', arguments: { key: 'KEYCODE_' + code },
    })
  }
  for (const extra of [
    { key: 'Back', modifiers: ['ctrl'] }, { key: 'Enter', modifiers: ['alt'] }, { key: '66' },
    { key: 'Home' }, { key: 'Power' }, { key: 'toString' }, { key: '__proto__' },
  ]) {
    assert.throws(() => mapInput('pressKey', { windowId: 'win-1', ...extra }, frame))
  }
  assert.deepEqual(mapInput('pressKey', {
    windowId: 'win-1', key: 'Back', useSystemInput: true,
  }, frame), {
    name: 'phone_back', arguments: {},
  })
  rejectsWith(() => mapInput('pressKey', { windowId: 'other', key: 'Back' }, frame), 'WINDOW_MISMATCH')
})

test('unsupported operations never become taps or commands', () => {
  const supported = new Set(['click', 'scroll', 'setValue', 'typeText', 'pressKey'])
  for (const method of [
    'paste', 'drag', 'mouseMove', 'toggleMouse', 'sendKeyEvent', 'selectText',
    'invoke', 'performAction', 'phone_system_command', 'phone_tap', 'system', '',
  ]) {
    if (supported.has(method)) continue
    assert.throws(() => mapInput(method, {
      windowId: 'win-1', x: 300, y: 400, key: 'Back', elementId: 'el1', snapshotId: 'snap-1', value: 'x',
    }, frame), error => error.code === 'UNSUPPORTED_INPUT' || error.code === 'INVALID_INPUT')
  }
  assert.throws(() => mapInput(null, { windowId: 'win-1' }, frame))
  assert.throws(() => mapInput('click', null, frame))
})

test('mapping does not mutate parameters or frame', () => {
  const params = { windowId: 'win-1', x: 300, y: 400, deltaLinesX: 0, deltaLinesY: -2 }
  const copy = structuredClone({ params, frame: { ...frame, refs: { ...frame.refs } } })
  mapInput('scroll', params, frame)
  assert.deepEqual({ params, frame: { ...frame, refs: { ...frame.refs } } }, copy)
})

test('opaque element ids keep their @ prefix and reject stripped or bracketed variants', () => {
  const prefixed = {
    ...frame,
    refs: { '@e92': '@e92', '@e1': '@e1' },
  }
  assert.deepEqual(mapInput('click', {
    windowId: 'win-1', elementId: '@e92', snapshotId: 'snap-1',
  }, prefixed), {
    name: 'phone_tap', arguments: { ref: '@e92', snapshotId: 'snap-1', clicks: 1 },
  })
  for (const bad of ['e92', '[@e92]', '@@e92', ' @e92', '@e92 ']) {
    rejectsWith(() => mapInput('click', {
      windowId: 'win-1', elementId: bad, snapshotId: 'snap-1',
    }, prefixed), 'STALE_REFERENCE')
  }
})

test('fractional pixel edges round trip to a pixel in the same Android window', () => {
  for (const [width, height] of [[1080, 2400], [320, 480], [1000, 2000]]) {
    for (const offset of [0, 1, 57]) {
      const bounds = { x: offset, y: offset, width: width - offset * 2, height: height - offset * 2 }
      const f = { displayWidth: width, displayHeight: height, bounds }
      for (const ratio of [0, 0.5, 0.999999]) {
        const p = toDeckPoint({ x: bounds.width * ratio, y: bounds.height * ratio }, f)
        const x = Math.round(p.x * (width - 1) / 999)
        const y = Math.round(p.y * (height - 1) / 999)
        assert.ok(x >= bounds.x && x < bounds.x + bounds.width)
        assert.ok(y >= bounds.y && y < bounds.y + bounds.height)
      }
    }
  }
  rejectsWith(() => toDeckPoint({ x: 0, y: 0 }, {
    displayWidth: 3000, displayHeight: 3000, bounds: { x: 1, y: 1, width: 1, height: 1 },
  }), 'OUT_OF_BOUNDS')
})

test('unresolved motion never becomes a tap or scroll', () => {
  for (const method of ['click', 'scroll']) {
    for (const option of [{ normalized: true }, { moveBy: true }]) {
      rejectsWith(() => mapInput(method, { ...option, x: 1, y: 2, windowId: 'win-1' }, frame), 'UNSUPPORTED_INPUT')
    }
  }
})
