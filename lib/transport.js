/** Authenticated HTTP loopback transport for the Deck phone JSON-RPC MCP endpoint. */
import { request } from 'node:http'
import { createHmac, randomUUID } from 'node:crypto'

const SESSION_ID = /^[a-zA-Z0-9_-]{1,128}$/
const HOST_ID = /^[0-9a-f]{16,64}$/
const METHOD = /^[a-zA-Z][a-zA-Z0-9_./-]{0,127}$/
const TOOL_NAME = /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/
const FORBIDDEN_TOOL = /(^|_)(shell|exec|command|system)(_|$)/i
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const RPC_METHODS = new Set([
  'phone/capabilities', 'deck/claimTurn', 'deck/releaseTurn', 'tools/list', 'tools/call',
])
const PHONE_TOOLS = new Set([
  'phone_list_apps', 'phone_launch_app', 'phone_observe', 'phone_list_elements', 'phone_screenshot',
  'phone_tap', 'phone_scroll', 'phone_type_text', 'phone_clear_text', 'phone_back',
])
const RPC_TOOLS = new Set([...PHONE_TOOLS, 'hand_to_user'])
const CALL_ID = /^[A-Za-z0-9_.:-]{1,256}$/

function fail(code, message, cause) {
  const error = new Error(message)
  error.code = code
  if (cause !== undefined) error.cause = cause
  return error
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isAbortSignal(value) {
  return value && typeof value === 'object' &&
    typeof value.aborted === 'boolean' &&
    typeof value.addEventListener === 'function'
}

function safeIdentifier(value, fallback) {
  if (typeof value === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(value)) return value
  if (typeof value === 'number' && Number.isFinite(value)) return `RPC_${value}`
  return fallback
}

function parseEndpoint(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw fail('INVALID_ENDPOINT', 'A Deck MCP loopback URL is required')
  }
  let url
  try {
    url = new URL(value)
  } catch {
    throw fail('INVALID_ENDPOINT', 'Deck MCP URL is invalid')
  }
  if (url.protocol !== 'http:') {
    throw fail('INVALID_ENDPOINT', 'Deck MCP endpoint must use authenticated HTTP loopback')
  }
  if (url.username !== '' || url.password !== '') {
    throw fail('INVALID_ENDPOINT', 'Deck MCP URL must not embed credentials')
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw fail('INVALID_ENDPOINT', 'Deck MCP endpoint must be a loopback address')
  }
  if (url.pathname !== '/mcp' || url.search !== '' || url.hash !== '') {
    throw fail('INVALID_ENDPOINT', 'Deck MCP endpoint path must be /mcp')
  }
  return url
}

function positiveLimit(value, fallback) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value <= 0) {
    throw fail('INVALID_OPTIONS', 'Transport byte limits must be positive integers')
  }
  return value
}

function readOptions(options) {
  if (!isObject(options)) {
    throw fail('INVALID_OPTIONS', 'Transport options are required')
  }
  const url = parseEndpoint(options.url)
  if (typeof options.authorization !== 'string' || options.authorization.length === 0 ||
      /[\r\n\0]/.test(options.authorization)) {
    throw fail('INVALID_AUTH', 'Deck authorization is required')
  }
  const webHost = options.webHost !== undefined ? options.webHost : options.hostId
  if (typeof webHost !== 'string' || !HOST_ID.test(webHost)) {
    throw fail('INVALID_OPTIONS', 'A valid trusted host id is required for web session binding')
  }
  if (options.signingSecret !== undefined &&
      (typeof options.signingSecret !== 'string' || options.signingSecret.length === 0)) {
    throw fail('INVALID_OPTIONS', 'The signing secret must be a non-empty string')
  }
  if (options.timeoutMs !== undefined &&
      (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw fail('INVALID_OPTIONS', 'Transport timeout must be a positive number')
  }
  return {
    url,
    authorization: options.authorization,
    signingSecret: options.signingSecret === undefined ? options.authorization : options.signingSecret,
    webHost,
    maxRequestBytes: positiveLimit(options.maxRequestBytes, 1024 * 1024),
    maxResponseBytes: positiveLimit(options.maxResponseBytes, 16 * 1024 * 1024),
    cancelTimeoutMs: positiveLimit(options.cancelTimeoutMs, 2000),
    timeoutMs: options.timeoutMs === undefined ? 0 : options.timeoutMs,
  }
}

function validateBinding(binding, config) {
  if (!isObject(binding)) {
    throw fail('INVALID_BINDING', 'A trusted session binding is required')
  }
  const agent = binding.agent
  const session = isObject(agent) && isObject(agent.session) ? agent.session : null
  if (!session) {
    throw fail('INVALID_BINDING', 'The binding must carry a trusted Agent and session')
  }
  const sessionId = binding.sessionId !== undefined ? binding.sessionId : session.id
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId) ||
      (session.id !== undefined && session.id !== sessionId)) {
    throw fail('INVALID_BINDING', 'The binding session id is invalid')
  }
  const header = isObject(session.header) ? session.header : {}
  const origin = header.origin !== undefined ? header.origin : binding.origin
  if (origin === 'subagent') {
    throw fail('FORBIDDEN_ORIGIN', 'Subagent sessions cannot control the Android device')
  }
  if (binding.origin !== undefined && header.origin !== undefined && binding.origin !== header.origin) {
    throw fail('INVALID_BINDING', 'The binding origin conflicts with the trusted Agent session')
  }
  const hostId = binding.hostId !== undefined ? binding.hostId : config.webHost
  if (hostId !== config.webHost || typeof hostId !== 'string' || !HOST_ID.test(hostId)) {
    throw fail('INVALID_BINDING', 'The binding host id does not match the trusted host')
  }
  const cwd = header.cwd !== undefined ? header.cwd : binding.cwd
  if (typeof cwd !== 'string' || !cwd.startsWith('/') || /[\r\n\0]/.test(cwd)) {
    throw fail('INVALID_BINDING', 'The binding working directory must be an absolute path')
  }
  if (binding.cwd !== undefined && header.cwd !== undefined && binding.cwd !== header.cwd) {
    throw fail('INVALID_BINDING', 'The binding working directory conflicts with the trusted Agent session')
  }
  const toolScope = binding.toolScope === 'user' ? 'user' : 'automatic'
  return { sessionId, hostId, cwd, toolScope }
}

function buildHeaders(config, binding, body) {
  const scope = validateBinding(binding, config)
  const headers = {
    Authorization: config.authorization,
    'X-Deck-Session': `${scope.hostId}.${scope.sessionId}`,
    'X-Deck-Cwd': scope.cwd,
    'X-Deck-Tool-Scope': scope.toolScope,
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(body)),
    Connection: 'close',
  }
  headers['X-Deck-Signature'] = createHmac('sha256', config.signingSecret).update(body).digest('hex')
  return headers
}

function postRaw(config, headers, body, maxResponseBytes, signal) {
  return new Promise((resolve, reject) => {
    let settled = false
    let req
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (signal) signal.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(value)
    }
    const onAbort = () => {
      finish(fail('CANCELLED', 'Deck MCP request was cancelled'))
      if (req) req.destroy()
    }
    try {
      req = request({
        protocol: config.url.protocol,
        hostname: config.url.hostname,
        port: config.url.port || 80,
        path: config.url.pathname,
        method: 'POST',
        agent: false,
        timeout: 0,
        headers,
      }, response => {
        if (signal?.aborted) {
          response.resume()
          finish(fail('CANCELLED', 'Deck MCP request was cancelled'))
          return
        }
        const declared = response.headers['content-length']
        if (declared !== undefined) {
          const length = Number(declared)
          if (Number.isFinite(length) && length > maxResponseBytes) {
            finish(fail('RESPONSE_LIMIT', 'Deck MCP response exceeded the configured byte limit'))
            response.destroy()
            return
          }
        }
        const chunks = []
        let total = 0
        response.on('data', chunk => {
          if (settled) return
          total += chunk.length
          if (total > maxResponseBytes) {
            finish(fail('RESPONSE_LIMIT', 'Deck MCP response exceeded the configured byte limit'))
            response.destroy()
            return
          }
          chunks.push(chunk)
        })
        response.on('aborted', () => {
          finish(fail('NETWORK', 'Deck MCP response was interrupted'))
        })
        response.on('error', error => {
          finish(fail(signal?.aborted ? 'CANCELLED' : 'NETWORK', 'Deck MCP response failed', error))
        })
        response.on('end', () => {
          finish(null, {
            statusCode: response.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      })
    } catch (error) {
      finish(fail('NETWORK', 'Deck MCP request could not be started', error))
      return
    }
    req.on('error', error => {
      finish(fail(signal?.aborted ? 'CANCELLED' : 'NETWORK', 'Deck MCP request failed', error))
    })
    if (signal) {
      if (signal.aborted) {
        req.destroy()
        finish(fail('CANCELLED', 'Deck MCP request was cancelled'))
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      req.end(body)
    } catch (error) {
      finish(fail('NETWORK', 'Deck MCP request could not be sent', error))
    }
  })
}

function parseJsonReply(text, expectedId) {
  let decoded
  try {
    decoded = JSON.parse(text)
  } catch {
    throw fail('INVALID_RESPONSE', 'Deck MCP returned invalid JSON')
  }
  if (!isObject(decoded)) {
    throw fail('INVALID_RESPONSE', 'Deck MCP returned an invalid response object')
  }
  if (decoded.id !== expectedId) {
    throw fail('ID_MISMATCH', 'Deck MCP returned a mismatched request id')
  }
  if (decoded.error !== undefined) {
    const code = safeIdentifier(isObject(decoded.error) ? decoded.error.code : undefined, 'RPC_ERROR')
    throw fail(code, `Deck MCP request failed (${code})`)
  }
  if (!Object.hasOwn(decoded, 'result')) {
    throw fail('INVALID_RESPONSE', 'Deck MCP response has no result')
  }
  return decoded.result
}

const SETUP_REASON_MESSAGES = Object.freeze({
  not_connected: '手机助手尚未连接。请先完成手机控制连接（设置 › 手机操作），再重试。',
  backend_not_ready: '手机屏正在准备中。稍后只重试只读观察，不要重复启动应用或点击。',
  phone_screen_missing: '手机屏暂时没有可用窗口。稍后只重试只读观察，不要重复启动应用或点击。',
  retried_no_app_open: '手机屏尚未就绪。稍后只重试只读观察，不要重复启动应用或点击。',
  retried_disconnected: '手机连接恢复中。稍后只重试只读观察，不要重复启动应用或点击。',
  capability_unavailable: '手机控制通道尚未就绪。请先完成手机控制连接，再重试。',
  unknown: '手机控制尚未就绪。稍后只重试只读观察，不要重复启动应用或点击。',
})

function parseToolErrorPayload(result) {
  if (!Array.isArray(result.content)) return { code: 'MCP_TOOL_ERROR', reason: null }
  for (const item of result.content) {
    if (!isObject(item) || item.type !== 'text' || typeof item.text !== 'string') continue
    try {
      const parsed = JSON.parse(item.text)
      if (isObject(parsed)) {
        const code = safeIdentifier(parsed.error, null) || safeIdentifier(parsed.code, null)
        const reason = safeIdentifier(parsed.reason, null)
        if (code) return { code, reason }
      }
    } catch {
      // Tool error payloads are untrusted; never surface their text.
    }
  }
  return { code: 'MCP_TOOL_ERROR', reason: null }
}

function parseToolResult(result) {
  if (!isObject(result)) {
    throw fail('INVALID_TOOL_RESULT', 'Deck MCP tool call returned an invalid result')
  }
  if (result.isError === true) {
    const { code, reason } = parseToolErrorPayload(result)
    if (code === 'phone_setup_required') {
      const hint = reason !== null && Object.hasOwn(SETUP_REASON_MESSAGES, reason)
        ? SETUP_REASON_MESSAGES[reason]
        : SETUP_REASON_MESSAGES.unknown
      throw fail(code, hint)
    }
    throw fail(code, `Deck MCP tool call failed (${code})`)
  }
  if (!Array.isArray(result.content)) {
    throw fail('INVALID_TOOL_RESULT', 'Deck MCP tool call result has no content list')
  }
  const textParts = []
  const images = []
  for (const item of result.content) {
    if (!isObject(item)) continue
    if (item.type === 'text' && typeof item.text === 'string') {
      textParts.push(item.text)
    } else if (item.type === 'image' && typeof item.data === 'string' &&
        typeof item.mimeType === 'string' && item.data.length > 0) {
      images.push({ data: item.data, mimeType: item.mimeType })
    }
  }
  if (textParts.length === 0) {
    throw fail('INVALID_TOOL_RESULT', 'Deck MCP tool call result has no text content')
  }
  let content
  try {
    content = JSON.parse(textParts.join('\n'))
  } catch {
    throw fail('INVALID_TOOL_RESULT', 'Deck MCP tool call text content is not valid JSON')
  }
  if (!isObject(content)) {
    throw fail('INVALID_TOOL_RESULT', 'Deck MCP tool call text content must be a JSON object')
  }
  const structured = isObject(result.structuredContent) ? result.structuredContent : null
  const androidUse = structured && Object.hasOwn(structured, 'androidUse')
    ? structured.androidUse
    : undefined
  return { content, images, androidUse }
}

/**
 * Create the single authenticated network layer for the Android Deck MCP endpoint.
 * @param options - Loopback endpoint, authorization, trusted host and byte bounds.
 * @returns Transport with rpc, call, close and internal cancellation helpers.
 */
export function createDeckTransport(options) {
  let config
  try {
    config = readOptions(options)
  } catch (error) {
    throw error
  }
  const active = new Map()
  let closed = false
  let closePromise = null

  async function sendCancelled(requestId, binding) {
    const message = JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId },
    })
    const headers = buildHeaders(config, binding, message)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), config.cancelTimeoutMs)
    try {
      await postRaw(config, headers, message, 64 * 1024, controller.signal)
    } catch {
      // Cancellation notification is best effort and bounded.
    } finally {
      clearTimeout(timer)
    }
  }

  function abortEntry(entry, code) {
    if (entry.cancelPromise) return entry.cancelPromise
    entry.aborting = true
    entry.cancelPromise = (async () => {
      entry.abortController.abort()
      if (entry.sent) await sendCancelled(entry.id, entry.binding)
      entry.finalize(fail(code, code === 'CLOSED'
        ? 'Deck MCP transport is closed'
        : code === 'TIMEOUT'
          ? 'Deck MCP request timed out'
          : 'Deck MCP request was cancelled'))
    })()
    return entry.cancelPromise
  }

  function rpcInternal(method, params, binding, signal, fixedId) {
    if (closed) return Promise.reject(fail('CLOSED', 'Deck MCP transport is closed'))
    if (typeof method !== 'string' || !METHOD.test(method)) {
      return Promise.reject(fail('INVALID_REQUEST', 'A valid Deck MCP method is required'))
    }
    if (!RPC_METHODS.has(method)) {
      return Promise.reject(fail('UNSUPPORTED_METHOD', 'The requested Deck MCP method is not allowed'))
    }
    if (params !== undefined && !isObject(params)) {
      return Promise.reject(fail('INVALID_REQUEST', 'Deck MCP params must be an object'))
    }
    if (method === 'tools/call') {
      const tool = isObject(params) ? params.name : undefined
      if (typeof tool !== 'string' || !RPC_TOOLS.has(tool) || FORBIDDEN_TOOL.test(tool)) {
        return Promise.reject(fail('UNSUPPORTED_TOOL', 'The requested Deck tool is not allowed'))
      }
    }
    if (fixedId !== undefined) {
      if (method !== 'tools/call' || !isObject(params) || params.name !== 'hand_to_user' ||
          typeof fixedId !== 'string' || !CALL_ID.test(fixedId)) {
        return Promise.reject(fail('INVALID_REQUEST', 'A fixed request id is only valid for an authenticated handoff'))
      }
    }
    if (signal !== undefined && !isAbortSignal(signal)) {
      return Promise.reject(fail('INVALID_REQUEST', 'An AbortSignal is required for cancellation'))
    }
    if (signal?.aborted) {
      return Promise.reject(fail('CANCELLED', 'Deck MCP request was cancelled before dispatch'))
    }
    let headers
    let body
    const id = fixedId === undefined ? randomUUID() : fixedId
    try {
      body = JSON.stringify({ jsonrpc: '2.0', id, method, params: params === undefined ? {} : params })
      if (Buffer.byteLength(body) > config.maxRequestBytes) {
        return Promise.reject(fail('REQUEST_LIMIT', 'Deck MCP request exceeded the configured byte limit'))
      }
      headers = buildHeaders(config, binding, body)
    } catch (error) {
      return Promise.reject(error)
    }
    return new Promise((resolve, reject) => {
      let settled = false
      let resolveDone
      const done = new Promise(doneResolve => { resolveDone = doneResolve })
      const entry = {
        id,
        binding,
        abortController: new AbortController(),
        aborting: false,
        sent: false,
        cancelPromise: null,
        done,
        finalize(error, value) {
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          if (signal) signal.removeEventListener('abort', onSignalAbort)
          active.delete(id)
          resolveDone()
          if (error) reject(error)
          else resolve(value)
        },
      }
      const onSignalAbort = () => { void abortEntry(entry, 'CANCELLED') }
      let timer = null
      active.set(id, entry)
      if (signal) signal.addEventListener('abort', onSignalAbort, { once: true })
      if (config.timeoutMs > 0) {
        timer = setTimeout(() => { void abortEntry(entry, 'TIMEOUT') }, config.timeoutMs)
      }
      if (signal?.aborted) {
        entry.finalize(fail('CANCELLED', 'Deck MCP request was cancelled before dispatch'))
        return
      }
      entry.sent = true
      postRaw(config, headers, body, config.maxResponseBytes, entry.abortController.signal).then(
        reply => {
          if (entry.aborting) return
          try {
            if (reply.statusCode !== 200) {
              throw fail('HTTP_STATUS', `Deck MCP returned HTTP ${reply.statusCode}`)
            }
            const result = parseJsonReply(reply.body, id)
            entry.finalize(null, result)
          } catch (error) {
            entry.finalize(error)
          }
        },
        error => {
          if (entry.aborting) return
          entry.finalize(error)
        },
      )
    })
  }

  function rpc(method, params, binding, signal) {
    return rpcInternal(method, params, binding, signal, undefined)
  }

  function rpcWithId(method, params, binding, signal, fixedId) {
    return rpcInternal(method, params, binding, signal, fixedId)
  }

  function call(name, args, binding, signal) {
    if (closed) return Promise.reject(fail('CLOSED', 'Deck MCP transport is closed'))
    if (typeof name !== 'string' || !TOOL_NAME.test(name) || FORBIDDEN_TOOL.test(name) ||
        !PHONE_TOOLS.has(name)) {
      return Promise.reject(fail('UNSUPPORTED_TOOL', 'The requested Deck tool is not allowed'))
    }
    if (!isObject(args)) {
      return Promise.reject(fail('INVALID_ARGS', 'Deck tool arguments must be an object'))
    }
    if (signal !== undefined && !isAbortSignal(signal)) {
      return Promise.reject(fail('INVALID_REQUEST', 'An AbortSignal is required for cancellation'))
    }
    if (signal?.aborted) {
      return Promise.reject(fail('CANCELLED', 'Deck tool call was cancelled before dispatch'))
    }
    if (name === 'tools/list' || FORBIDDEN_TOOL.test(name)) {
      return Promise.reject(fail('UNSUPPORTED_TOOL', 'The requested Deck tool is not allowed'))
    }
    let params
    try {
      const cleanArgs = { ...args }
      delete cleanArgs._meta
      const meta = { callId: randomUUID(), androidUseVersion: 3 }
      if (binding && isObject(binding) && typeof binding.cuaApplicationId === 'string' &&
          /^[a-f0-9]{64}$/.test(binding.cuaApplicationId)) {
        meta.cuaApplicationId = binding.cuaApplicationId
      }
      const expected = binding && isObject(binding) && binding.androidUse !== undefined
        ? binding.androidUse
        : binding && isObject(binding) && binding.expectedAndroidUse !== undefined
          ? binding.expectedAndroidUse
          : binding && isObject(binding) && isObject(binding.meta) &&
              binding.meta.androidUse !== undefined
            ? binding.meta.androidUse
            : undefined
      if (expected !== undefined) {
        meta.androidUse = expected
        // A tree-preserving capture: only this signed, window-bound sidecar
        // request asks Deck to leave the accessibility tree untouched.
        if (name === 'phone_observe' && binding.captureOnly === true) meta.captureOnly = true
      }
      params = { name, arguments: cleanArgs, _meta: meta }
    } catch (error) {
      return Promise.reject(fail('INVALID_ARGS', 'Deck tool arguments are invalid', error))
    }
    return rpc('tools/call', params, binding, signal).then(parseToolResult)
  }

  function bindingIdentity(value) {
    if (!isObject(value)) return null
    const sessionId = value.sessionId !== undefined
      ? value.sessionId
      : isObject(value.agent) && isObject(value.agent.session) ? value.agent.session.id : undefined
    const hostId = value.hostId !== undefined ? value.hostId : config.webHost
    if (typeof sessionId !== 'string') return null
    return { sessionId, hostId }
  }

  function cancel(binding) {
    const pending = []
    const wanted = bindingIdentity(binding)
    for (const entry of active.values()) {
      const current = bindingIdentity(entry.binding)
      if (entry.binding === binding ||
          (wanted && current && wanted.sessionId === current.sessionId &&
            wanted.hostId === current.hostId)) {
        pending.push(abortEntry(entry, 'CANCELLED'))
      }
    }
    return Promise.allSettled(pending).then(() => undefined)
  }

  function close() {
    if (closePromise) return closePromise
    closed = true
    const pending = []
    for (const entry of active.values()) pending.push(abortEntry(entry, 'CLOSED'))
    closePromise = Promise.allSettled(pending).then(() => undefined)
    return closePromise
  }

  return { rpc, rpcWithId, call, close, cancel }
}
