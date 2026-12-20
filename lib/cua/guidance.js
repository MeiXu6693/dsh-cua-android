/** Android-specific differences from the shared CUA operation catalog. */

function methodList(capabilities) {
  let value = capabilities
  if (capabilities && typeof capabilities === 'object' && !Array.isArray(capabilities)) {
    if (Array.isArray(capabilities.methods)) value = capabilities.methods
    else if (capabilities.methods instanceof Set) value = [...capabilities.methods]
    else if (Array.isArray(capabilities.supportedMethods)) value = capabilities.supportedMethods
    else value = null
  } else if (capabilities instanceof Set) {
    value = [...capabilities]
  }
  if (!Array.isArray(value)) return null
  const names = value.filter(item => typeof item === 'string' && item.length > 0)
  return names.length > 0 ? [...new Set(names)] : null
}

/** Return concise Android guidance for the given CUA guidance kind and capability manifest. */
export function getAndroidGuidance(kind, capabilities) {
  if (kind !== 'raw' && kind !== 'standalone') {
    throw new RangeError('kind must be "raw" or "standalone"')
  }
  const methods = methodList(capabilities)
  const lines = []
  if (kind === 'standalone') {
    lines.push(
      'This program runs against an Android device, not a desktop. Use only the executable JavaScript object API below.',
      'cua object: cua.getCapabilities(), cua.listApps(), cua.findApps(query: string | null), cua.getState(), cua.getApp(selector: string) -> app. ' +
        'Prefer findApps once (or cua.getState only when enumeration is truly needed) over repeatedly listing all apps. ' +
        'There is no cua.listWindows, cua.click, cua.screenshot or cua.launchApp; those operations belong to the returned objects.',
      'app object: app.appHandle (opaque string), app.launch(), app.getWindows(), app.getWindow(windowId: string) -> win. ' +
        'Selectors are strings, never objects: pass an application id/name/package string to cua.getApp and a windowId string from win.windowId / app.getWindows to app.getWindow.',
      'win object: win.windowId, win.getAccessibilityTree(), win.getScreenshot(), win.click(target, options?), win.scroll(options), ' +
        'win.setValue(elementId: string, value: string), win.pressKey(key). ' +
        'click accepts an element id string or [x, y] pixel coordinates; scroll uses {x, y, deltaLinesX, deltaLinesY}; pressKey accepts only Back. ' +
        'Unsupported methods such as invoke, listActions, performAction, drag, typeText, paste, selectText, mouseMove or sendKeyEvent must not be called.',
      'Element ids are opaque stable identities shown in the accessibility tree. A tree line such as [@e92] Button "Close" is used as win.click("@e92"): ' +
        'remove only the outer square brackets and keep the @ prefix and every character of the id. Never pass e92 or [@e92]; ' +
        'an id stays usable across dynamic redraws while that element still exists, and is resolved against the current screen at action time.',
      'Observation order and validity: if you need both a screenshot and the tree, take win.getScreenshot() and win.getAccessibilityTree() in either order. ' +
        'A screenshot does not invalidate the tree or element ids; both refer to the same authorized app target. ' +
        'Deck element centers are on a 0-999 grid, but click/scroll coordinates you pass are pixels of the model-visible screenshot; the host converts them.',
      'Inspect only the relevant tree lines. Request a screenshot only when the tree is insufficient or an icon/state cannot be determined reliably.',
      'app.getWindows() is only an optional diagnostic and is not required before getState or input: the provider automatically binds the authorized app current window, even if Android replaced its window during navigation. ' +
        'Once text or a screenshot already proves the result, stop instead of reading again; only add one more read-only observation when the result is genuinely ambiguous.',
      'Actions report dispatched only when the request was sent; dispatched=true is not proof that the UI changed or the business action succeeded. ' +
        'Observe the current window again and verify the page state before finishing. If a launch or click result is uncertain or unconfirmed, do not resend it; observe and report or stop.',
      'Dynamic screens are normal: animations, carousels, clocks and countdowns do not invalidate the window or a stable element id. ' +
        'A screenshot or tree read does not expire an element id by itself.',
      'Recovery by error: if an element id is reported gone/ambiguous or ref_expired, call win.getAccessibilityTree() once and use the fresh tree; do not replay the failed input or guess a coordinate. ' +
        'For phone_app_not_ready or phone_metadata_unavailable, wait briefly and call getState() once; call app.launch() once only if the app is not open. ' +
        'Do not call app.getWindows() in a loop. For phone_target_changed or phone_screen_changed, observe once to confirm the authorized app is still foreground; ' +
        'never widen authorization, pick an arbitrary window, auto re-click, or switch apps. Stop and report if the target remains unclear.',
      'Preparation status: phone_setup_required reason=not_connected asks the user to finish the phone connection; backend_not_ready/phone_screen_missing/retried_* mean the phone is still preparing, ' +
        'so only a short read-only probe is appropriate. Do not repeat launch or click after an unknown result.',
      'Use only these documented methods and cua.getCapabilities(); never use Bash or shell commands to read host or plugin source files to discover the API.',
    )
  }
  lines.push(
    'Android differences: this provider controls one authorized app window on the secondary display. ' +
      'Use cua.getCapabilities() first and rely only on the methods it reports; unsupported desktop ' +
      'operations fail explicitly and must not be replaced with another tool.',
    'Use cua.getApp(selector) to select an app without launching it; app.launch() is only called after DSH consent. ' +
      'If the app is not open, call app.launch() once; after launch call getState() rather than repeatedly calling app.getWindows(). ' +
      'The app window is bound automatically on the secondary display; app.getWindows()/windowId remain only optional diagnostics and a logical window handle.',
    'Selectors and window ids are strings. Never pass an application object or window object back to getApp/getWindow. ' +
      'A tree line such as [@e92] is addressed as "@e92": remove only the outer brackets and preserve the complete opaque id.',
    'Operate with the app and window objects: win.getAccessibilityTree(), win.getScreenshot(), win.click(...), ' +
      'win.scroll(...), win.setValue(...), and win.pressKey(...). Use the screenshot image pixels the model actually ' +
      'sees for coordinate input; the host converts them to the window. Screenshots and trees share the same target; ' +
      'a screenshot never invalidates the tree. Element ids are resolved against the current screen when acted on. ' +
      'After rotation or user takeover, observe again instead of reusing an old coordinate or geometry.',
    'Dynamic screens are normal: animations, carousels, clocks and countdowns may change during a read and do not invalidate the window or the returned tree. ' +
      'Do not wait for the whole screen to stop changing.',
    'On STALE_SNAPSHOT, STALE_REFERENCE, ref_expired or phone_ref_expired, read the current tree once and use its fresh @e ids; do not replay the failed input or guess a coordinate. ' +
      'On phone_screen_changed or phone_target_changed, observe once to confirm the authorized app is still foreground. Never pick an arbitrary window, automatically re-click, widen authorization, or switch apps; stop and report if the target is unclear.',
    'No hover, mouse buttons, keyboard modifiers, system input, paste, drag, or arbitrary gestures are ' +
      'supported. pressKey accepts only the Android key name Back, which may first dismiss the keyboard; ' +
      'observe again before deciding the next action.',
    'Inspect only the relevant tree lines; add a screenshot only for an anomaly or an icon/state you cannot determine from the tree.',
    'Stop when the observed text or screenshot already proves the result; make another read-only observation only when it is genuinely ambiguous. Do not repeatedly call app.getWindows().',
    'setValue replaces the entire verified editable field value; an empty string clears it. ' +
      'scroll accepts one axis at a time: negative Y reveals content below (direction down), ' +
      'negative X reveals content to the right. Diagonal scrolling is rejected.',
    'Actions report dispatched only; they do not prove the UI changed. Observe the page again to verify. ' +
      'After an unknown or unconfirmed launch/click result, do not resend it. ' +
      'phone_setup_required reason=not_connected asks the user to connect; backend_not_ready/phone_screen_missing/retried_* mean the app already waited for startup and the phone is still preparing, ' +
      'so only a short read-only probe is appropriate. Never use Bash or shell commands to look up the host API in source files.',
    'Tree elements may include clickable, editable, focused, checked, selected, disabled/enabled flags and an ' +
      'actionableParent reference when a non-clickable child can be activated through a clickable ancestor. ' +
      'Deck element center/size values use the 0-999 tap grid, not screenshot pixels.',
  )
  if (kind === 'raw' && methods) {
    lines.push(`Methods declared by this device: ${methods.join(', ')}.`)
  }
  return lines.join('\n')
}
