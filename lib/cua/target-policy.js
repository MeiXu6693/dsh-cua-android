// A preflight veto only. No caller can grant permission or supply device facts.
export const TARGET_MODES = Object.freeze(['windows', 'state', 'input'])
export const TARGET_ACTIONS = Object.freeze(['ELEMENT', 'COORDINATE', 'DOUBLE', 'SCROLL', 'SET_VALUE', 'BACK'])

export function classifyInput(method, params) {
  if (method === 'scroll') return 'SCROLL'
  if (method === 'setValue') return 'SET_VALUE'
  if (method === 'pressKey' && params.key === 'Back') return 'BACK'
  if (method !== 'click') return null
  if (params.clickCount === 2) return 'DOUBLE'
  return params.elementId === undefined ? 'COORDINATE' : 'ELEMENT'
}

export function mayRequest(basis, action) {
  if (!TARGET_ACTIONS.includes(action)) return false
  if (basis === 'FRESH') return true
  if (basis === 'AFTER_SCROLL') return action === 'SCROLL' || action === 'ELEMENT'
  return basis === 'AFTER_ELEMENT' && action === 'SCROLL'
}
