import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getAndroidGuidance } from '../lib/cua/guidance.js'

const CAPABILITIES = {
  methods: [
    'getCapabilities', 'listApps', 'findApps', 'getApp', 'launchApp', 'listWindows',
    'getState', 'screenshot', 'click', 'scroll', 'setValue', 'pressKey',
  ],
}

function assertAuthorizationStopBoundary(guidance) {
  assert.match(guidance, /Before selecting an application, briefly tell the user that a confirmation card may appear\./)
  assert.match(guidance, /stop operating that application for the rest of this turn\./)
  assert.match(guidance, /Do not extend the time budget, request approval again, scan the app list, try other tools, or open the user-takeover \(handoff\) card automatically\./)
  assert.match(guidance, /An explicit denial \(`APP_ACCESS_DENIED`\) is final for this request: only report it and stop\./)
  assert.match(guidance, /`APP_ACCESS_TIMED_OUT`, `ASK_ABORTED`, or an outer program timeout/)
  assert.match(guidance, /say access is unconfirmed and wait for the user to explicitly ask you to continue\./)
  assert.match(guidance, /`APP_APPROVAL_UNAVAILABLE` and `APP_ACCESS_REVOKED` also end this application attempt: report the condition and stop\./)
  assert.match(guidance, /Do not turn incomplete application authorization into investigating the host, environment, configuration, source code, or alternative device-control methods unless the user explicitly asks for troubleshooting\./)
  assert.match(guidance, /When phone app authorization is not completed, stop the phone task immediately, tell the user access has not been granted, and wait for a new instruction\./)
  assert.match(guidance, /Do not retry, extend timeouts, inspect environment variables, search host source code, or try other control methods on your own; investigate only when the user explicitly asks to debug\./)
}

test('Android guidance stops phone tasks after an unfinished app approval', () => {
  for (const kind of ['standalone', 'raw']) {
    assertAuthorizationStopBoundary(getAndroidGuidance(kind, CAPABILITIES))
  }
})

test('standalone guidance separates PTC usage errors from expiry and approval waits', () => {
  const guidance = getAndroidGuidance('standalone', CAPABILITIES)
  assert.match(guidance, /Plain PTC API usage errors inside the program, such as treating a lower-level capability name from the methods list as a top-level cua function, may be corrected inside CUA; do not confuse them with stale snapshots, expiry, or a pending approval result\./)
  assert.doesNotMatch(guidance, /listWindows|Methods declared by/)
})

test('standalone guidance keeps the program object API without raw or handoff tools', () => {
  const guidance = getAndroidGuidance('standalone', CAPABILITIES)
  assert.match(guidance, /Use await cua\.findApps\(query\) then await cua\.getApp\(selector\)/)
  assert.match(guidance, /Check await app\.getWindows\(\) once before launching\./)
  assert.match(guidance, /Select the verified window with await app\.getWindow\(windowId\)\./)
  assert.match(guidance, /Prefer a unique, visible target in the latest tree/)
  assert.match(guidance, /Do not poll window sizes or inspect function source/)
  assert.match(guidance, /Use the exact ID in brackets, e\.g\. \[@e92\] means await win\.click\('@e92'\)\./)
  assert.doesNotMatch(guidance, /mcp__|listWindows|\bphone_(?:list_apps|launch_app|observe|tap|scroll|type_text|clear_text|back|list_elements|screenshot)\b/)
})

test('guidance explains returned manual control and bounded unreadable recovery', () => {
  const guidance = getAndroidGuidance('standalone', CAPABILITIES)
  assert.match(guidance, /manual_control_changed/)
  assert.match(guidance, /does not mean the user still holds control/)
  assert.match(guidance, /call app\.getWindows\(\) once/)
  assert.match(guidance, /never replay a dispatched action or request takeover again/)
  assert.match(guidance, /OBSERVATION_FAILED/)
  assert.match(guidance, /at most one fresh app\.getWindows\(\) and read/)
  assert.match(guidance, /Do not loop window listings/)
  assert.match(guidance, /or call launchApp as a refresh/)
  assert.doesNotMatch(guidance, /mcp__|\bphone_(?:list_apps|launch_app|observe|tap|scroll|type_text|clear_text|back|list_elements|screenshot)\b/)
})

test('raw guidance keeps the declared capability method list contract', () => {
  const guidance = getAndroidGuidance('raw', CAPABILITIES)
  assert.match(guidance, /Methods declared by this device: getCapabilities, listApps, findApps, getApp, launchApp, listWindows, getState, screenshot, click, scroll, setValue, pressKey\./)
  assert.doesNotMatch(guidance, /@e92|Plain PTC API usage errors/)
  assert.throws(() => getAndroidGuidance('other', CAPABILITIES), RangeError)
})
