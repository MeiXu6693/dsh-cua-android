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
    'Use await cua.findApps(query) then await cua.getApp(selector) with a single string ID, never a result object. ' +
      'Selection may already launch the app after consent. Check await app.getWindows() once before launching. ' +
      'Select the verified window with await app.getWindow(windowId).',
    'Before selecting an application, briefly tell the user that a confirmation card may appear. ' +
      'If the user does not answer, cancels, explicitly denies access, approval is unavailable, or the ' +
      'getApp wait hits an outer timeout or its result is uncertain, stop operating that application for ' +
      'the rest of this turn. Do not extend the time budget, request approval again, scan the app list, ' +
      'try other tools, or open the user-takeover (handoff) card automatically. An explicit denial ' +
      '(`APP_ACCESS_DENIED`) is final for this request: only report it and stop. After a timeout ' +
      '(`APP_ACCESS_TIMED_OUT`, `ASK_ABORTED`, or an outer program timeout) or an unknown result, say ' +
      'access is unconfirmed and wait for the user to explicitly ask you to continue. ' +
      '`APP_APPROVAL_UNAVAILABLE` and `APP_ACCESS_REVOKED` also end this application attempt: report ' +
      'the condition and stop.',
    'Do not turn incomplete application authorization into investigating the host, environment, ' +
      'configuration, source code, or alternative device-control methods unless the user explicitly ' +
      'asks for troubleshooting. When phone app authorization is not completed, stop the phone task ' +
      'immediately, tell the user access has not been granted, and wait for a new instruction. Do not ' +
      'retry, extend timeouts, inspect environment variables, search host source code, or try other ' +
      'control methods on your own; investigate only when the user explicitly asks to debug.',
      'Operate with the app and window objects: win.getAccessibilityTree(), win.getScreenshot(), win.click(...), ' +
      'win.scroll(...), win.setValue(...), and win.pressKey(...). Use the screenshot image pixels the model actually ' +
      'sees for coordinate input; the host converts them to the window. Element ids and setValue require the latest ' +
      'tree snapshot. After a rotation, window change, user takeover, or a returned stale/window error, observe ' +
      'again instead of reusing an old element id, screenshot coordinate, or geometry. For a verified unique ' +
      'target the host may allow a continued scroll or element click without a new model observation; never ' +
      'assume that permission from an old snapshot.',
    'No hover, mouse buttons, keyboard modifiers, system input, paste, drag, or arbitrary gestures are ' +
      'supported. pressKey accepts only the Android key name Back, which may first dismiss the keyboard; ' +
      'observe again before deciding the next action.',
    'setValue replaces the entire verified editable field value; an empty string clears it. ' +
      'scroll accepts one axis at a time: negative Y reveals content below (direction down), ' +
      'negative X reveals content to the right. Diagonal scrolling is rejected.',
    'Actions report dispatched only; they do not prove the UI changed. The host re-verifies each input and may ' +
      'allow continued actions only within the same verified target; after any stale, window, or uncertain result, ' +
      'observe again and never replay.',
  )
  if (kind === 'standalone') {
    lines.push(
      "Use the exact ID in brackets, e.g. [@e92] means await win.click('@e92'). Never strip @ or use invoke. " +
        'List windows before reading the tree. Prefer a tree alone. If both are needed, get the screenshot first, then the tree, and check the target again.',
      'Prefer a unique, visible target in the latest tree over guessing coordinates. If a floating widget ' +
        'obscures the target or the view is ambiguous, stop. Do not poll window sizes or inspect function source.',
      'Handle stale references inside the same program. On STALE_SNAPSHOT, STALE_REFERENCE or ref_expired, ' +
        'inspect the error and inspect(await win.getAccessibilityTree()) once. Do not replay input. ' +
        'On phone_screen_changed or WINDOW_MISMATCH discard the window, tree and pixels. ' +
        'Call await app.getWindows() once, read only the unique verified replacement in that app and inspect its tree. ' +
        'Stop if ambiguous, revoked or uncertain. Never retry an action after failed verification.',
      'If manual control was returned (manual_control_changed), control is back with the agent; this does not ' +
        'mean the user still holds control. Discard old element ids, screenshots and coordinates. If an authorized ' +
        'app handle is still available, call app.getWindows() once and read the unique verified replacement; ' +
        'otherwise rediscover the app with findApps/getApp. Observe again before input; never replay a dispatched ' +
        'action or request takeover again because of this error.',
      'If OBSERVATION_FAILED or an unreadable window persists after at most one fresh app.getWindows() and read, ' +
        'tell the user and stop. Do not loop window listings, inspect function source, or call launchApp as a refresh.',
      'Plain PTC API usage errors inside the program, such as treating a lower-level capability name ' +
        'from the methods list as a top-level cua function, may be corrected inside CUA; do not confuse ' +
        'them with stale snapshots, expiry, or a pending approval result.',
    )
  }
  if (kind === 'raw' && methods) {
    lines.push(`Methods declared by this device: ${methods.join(', ')}.`)
  }
  return lines.join('\n')
}
