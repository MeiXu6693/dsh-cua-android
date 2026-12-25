/** DSH owns the object API, consent prompts, skill and screenshot coordinates.
 * Keep platform guidance short and limited to the Android provider's surface. */
const program = `Use the async cua objects. Always use cua.getCapabilities() to confirm whether a specific API is available on the current platform; its reported capabilities take precedence over availability statements in these instructions. Then use cua.findApps(query) once.
Pass a single exact id string to cua.getApp(id). The host asks for consent and launches the app if needed. Do not follow selection with app.launch().
If app.getWindows() returns an empty list, the app has no usable window. If no input is uncertain, reselect it once with cua.getApp(id) and stop if it exits again. Never loop or replay input.
Read app.getWindows() once, select the authorized window with await app.getWindow(windowId), then read await win.getAccessibilityTree(). cua.getState() lists apps, not window contents.
Use win.click(id) or win.setValue(id, text) with the exact ID shown. For [@e92] use win.click("@e92"). Keep @ and remove only the brackets. An empty string clears the field.
If the tree is insufficient use win.getScreenshot(). Use the returned image pixels with win.click([x, y]) or win.scroll({x, y, deltaLinesX, deltaLinesY}). Use one axis at a time. Negative Y reveals content below, negative X reveals content to the right. The only key is win.pressKey("Back").`

const rules = `Control one authorized Android app on the display selected by the user in Deck. Only ordinary left taps are available. No modifiers, holds, paste or arbitrary gestures. Explicit system input is available only when the host policy allows it.
Within one window a screenshot preserves the element tree. The same logical window follows navigation inside the app; a screenshot after a same-app window change retires the old tree references, so read the new tree before element input. Do not poll for a motionless screen. On ref_expired, observe once and locate a new unique target. Never guess old coordinates.
A dispatched action is not proof of success. You may chain an element action on the same target while the device can resolve it, but take a fresh observation after a page or layout change and before coordinate input. Stop once the result is clear. If the outcome is unknown, do not replay. If the target changes or a device is busy, stop.
If access is denied, cancelled or times out, stop and report. Never try another route or inspect the host. If application access is denied or revoked, stop using that application until the user explicitly permits another request, and never bypass the refusal or switch tools to avoid it. For setup or connection problems, follow the error message and ask the user to complete setup before retrying; do not repeat app launches or clicks in a loop.
Follow the error message: it states whether the action executed and whether to observe, wait, stop or hand off. If a phone tool refuses with approval_unavailable, confirmation_required, confirmation_mismatch, confirmation_declined, guard_stopped, guard_warning, own_app or target_unresolved, the action was NOT executed: do not retry it through another CUA route, and for a payment/order hand off with hand_to_user(reason="payment") or stop and report. For phone_in_use_by_other_session, phone_permission_denied, phone_permission_changed or phone_recovery_needs_user, stop and tell the user; do not retry or use another tool to bypass. For phone_execution_unconfirmed, phone_screen_changed, phone_target_changed, phone_ref_expired, phone_metadata_unavailable or phone_app_not_ready, read fresh window state before any retry and never replay uncertain input; on ref_expired or phone_ref_expired, read the window tree again and use fresh element ids or a fresh screenshot.`

export function getAndroidGuidance(kind, capabilities) {
  if (kind === 'standalone') return program + '\n' + rules
  if (kind === 'raw') {
    return 'Use only these CUA methods with object params: ' + capabilities.methods.join(', ') + '.\n' + rules
  }
  throw new RangeError('kind must be "raw" or "standalone"')
}
