/** The host owns the object API, consent, skill and screenshot coordinates. */
const program = `Use await cua.getCapabilities() first. Its methods describe this turn. Stop if a required method is missing. With findApps use await cua.findApps(query) once. With getApp pass one exact id to await cua.getApp(id). The host handles consent and launch. Never follow selection with app.launch().
With listWindows use const [w] = await app.getWindows(). If w is missing after approval or handback, and activate is available, explain the focus change and use await app.activate() once. Read the window again. If still absent, stop and ask the user. Otherwise use const win = await app.getWindow(w.windowId). For getState read await win.getAccessibilityTree(). cua.getState() only lists apps. For screenshot use await win.getScreenshot() only if the tree is insufficient.
Use only advertised inputs. For [@e92] keep the @ and remove the brackets. await win.click("@e92") taps. Prefer await win.invoke(id) on a clickable control when available, using its clickable ancestor ID for child labels. This runs the default control action without a touch. Use win.listActions(id) only for unclear controls. No default action returns dispatched:false. Only if the device says the target requires system input and confirms nothing was sent, refresh the tree once and use the verified ID with win.click(id, {useSystemInput:true}). Respect DSH approval. Never guess a point or retry after denial or timeout. await win.setValue(id, text) replaces the field, "" clears it. await win.typeText(text) inserts once at the current verified selection. Read back before submitting. Use only keys in (await cua.getCapabilities()).supportedKeys. Some turns support only await win.pressKey("Back"). Enter may submit.
Use image pixels with win.click([x, y]) or win.scroll({x, y, deltaLinesX, deltaLinesY}). Use one axis. Negative Y reveals content below and negative X reveals content to the right.`

const rules = `Control only the authorized Android app on the user-selected display. Ordinary left taps only. No modifiers, holds, paste or arbitrary gestures. Follow host system input policy. systemInput is a host policy flag. Only methods and supportedKeys describe the current phone. Reading a window does not imply input access. Stop on phone_setup_required and relay the device message.
Window enumeration only locates the window. Observe before input, after navigation and before each coordinate or keyboard action. A screenshot preserves references only within the same window. After approval, on NEEDS_OBSERVATION or SYSTEM_INPUT_APPROVED read the current window and verify what remains. On ref_expired or phone_ref_expired read the tree once and locate the unique target again. Never guess IDs or coordinates. Do not poll or loop.
Dispatch does not prove success. Check the outcome. Do not replay uncertain actions. Stop on cancellation, timeout, busy device, changed target or denied access. Never bypass a refusal or inspect the host. Follow the device instruction for lost access or manual control. For payment, orders, protected UI or required confirmation, stop and hand off to the user if available. Only request denied access again with explicit user permission.`

export function getAndroidGuidance(kind, capabilities) {
  if (kind === 'standalone') return program + '\n' + rules
  if (kind === 'raw') {
    const methods = capabilities.methods
    const available = methods.length > 1 ? ' Current methods: ' + methods.join(', ') + '.' : ''
    return 'Call getCapabilities first. Only use methods returned for this turn with object params. Stop if a required method is missing.' +
      available + (methods.includes('pressKey') ? ' Use only keys listed in supportedKeys.' : '') + '\n' + rules
  }
  throw new RangeError('kind must be "raw" or "standalone"')
}
