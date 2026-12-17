/** In-process NativeChannel: bounded strict JSONL requests over Node streams. */
import { PassThrough } from 'node:stream'

const METHOD = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/
const ERROR_CODE = /^[A-Za-z0-9_.-]{1,80}$/

function fail(code, message, cause) {
  const error = new Error(message)
  error.code = code
  if (cause !== undefined) error.cause = cause
  return error
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function positiveLimit(value, fallback, name) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(`NativeChannel ${name} must be a positive integer`)
  }
  return value
}

function normalizeError(error) {
  if (isObject(error)) {
    const code = typeof error.code === 'string' && ERROR_CODE.test(error.code)
      ? error.code
      : 'NATIVE_ERROR'
    let message = typeof error.message === 'string' && error.message.length > 0
      ? error.message
      : 'Native operation failed'
    message = message.replace(/[\r\n\t]+/g, ' ').slice(0, 500)
    return { code, message }
  }
  return { code: 'NATIVE_ERROR', message: 'Native operation failed' }
}

function writeFrame(stream, frame, maxBytes) {
  let line
  try {
    line = JSON.stringify(frame) + '\n'
  } catch {
    line = JSON.stringify({
      id: frame.id,
      error: { code: 'NATIVE_ENCODE', message: 'Native result could not be serialized' },
    }) + '\n'
  }
  const bytes = Buffer.byteLength(line)
  if (bytes > maxBytes) {
    const errorLine = JSON.stringify({
      id: frame.id,
      error: { code: 'NATIVE_RESPONSE_LIMIT', message: 'Native response exceeded the configured byte limit' },
    }) + '\n'
    if (!stream.destroyed && !stream.writableEnded) stream.write(errorLine)
    return false
  }
  if (!stream.destroyed && !stream.writableEnded) stream.write(line)
  return true
}

/**
 * Create one Agent's bounded NativeChannel backed by in-process streams.
 * @param binding - Trusted Agent/session binding owned by this connection.
 * @param dispatch - Handler receiving (binding, {id, method, params}, signal).
 * @param limits - Request/response byte bounds.
 * @returns NativeChannel with stdin, stdout, done, close and waitForClose.
 */
export function createNativeChannel(binding, dispatch, limits) {
  if (!isObject(binding)) throw new TypeError('NativeChannel requires a trusted binding object')
  if (typeof dispatch !== 'function') throw new TypeError('NativeChannel requires a dispatch function')
  if (limits !== undefined && !isObject(limits)) throw new TypeError('NativeChannel limits must be an object')
  const config = limits || {}
  const maxRequestBytes = positiveLimit(
    config.maxLineBytes !== undefined ? config.maxLineBytes : config.maxRequestBytes,
    1024 * 1024,
    'request byte limit',
  )
  const maxResponseBytes = positiveLimit(config.maxResponseBytes, 16 * 1024 * 1024, 'response byte limit')

  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const controllers = new Set()
  const dispatches = new Set()
  let active = null
  let buffered = Buffer.alloc(0)
  let closed = false
  let closing = false
  let failure = null
  let resolveDone
  let rejectDone
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })
  done.catch(() => {})
  let closePromise = null

  function abortAll() {
    for (const controller of controllers) {
      try { controller.abort(fail('NATIVE_CANCELLED', 'Native operation cancelled')) } catch {}
    }
  }

  function stopStreams() {
    if (!stdin.destroyed) stdin.destroy()
    if (!stdout.destroyed && !stdout.writableEnded) stdout.end()
  }

  function failChannel(error) {
    if (failure || closed) return
    failure = error
    closed = true
    abortAll()
    for (const controller of controllers) controllers.delete(controller)
    stopStreams()
    rejectDone(error)
  }

  function writeReply(frame) {
    if (failure || closed) return
    const ok = writeFrame(stdout, frame, maxResponseBytes)
    if (!ok) {
      failChannel(fail('NATIVE_RESPONSE_LIMIT', 'Native response exceeded the configured byte limit'))
    }
  }

  function sendError(id, error) {
    writeReply({ id, error: normalizeError(error) })
  }

  function clearActive(entry) {
    if (active === entry) active = null
  }

  function handleRequest(frame) {
    if (typeof frame.id !== 'string' || frame.id.length === 0 || frame.id.length > 256) {
      failChannel(fail('NATIVE_PROTOCOL', 'Native request has an invalid id'))
      return
    }
    if (typeof frame.method !== 'string' || !METHOD.test(frame.method)) {
      failChannel(fail('NATIVE_PROTOCOL', 'Native request has an invalid method'))
      return
    }
    if (frame.params !== undefined && !isObject(frame.params)) {
      failChannel(fail('NATIVE_PROTOCOL', 'Native request params must be an object'))
      return
    }
    if (active) {
      sendError(frame.id, fail('NATIVE_BUSY', 'Another native operation is already in flight'))
      return
    }
    const controller = new AbortController()
    controllers.add(controller)
    const entry = {
      id: frame.id,
      controller,
      settled: false,
    }
    active = entry
    const request = {
      id: frame.id,
      method: frame.method,
      params: frame.params === undefined ? {} : frame.params,
    }
    let result
    try {
      result = dispatch(binding, request, controller.signal)
    } catch (error) {
      result = Promise.reject(error)
    }
    const settled = Promise.resolve(result).then(value => {
      controllers.delete(controller)
      if (entry.settled || closed) return
      entry.settled = true
      clearActive(entry)
      writeReply({ id: entry.id, result: value === undefined ? null : value })
    }, error => {
      controllers.delete(controller)
      if (entry.settled || closed) return
      entry.settled = true
      clearActive(entry)
      sendError(entry.id, error)
    })
    dispatches.add(settled)
    settled.finally(() => { dispatches.delete(settled) })
  }

  function handleCancel(frame) {
    if (typeof frame.id !== 'string' || frame.id.length === 0) {
      failChannel(fail('NATIVE_PROTOCOL', 'Cancel frame has an invalid id'))
      return
    }
    if (!active || active.id !== frame.id) return
    const entry = active
    entry.settled = true
    clearActive(entry)
    controllers.delete(entry.controller)
    try { entry.controller.abort(fail('NATIVE_CANCELLED', 'Native operation cancelled')) } catch {}
    sendError(entry.id, fail('NATIVE_CANCELLED', 'Native operation cancelled'))
  }

  function handleFrame(frame) {
    if (!isObject(frame)) {
      failChannel(fail('NATIVE_PROTOCOL', 'Native frame must be a JSON object'))
      return
    }
    if (frame.type !== undefined) {
      if (frame.type === 'cancel') {
        handleCancel(frame)
      } else {
        failChannel(fail('NATIVE_PROTOCOL', 'Unsupported native control frame'))
      }
      return
    }
    if (frame.prepare !== undefined && typeof frame.prepare !== 'boolean') {
      failChannel(fail('NATIVE_PROTOCOL', 'Native request prepare flag must be boolean'))
      return
    }
    handleRequest(frame)
  }

  function consumeLine(lineBytes) {
    if (lineBytes.length === 0) {
      failChannel(fail('NATIVE_PROTOCOL', 'Native JSONL frame is empty'))
      return
    }
    let text
    try {
      text = decoder.decode(lineBytes)
    } catch {
      failChannel(fail('NATIVE_PROTOCOL', 'Native JSONL frame is not valid UTF-8'))
      return
    }
    let frame
    try {
      frame = JSON.parse(text)
    } catch {
      failChannel(fail('NATIVE_PROTOCOL', 'Native JSONL frame is not valid JSON'))
      return
    }
    handleFrame(frame)
  }

  const onData = chunk => {
    if (failure || closed || closing) return
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (buffered.length === 0) {
      buffered = bytes
    } else {
      buffered = Buffer.concat([buffered, bytes])
    }
    while (!failure && !closed) {
      const newline = buffered.indexOf(10)
      if (newline < 0) {
        if (buffered.length > maxRequestBytes) {
          failChannel(fail('NATIVE_REQUEST_LIMIT', 'Native request exceeded the configured byte limit'))
        }
        return
      }
      if (newline > maxRequestBytes) {
        failChannel(fail('NATIVE_REQUEST_LIMIT', 'Native request exceeded the configured byte limit'))
        return
      }
      const line = buffered.subarray(0, newline)
      buffered = buffered.subarray(newline + 1)
      consumeLine(line)
    }
  }
  stdin.on('data', onData)
  stdin.on('error', error => {
    if (!closing && !failure) failChannel(fail('NATIVE_IO', 'Native input stream failed', error))
  })
  stdout.on('error', () => {})

  function close() {
    if (closePromise) return closePromise
    closing = true
    closed = true
    if (!failure) {
      if (active) {
        active.settled = true
        clearActive(active)
      }
      abortAll()
      for (const controller of controllers) controllers.delete(controller)
      closePromise = (async () => {
        await Promise.allSettled([...dispatches])
        stopStreams()
        await new Promise(resolve => setImmediate(resolve))
        resolveDone()
      })()
    } else {
      closePromise = Promise.resolve()
    }
    return closePromise
  }

  function waitForClose() {
    if (failure) return Promise.reject(failure)
    if (!closed) return Promise.resolve()
    return done
  }

  return { stdin, stdout, done, close, waitForClose }
}
