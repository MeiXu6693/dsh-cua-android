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
    lines.push('This program runs against an Android device, not a desktop.')
  }
  lines.push(
    'Android differences: this provider controls one authorized app window on the secondary display. ' +
      'Use cua.getCapabilities() first and rely only on the methods it reports; unsupported desktop ' +
      'operations fail explicitly and must not be replaced with another tool.',
    'Use cua.getApp(selector) to select an app without launching it; app.launch() is only called after DSH consent. ' +
      'Use app.getWindows() and app.getWindow(windowId) to choose a verified window on the secondary display.',
    'Operate with the app and window objects: win.getAccessibilityTree(), win.getScreenshot(), win.click(...), ' +
      'win.scroll(...), win.setValue(...), and win.pressKey(...). Use the screenshot image pixels the model actually ' +
      'sees for coordinate input; the host converts them to the window. Element ids and setValue require the latest ' +
      'tree snapshot. After any action, rotation, window change, or user takeover, observe again instead of reusing ' +
      'an old element id, screenshot coordinate, or geometry.',
    'No hover, mouse buttons, keyboard modifiers, system input, paste, drag, or arbitrary gestures are ' +
      'supported. pressKey accepts only the Android key name Back, which may first dismiss the keyboard; ' +
      'observe again before deciding the next action.',
    'setValue replaces the entire verified editable field value; an empty string clears it. ' +
      'scroll accepts one axis at a time: negative Y reveals content below (direction down), ' +
      'negative X reveals content to the right. Diagonal scrolling is rejected.',
    'Actions report dispatched only; they do not prove the UI changed. Observe the page again to verify.',
  )
  if (methods) {
    lines.push(`Methods declared by this device: ${methods.join(', ')}.`)
  }
  return lines.join('\n')
}
