import assert from 'node:assert/strict'
import { test } from 'node:test'
import { connectCua } from '@deepseek-ai/dsh-cua/bridge'
import { getAndroidGuidance } from '../lib/cua/guidance.js'
import { CAPABILITIES } from '../lib/cua/provider.js'

test('each suggested program method exists on the corresponding upstream object', async () => {
  const cua = connectCua(() => async ({ method }) => {
    if (method === 'getCapabilities') return {
      ...CAPABILITIES, permissions: { accessibility: true, screenRecording: true }, sessionLocked: false,
    }
    assert.equal(method, 'getApp')
    return { appHandle: 'probe', name: 'Probe', running: true }
  })
  const app = await cua.getApp('probe')
  const win = await app.getWindow('authorized')
  const text = getAndroidGuidance('standalone', CAPABILITIES)
  const objects = { cua, app, win }
  const names = new Set()
  for (const [, owner, method] of text.matchAll(/\b(cua|app|win)\.(\w+)\(/g)) {
    names.add(method)
    assert.equal(typeof objects[owner][method], 'function', owner + '.' + method)
  }
  for (const method of ['getApp', 'getWindow', 'getAccessibilityTree', 'getScreenshot', 'click']) {
    assert.ok(names.has(method), method)
  }
  assert.doesNotMatch(text, /\bcua\.(listWindows|launchApp|click|screenshot)\(/)
  assert.throws(() => getAndroidGuidance('other', CAPABILITIES), RangeError)
})

test('the initial raw prompt only offers discovery before the turn is known', () => {
  const raw = getAndroidGuidance('raw', { methods: ['getCapabilities'] })
  assert.match(raw, /getCapabilities first/)
  assert.doesNotMatch(raw, /launchApp|listWindows|setValue|typeText|pressKey/)
})

test('raw guidance is scoped to the declared methods, with the same Android safety rules', () => {
  const raw = getAndroidGuidance('raw', CAPABILITIES)
  const program = getAndroidGuidance('standalone', CAPABILITIES)
  assert.ok(raw.includes(CAPABILITIES.methods.join(', ')))
  assert.ok(!program.includes(CAPABILITIES.methods.join(', ')))
  for (const text of [raw, program]) {
    assert.match(text, /do not replay/i)
    assert.match(text, /denied.*stop/i)
    assert.match(text, /ref_expired/)
    assert.match(text, /navigate back to the requested page/)
    assert.doesNotMatch(text, /stop[^.]*changed target|stop if a required method is missing/i)
  }
})
