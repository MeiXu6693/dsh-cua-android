import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TARGET_ACTIONS, classifyInput, mayRequest } from '../lib/cua/target-policy.js'
import { createTargetState } from '../lib/cua/target-state.js'

const scope = {
  session: 'session-a',
  turn: 'turn-1',
  appHandle: 'app-1',
  authorization: 'auth-1',
  package: 'com.example.app',
  user: 0,
  displayId: 2,
  displayInstance: 'instance-1',
  windowId: 'win-1',
  generation: 4,
}

function frame(snapshotId = 'snap-1') {
  return {
    snapshotId,
    windowId: 'win-1',
    generation: 4,
    displayId: 2,
    bounds: { x: 10, y: 20, width: 300, height: 400 },
    displayWidth: 1080,
    displayHeight: 1920,
    refs: new Map([['r1', '0x1']]),
    editable: new Map([['e1', true]]),
  }
}

test('target policy classifies every supported input and denies unsafe combinations', () => {
  assert.deepEqual(TARGET_ACTIONS, ['ELEMENT', 'COORDINATE', 'DOUBLE', 'SCROLL', 'SET_VALUE', 'BACK'])
  assert.equal(classifyInput('click', { elementId: 'e1' }), 'ELEMENT')
  assert.equal(classifyInput('click', { x: 1, y: 2 }), 'COORDINATE')
  assert.equal(classifyInput('click', { elementId: 'e1', clickCount: 2 }), 'DOUBLE')
  assert.equal(classifyInput('scroll', { direction: 'down' }), 'SCROLL')
  assert.equal(classifyInput('setValue', { elementId: 'e1', value: 'x' }), 'SET_VALUE')
  assert.equal(classifyInput('pressKey', { key: 'Back' }), 'BACK')
  assert.equal(classifyInput('pressKey', { key: 'ENTER' }), null)
  for (const action of TARGET_ACTIONS) assert.equal(mayRequest('FRESH', action), true)
  assert.equal(mayRequest('AFTER_SCROLL', 'SCROLL'), true)
  assert.equal(mayRequest('AFTER_SCROLL', 'ELEMENT'), true)
  assert.equal(mayRequest('AFTER_SCROLL', 'COORDINATE'), false)
  assert.equal(mayRequest('AFTER_SCROLL', 'SET_VALUE'), false)
  assert.equal(mayRequest('AFTER_ELEMENT', 'SCROLL'), true)
  assert.equal(mayRequest('AFTER_ELEMENT', 'ELEMENT'), false)
  assert.equal(mayRequest('NONE', 'BACK'), false)
  assert.equal(mayRequest('UNCERTAIN', 'SCROLL'), false)
  assert.equal(mayRequest('FRESH', 'UNKNOWN'), false)
})

test('target state stores only a read-only target description and follows device effects', () => {
  const state = createTargetState()
  state.observe(scope, frame())
  const description = state.beforeInput(scope, 'SCROLL')
  assert.equal(description.snapshotId, 'snap-1')
  assert.equal(description.refs.get('r1'), '0x1')
  assert.equal(Object.isFrozen(description), true)
  assert.throws(() => { description.windowId = 'win-2' }, TypeError)
  assert.throws(() => state.beforeInput(scope, 'SCROLL'), error => error.code === 'STALE_SNAPSHOT')

  state.afterInput(scope, 'SCROLL', 'CONFIRMED')
  assert.equal(state.beforeInput(scope, 'SCROLL').snapshotId, 'snap-1')
  state.afterInput(scope, 'SCROLL', 'CONFIRMED')
  assert.throws(() => state.beforeInput(scope, 'COORDINATE'), error => error.code === 'STALE_SNAPSHOT')
  assert.throws(() => state.beforeInput(scope, 'SET_VALUE'), error => error.code === 'STALE_SNAPSHOT')
  assert.equal(state.beforeInput(scope, 'ELEMENT').snapshotId, 'snap-1')

  state.afterInput(scope, 'ELEMENT', 'CONFIRMED')
  assert.equal(state.beforeInput(scope, 'SCROLL').snapshotId, 'snap-1')
  assert.throws(() => state.beforeInput(scope, 'ELEMENT'), error => error.code === 'STALE_SNAPSHOT')
})

test('unknown effects stop until a fresh observation and missing effects are unknown', () => {
  const state = createTargetState()
  state.observe(scope, frame())
  state.afterInput(scope, 'SCROLL', 'UNKNOWN')
  assert.throws(() => state.beforeInput(scope, 'SCROLL'), error => error.code === 'STALE_SNAPSHOT')

  state.observe(scope, frame('snap-2'))
  state.afterInput(scope, 'SCROLL', 'missing')
  assert.throws(() => state.beforeInput(scope, 'SCROLL'), error => error.code === 'STALE_SNAPSHOT')

  state.observe(scope, frame('snap-3'))
  state.afterInput(scope, 'SCROLL', 'NO_PROGRESS')
  assert.throws(() => state.beforeInput(scope, 'SCROLL'), error => error.code === 'STALE_SNAPSHOT')
})

test('scope changes invalidate inherited basis and failure counts stop repeated attempts', () => {
  const state = createTargetState()
  state.observe(scope, frame())
  assert.throws(() => state.beforeInput({ ...scope, windowId: 'win-2' }, 'SCROLL'), error => error.code === 'STALE_SNAPSHOT')
  assert.throws(() => state.beforeInput({ ...scope, turn: 'turn-2' }, 'SCROLL'), error => error.code === 'STALE_SNAPSHOT')
  assert.equal(state.recordFailure(scope, 'phone_screen_changed'), false)
  assert.equal(state.recordFailure(scope, 'phone_screen_changed'), true)
  assert.equal(state.recordFailure(scope, 'phone_screen_changed'), true)
  assert.equal(state.recordFailure({ ...scope, appHandle: 'new-handle' }, 'phone_screen_changed'), true)
  assert.equal(state.recordFailure(scope, 'phone_metadata_unavailable'), false)
  state.invalidate()
  assert.throws(() => state.beforeInput(scope, 'SCROLL'), error => error.code === 'NEEDS_OBSERVATION')
})

test('invalidate keeps the failure counter for the same target', () => {
  const state = createTargetState()
  state.observe(scope, frame())
  assert.equal(state.recordFailure(scope, 'phone_screen_changed'), false)
  state.invalidate()
  assert.equal(state.recordFailure(scope, 'phone_screen_changed'), true)
})

test('a successful observation resets the no-progress counter', () => {
  const state = createTargetState()
  state.observe(scope, frame())
  assert.equal(state.recordFailure(scope, 'phone_screen_changed'), false)
  state.observe(scope, frame('snap-2'))
  assert.equal(state.recordFailure(scope, 'phone_screen_changed'), false)
})
