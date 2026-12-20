/** DSH owns the object API, consent prompts, skill and screenshot coordinates.
 * Keep platform guidance short and limited to the Android provider's surface. */
const program = `Use the async cua objects. Check cua.getCapabilities(), then use cua.findApps(query) once.
Pass a single exact id string to cua.getApp(id). The host asks for consent and launches the app if needed. Do not follow selection with app.launch().
Read app.getWindows() once, select the authorized window with await app.getWindow(windowId), then read await win.getAccessibilityTree(). cua.getState() lists apps, not window contents.
Use win.click(id) or win.setValue(id, text) with the exact ID shown. For [@e92] use win.click("@e92"). Keep @ and remove only the brackets. An empty string clears the field.
If the tree is insufficient use win.getScreenshot(). Use the returned image pixels with win.click([x, y]) or win.scroll({x, y, deltaLinesX, deltaLinesY}). Use one axis at a time. Negative Y reveals content below, negative X reveals content to the right. The only key is win.pressKey("Back").`

const rules = `Control one authorized Android app on the secondary display. Only ordinary left taps are available. No modifiers, holds, system input, paste or arbitrary gestures.
Within one window a screenshot preserves the element tree. The same logical window follows navigation inside the app; a screenshot after a same-app window change retires the old tree references, so read the new tree before element input. Do not poll for a motionless screen. On ref_expired, observe once and locate a new unique target. Never guess old coordinates.
A dispatched action is not proof of success. You may chain an element action on the same target while the device can resolve it, but take a fresh observation after a page or layout change and before coordinate input. Stop once the result is clear. If the outcome is unknown, do not replay. If the target changes or a device is busy, stop.
If access is denied, cancelled or times out, stop and report. Never try another route or inspect the host. For phone_setup_required reason=not_connected ask the user to connect. For backend_not_ready, phone_screen_missing or retried_* the host already waited for startup. Only try a short read-only probe.`

export function getAndroidGuidance(kind, capabilities) {
  if (kind === 'standalone') return program + '\n' + rules
  if (kind === 'raw') {
    return 'Use only these CUA methods with object params: ' + capabilities.methods.join(', ') + '.\n' + rules
  }
  throw new RangeError('kind must be "raw" or "standalone"')
}
