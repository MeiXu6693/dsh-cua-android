/** Per-Agent context binding and single-turn Deck phone ownership lease management. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'

const SESSION_ID = /^[a-zA-Z0-9_-]{1,128}$/
const HOST_ID = /^[0-9a-f]{16,64}$/
const TRANSIENT_CLAIM_ERRORS = new Set([
  'CLAIM_TIMEOUT', 'PHONE_NOT_CONNECTED', 'CLOSED', 'BUSY', 'phone_connection_lost',
])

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

function safeCode(value, fallback) {
  if (typeof value === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(value)) return value
  return fallback
}

function claimError(result) {
  let code = 'CLAIM_FAILED'
  let agentMessage = null
  if (isObject(result) && Array.isArray(result.content)) {
    for (const item of result.content) {
      if (!isObject(item) || item.type !== 'text' || typeof item.text !== 'string') continue
      try {
        const parsed = JSON.parse(item.text)
        if (isObject(parsed)) {
          code = safeCode(parsed.error, code) === 'CLAIM_FAILED'
            ? safeCode(parsed.code, code)
            : safeCode(parsed.error, code)
          if (typeof parsed.agentMessage === 'string' &&
              parsed.agentMessage.length > 0 && parsed.agentMessage.length <= 2000) {
            agentMessage = parsed.agentMessage
          }
          if (code !== 'CLAIM_FAILED') break
        }
      } catch {
        // Untrusted result text is never included in errors.
      }
    }
  }
  return fail(code, agentMessage ?? `Deck phone turn claim failed (${code})`)
}

function positiveTimeout(value, fallback) {
  if (value === undefined) return fallback
  if (!Number.isFinite(value) || value <= 0) {
    throw fail('INVALID_OPTIONS', 'Session timeouts must be positive numbers')
  }
  return value
}

function waitWithSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(fail('CANCELLED', 'Phone turn claim was cancelled'))
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      reject(fail('CANCELLED', 'Phone turn claim was cancelled'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(value => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    }, error => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      reject(error)
    })
  })
}

function timed(ms) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(fail('TIMEOUT', 'Session request timed out')), ms)
  return {
    signal: controller.signal,
    cancel() { clearTimeout(timer) },
  }
}

/**
 * Create the trusted Agent binding and Android phone lease manager.
 * @param ctx - Host context providing event subscription.
 * @param options - Transport, trusted web host id, timeouts and logger.
 * @returns Manager with current, claim, release, dispose and internal signal/track helpers.
 */
export function createSessionManager(ctx, options) {
  if (!isObject(ctx) || typeof ctx.on !== 'function') {
    throw fail('INVALID_OPTIONS', 'A host context with event subscription is required')
  }
  if (!isObject(options)) {
    throw fail('INVALID_OPTIONS', 'Session manager options are required')
  }
  const webHost = options.webHost !== undefined ? options.webHost : options.hostId
  if (typeof webHost !== 'string' || !HOST_ID.test(webHost)) {
    throw fail('INVALID_OPTIONS', 'A valid trusted web host id is required')
  }
  const transport = options.transport
  if (transport !== undefined && (typeof transport !== 'object' || typeof transport.rpc !== 'function')) {
    throw fail('INVALID_OPTIONS', 'The session transport must expose rpc')
  }
  const claimTimeoutMs = positiveTimeout(options.claimTimeoutMs, 5000)
  const releaseTimeoutMs = positiveTimeout(options.releaseTimeoutMs, 5000)
  const logger = options.logger

  const storage = new AsyncLocalStorage()
  // Per-session turn lifecycle: `epoch` changes at every turn boundary and
  // invalidation; only a real user prompt may mark the current epoch interactive.
  const states = new WeakMap()
  const bindings = new WeakMap()
  const turns = new Map()
  const releases = new Set()
  const sessionFences = new Map()
  const disposers = []
  const lifetime = new AbortController()
  let disposed = false
  let disposePromise = null

  function listen(event, handler) {
    const off = ctx.on(event, handler)
    if (typeof off === 'function') disposers.push(off)
  }

  function stateFor(session) {
    let state = states.get(session)
    if (!state) {
      state = { epoch: 0, interactive: false }
      states.set(session, state)
    }
    return state
  }

  function resetSession(session) {
    const state = stateFor(session)
    state.epoch += 1
    state.interactive = false
  }

  function assertInteractive(session, epoch) {
    const state = stateFor(session)
    if (state.epoch !== epoch || state.interactive !== true) {
      throw fail('NOT_INTERACTIVE', 'Only an active interactive user turn may use the Android device')
    }
    return state
  }

  function buildBinding(agent) {
    if (disposed || !isObject(agent) || !isObject(agent.session)) return null
    const session = agent.session
    const id = session.id
    if (typeof id !== 'string' || !SESSION_ID.test(id)) return null
    const header = isObject(session.header) ? session.header : {}
    if (header.origin === 'subagent') return null
    const cwd = header.cwd
    if (typeof cwd !== 'string' || !cwd.startsWith('/') || /[\r\n\0]/.test(cwd)) return null
    return {
      agent,
      sessionId: id,
      hostId: webHost,
      origin: header.origin,
      cwd,
    }
  }

  function ensureBinding(agent) {
    const existing = bindings.get(agent)
    if (existing) return existing
    const binding = buildBinding(agent)
    if (!binding) return null
    bindings.set(agent, binding)
    return binding
  }

  function validateBinding(binding, requireInteractive) {
    if (!isObject(binding) || !isObject(binding.agent) || !isObject(binding.agent.session)) {
      throw fail('INVALID_BINDING', 'A trusted Agent session binding is required')
    }
    const agent = binding.agent
    const session = agent.session
    const id = session.id
    if (typeof id !== 'string' || !SESSION_ID.test(id)) {
      throw fail('INVALID_BINDING', 'The binding session id is invalid')
    }
    if (binding.sessionId !== undefined && binding.sessionId !== id) {
      throw fail('INVALID_BINDING', 'The binding session id conflicts with the Agent session')
    }
    const header = isObject(session.header) ? session.header : {}
    if (header.origin === 'subagent' || binding.origin === 'subagent') {
      throw fail('FORBIDDEN_ORIGIN', 'Subagent sessions cannot control the Android device')
    }
    if (binding.origin !== undefined && header.origin !== undefined && binding.origin !== header.origin) {
      throw fail('INVALID_BINDING', 'The binding origin conflicts with the Agent session')
    }
    const hostId = binding.hostId !== undefined ? binding.hostId : webHost
    if (hostId !== webHost || !HOST_ID.test(hostId)) {
      throw fail('INVALID_BINDING', 'The binding host does not match the trusted host')
    }
    const cwd = header.cwd !== undefined ? header.cwd : binding.cwd
    if (typeof cwd !== 'string' || !cwd.startsWith('/') || /[\r\n\0]/.test(cwd)) {
      throw fail('INVALID_BINDING', 'The binding working directory must be absolute')
    }
    if (binding.cwd !== undefined && header.cwd !== undefined && binding.cwd !== header.cwd) {
      throw fail('INVALID_BINDING', 'The binding working directory conflicts with the Agent session')
    }
    const state = stateFor(session)
    if (requireInteractive && state.interactive !== true) {
      throw fail('NOT_INTERACTIVE', 'Only an active interactive user turn may use the Android device')
    }
    return { agent, session, id, state, epoch: state.epoch }
  }

  function sessionTurns(session) {
    const found = []
    for (const entry of turns.values()) {
      if (entry.binding.agent?.session === session) found.push(entry)
    }
    return found
  }

  function releaseRecord(agent, turn, binding) {
    if (turns.get(agent) === turn) turns.delete(agent)
    if (turn.released) return turn.releasePromise || Promise.resolve()
    turn.released = true
    turn.releasing = true
    const sessionId = turn.binding.sessionId !== undefined
      ? turn.binding.sessionId
      : turn.binding.agent?.session?.id
    const releasePromise = (async () => {
      turn.controller.abort(fail('CANCELLED', 'Phone turn ended'))
      let cancelWait = Promise.resolve()
      if (transport && typeof transport.cancel === 'function') {
        try {
          cancelWait = Promise.resolve(transport.cancel(binding)).catch(() => {})
        } catch {
          cancelWait = Promise.resolve()
        }
      }
      await turn.claimPromise.catch(() => {})
      await cancelWait
      await Promise.allSettled([...turn.inFlight])
      if (!transport || typeof transport.rpc !== 'function') return
      let lastError = null
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const timeout = timed(releaseTimeoutMs)
        try {
          await transport.rpc('deck/releaseTurn', { token: turn.token }, binding, timeout.signal)
          lastError = null
          break
        } catch (error) {
          lastError = error
        } finally {
          timeout.cancel()
        }
      }
      if (lastError && logger && typeof logger.warn === 'function') {
        logger.warn(`dsh-cua-android: could not release phone ownership (${safeCode(lastError.code, 'RELEASE_FAILED')})`)
      }
    })()
    turn.releasePromise = releasePromise
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      sessionFences.set(sessionId, releasePromise)
    }
    releases.add(releasePromise)
    const cleanup = () => {
      releases.delete(releasePromise)
      if (typeof sessionId === 'string' && sessionFences.get(sessionId) === releasePromise) {
        sessionFences.delete(sessionId)
      }
    }
    releasePromise.then(cleanup, cleanup)
    releasePromise.catch(() => {})
    return releasePromise
  }

  function releaseSession(session) {
    for (const turn of sessionTurns(session)) {
      void releaseRecord(turn.agent, turn, turn.binding).catch(() => {})
    }
  }

  listen('session/event', (session, event) => {
    if (!isObject(event)) return
    if (event.type === 'turn/start') {
      // Authorization and any lease belong to one turn lifecycle only. A new
      // turn starts unauthorized until its own real user prompt is admitted.
      resetSession(session)
      releaseSession(session)
    } else if (event.type === 'user/message') {
      const kind = isObject(event.data) && isObject(event.data.source)
        ? event.data.source.kind
        : undefined
      // Context injections from any producer (skill catalog, PTC state, time,
      // approvals, notices, ...) neither grant nor revoke authorization.
      // Non-user prompts also cannot grant it; their turns stay unauthorized.
      if (kind === 'user') stateFor(session).interactive = true
    } else if (event.type === 'turn/end') {
      resetSession(session)
      releaseSession(session)
    } else if (typeof event.type === 'string' && /revok|disposed|interrupt/i.test(event.type)) {
      resetSession(session)
      releaseSession(session)
    }
  })

  listen('session/disposed', session => {
    resetSession(session)
    releaseSession(session)
  })

  listen('agent/disposed', payload => {
    const agent = isObject(payload) && payload.agent !== undefined ? payload.agent : payload
    if (!isObject(agent)) return
    const session = agent.session
    if (isObject(session)) resetSession(session)
    const turn = turns.get(agent)
    if (turn) void releaseRecord(agent, turn, turn.binding).catch(() => {})
  })

  listen('tools/execute', (exec, next) => {
    const agent = isObject(exec) ? exec.agent : undefined
    if (!isObject(agent)) return next()
    const binding = ensureBinding(agent)
    if (!binding) return next()
    return storage.run(binding, () => next())
  })

  const manager = {
    current() {
      if (disposed) return undefined
      const binding = storage.getStore()
      if (!binding) return undefined
      try {
        validateBinding(binding, false)
      } catch {
        return undefined
      }
      return binding
    },

    async claim(binding, signal) {
      if (disposed) throw fail('DISPOSED', 'The Android session manager is disposed')
      if (signal !== undefined && !isAbortSignal(signal)) {
        throw fail('INVALID_REQUEST', 'An AbortSignal is required for cancellation')
      }
      if (signal?.aborted) throw fail('CANCELLED', 'Phone turn claim was cancelled before dispatch')
      if (!transport || typeof transport.rpc !== 'function') {
        throw fail('MISCONFIGURED', 'The session manager has no Deck transport')
      }
      const { agent, session, id, epoch } = validateBinding(binding, true)
      let turn = turns.get(agent)
      if (turn && (turn.epoch !== epoch || (turn.claimResult !== undefined &&
          transport.isTurnActive?.(binding, turn.token) === false))) {
        // A reconnected phone cannot inherit the previous stream's grant.
        void releaseRecord(agent, turn, turn.binding).catch(() => {})
        turn = undefined
      }
      if (!turn) {
        const fence = sessionFences.get(id)
        if (fence) {
          await waitWithSignal(Promise.resolve(fence).catch(() => {}), signal)
          if (disposed) throw fail('DISPOSED', 'The Android session manager is disposed')
          if (signal?.aborted) throw fail('CANCELLED', 'Phone turn claim was cancelled before dispatch')
          // The authorization captured before the wait must still be current.
          assertInteractive(session, epoch)
          turn = turns.get(agent)
          if (turn && turn.epoch !== epoch) {
            void releaseRecord(agent, turn, turn.binding).catch(() => {})
            turn = undefined
          }
        }
      }
      if (!turn) {
        const token = 'u.' + randomUUID()
        const controller = new AbortController()
        const claimAbort = new AbortController()
        const onTurnAbort = () => claimAbort.abort()
        controller.signal.addEventListener('abort', onTurnAbort, { once: true })
        let timedOut = false
        const timer = setTimeout(() => {
          timedOut = true
          claimAbort.abort()
        }, claimTimeoutMs)
        turn = {
          agent,
          binding,
          epoch,
          token,
          controller,
          claimResult: undefined,
          claimPromise: null,
          released: false,
          releasing: false,
          inFlight: new Set(),
          releasePromise: null,
        }
        turns.set(agent, turn)
        turn.claimPromise = (async () => {
          try {
            const result = await transport.rpc('deck/claimTurn', { token }, binding, claimAbort.signal)
            if (timedOut) {
              throw fail('CLAIM_TIMEOUT', 'Deck phone turn claim timed out')
            }
            if (controller.signal.aborted) {
              throw fail('CANCELLED', 'Phone turn ended before the claim was confirmed')
            }
            if (isObject(result) && result.isError === true) {
              throw claimError(result)
            }
            turn.claimResult = result
            return { token, result, binding }
          } catch (error) {
            let failure = error
            if (timedOut) failure = fail('CLAIM_TIMEOUT', 'Deck phone turn claim timed out')
            else if (disposed) failure = fail('DISPOSED', 'The Android session manager is disposed')
            else if (turn.released && !(isObject(error) && error.code === 'CANCELLED')) {
              failure = fail('CANCELLED', 'Phone turn ended before the claim completed')
            }
            throw failure
          } finally {
            clearTimeout(timer)
            controller.signal.removeEventListener('abort', onTurnAbort)
          }
        })()
        // All current waiters receive the same failure. Retire only a
        // transient failed claim, never retry a tool or override a refusal.
        // A later explicit call must wait for the original token's release.
        turn.claimPromise.catch(error => {
          if (turns.get(agent) === turn && TRANSIENT_CLAIM_ERRORS.has(error?.code)) {
            void releaseRecord(agent, turn, turn.binding).catch(() => {})
          }
        })
      }
      const claim = await waitWithSignal(turn.claimPromise, signal)
      // Do not hand out a claim whose turn ended, or whose authorization was
      // replaced, while its asynchronous wait was in flight.
      if (disposed) throw fail('DISPOSED', 'The Android session manager is disposed')
      if (signal?.aborted) throw fail('CANCELLED', 'Phone turn claim was cancelled before dispatch')
      if (turn.released) throw fail('CANCELLED', 'Phone turn ended before the claim could be used')
      assertInteractive(session, epoch)
      if (turns.get(agent) !== turn) throw fail('CANCELLED', 'Phone turn claim is no longer active')
      return claim
    },

    async release(binding) {
      if (!isObject(binding) || !isObject(binding.agent)) {
        throw fail('INVALID_BINDING', 'A trusted Agent session binding is required')
      }
      const agent = binding.agent
      const turn = turns.get(agent)
      if (!turn) return
      if (binding.token !== undefined && binding.token !== turn.token) {
        throw fail('TOKEN_MISMATCH', 'Release token does not match the active phone turn')
      }
      validateBinding(binding.token !== undefined ? { ...binding } : binding, false)
      await releaseRecord(agent, turn, binding)
    },

    async dispose() {
      if (disposePromise) return disposePromise
      disposed = true
      lifetime.abort()
      for (const off of disposers.splice(0)) {
        try { off() } catch {}
      }
      disposePromise = (async () => {
        const pending = [...releases]
        for (const [agent, turn] of [...turns]) {
          turns.delete(agent)
          pending.push(releaseRecord(agent, turn, turn.binding))
        }
        await Promise.allSettled([...pending, ...releases])
      })()
      return disposePromise
    },

    bindingFor(agent) {
      if (disposed) return undefined
      return ensureBinding(agent) || undefined
    },

    signal(binding) {
      if (!isObject(binding) || !isObject(binding.agent)) return undefined
      const turn = turns.get(binding.agent)
      if (!turn || turn.released) return undefined
      const session = binding.agent.session
      if (isObject(session)) {
        const state = stateFor(session)
        if (turn.epoch !== state.epoch || state.interactive !== true) {
          // A request that outlives its authorized turn must not continue.
          return AbortSignal.abort(fail('NOT_INTERACTIVE', 'Android device authorization is no longer active'))
        }
      }
      return turn.controller.signal
    },

    track(binding, promise) {
      if (!isObject(binding) || !isObject(binding.agent)) return promise
      const turn = turns.get(binding.agent)
      if (!turn || turn.released) return promise
      const tracked = Promise.resolve(promise)
      turn.inFlight.add(tracked)
      tracked.then(
        () => { turn.inFlight.delete(tracked) },
        () => { turn.inFlight.delete(tracked) },
      )
      return promise
    },
  }

  return manager
}
