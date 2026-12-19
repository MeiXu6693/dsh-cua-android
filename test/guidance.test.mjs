import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getAndroidGuidance } from '../lib/cua/guidance.js'

const capabilities = { methods: ['getCapabilities', 'listWindows', 'getState', 'click', 'invoke', 'typeText'] }

test('standalone guidance lists executable object methods and not the raw protocol method list', () => {
  const text = getAndroidGuidance('standalone', capabilities)
  assert.match(text, /cua\.getCapabilities\(\)/)
  assert.match(text, /cua\.findApps\(query: string \| null\)/)
  assert.match(text, /cua\.getApp\(selector: string\)/)
  assert.match(text, /app\.getWindows\(\)/)
  assert.match(text, /app\.getWindow\(windowId: string\)/)
  assert.match(text, /win\.getAccessibilityTree\(\)/)
  assert.match(text, /win\.getScreenshot\(\)/)
  assert.match(text, /win\.click\(target, options\?\)/)
  assert.match(text, /win\.setValue\(elementId: string, value: string\)/)
  assert.match(text, /There is no cua\.listWindows, cua\.click, cua\.screenshot or cua\.launchApp/)
  assert.doesNotMatch(text, /Methods declared by this device:/)
  assert.throws(() => getAndroidGuidance('other', capabilities), /kind must be/)
})

test('standalone guidance explains selectors, opaque ids, observation order and recovery', () => {
  const text = getAndroidGuidance('standalone', capabilities)
  assert.match(text, /Selectors are strings, never objects/)
  assert.match(text, /\[@e92\].*win\.click\("@e92"\)/)
  assert.match(text, /keep the @ prefix/)
  assert.match(text, /Never pass e92 or \[@e92\]/)
  assert.match(text, /never use Bash or shell commands to read host or plugin source files/)
  assert.match(text, /win\.getScreenshot\(\) and win\.getAccessibilityTree\(\) in either order/)
  assert.match(text, /A screenshot does not invalidate the tree or element ids/)
  assert.match(text, /Element ids are resolved against the current screen when acted on/)
  assert.match(text, /Dynamic screens are normal/)
  assert.match(text, /dispatched=true is not proof/)
  assert.match(text, /do not resend it/)
  assert.match(text, /phone_setup_required reason=not_connected/)
  assert.match(text, /only a short read-only probe/)
  assert.match(text, /0-999 tap grid, not screenshot pixels/)
})

test('raw guidance keeps the declared platform method list while using the same Android rules', () => {
  const text = getAndroidGuidance('raw', capabilities)
  assert.match(text, /Methods declared by this device: getCapabilities, listWindows/)
  assert.match(text, /Never use Bash or shell commands/)
})
