/** Per-Agent context binding and single-turn Deck phone ownership lease management. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

const CONTROL_CHANGED = 'Another session was using the phone and has released it. The app or screen may have changed. ' +
  'Select the intended app and read its current window before acting. Do not replay stale input.'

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
  const queues = new Map()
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

  // The bridge identifies one local phone or one specific remote connection.
  // Keep the head until releaseTurn finishes, including the drain of in-flight calls.
  function dequeue(turn) {
    const queue = queues.get(turn.device)
    if (!queue?.delete(turn)) return
    if (!queue.size) queues.delete(turn.device)
    else queue.values().next().value.ready.resolve()
  }

  async function acquire(turn) {
    const { binding, token, controller, device } = turn
    const signal = device.signal ? AbortSignal.any([controller.signal, device.signal]) : controller.signal
    let queue = queues.get(device)
    if (!queue) queues.set(device, queue = new Set())
    turn.afterWait = queue.size > 0
    queue.add(turn)
    try {
      if (turn.afterWait) await waitWithSignal(turn.ready.promise, signal)
      while (true) {
        if (signal.aborted) throw fail('CANCELLED', 'Phone turn ended before dispatch')
        assertInteractive(binding.agent.session, turn.epoch)
        // Bound each individual RPC, never the time spent waiting for the phone.
        const timeout = timed(claimTimeoutMs)
        let result
        try {
          turn.sent = true
          result = await transport.rpc('deck/claimTurn', { token }, binding,
            AbortSignal.any([signal, timeout.signal]))
          if (timeout.signal.aborted) throw timeout.signal.reason
        } catch (error) {
          if (timeout.signal.aborted) throw fail('CLAIM_TIMEOUT', 'Deck phone turn claim timed out')
          throw error
        } finally {
          timeout.cancel()
        }
        if (signal.aborted) throw fail('CANCELLED', 'Phone turn ended before the claim was confirmed')
        if (result?.isError !== true) {
          turn.claimResult = result
          return { token, result, binding, waited: turn.afterWait }
        }
        // A different host or SDK may hold the device. Only repeat a refused
        // ownership request, never a tool call, and keep the same turn token.
        const error = claimError(result)
        if (error.code !== 'phone_in_use_by_other_session') throw error
        turn.afterWait = true
        await delay(500, undefined, { signal })
      }
    } catch (error) {
      if (disposed) throw fail('DISPOSED', 'The Android session manager is disposed')
      if (turn.released) throw fail('CANCELLED', 'Phone turn ended before the claim completed')
      if (device.signal?.aborted) throw fail('CLOSED', 'Phone connection closed while waiting')
      throw error
    }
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
      if (!turn.sent) return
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
      dequeue(turn)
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

  const probes = new WeakMap()
  listen('tools/execute', (exec, next) => {
    const agent = isObject(exec) ? exec.agent : undefined
    if (!isObject(agent)) return next()
    const binding = ensureBinding(agent)
    if (!binding) return next()
    // Wait before the host starts the program/native operation deadline.
    return storage.run(binding, async () => {
      if (exec.name === 'cua' || exec.name === 'cua_run_code') {
        const method = exec.name === 'cua' ? exec.arguments?.method : undefined
        await manager.claim(binding, exec.signal, method)
        const turn = turns.get(agent)
        if (turn?.afterWait && exec.callId === exec.rootCallId) probes.set(exec, turn)
      }
      return next()
    })
  })

  // A standalone capability query still tells the agent about the wait. A
  // program that went on to select an app already consumed the handover.
  listen('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    const turn = probes.get(exec)
    if (!turn?.afterWait || turns.get(exec.agent) !== turn || result.isError ||
        decision.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision
    turn.afterWait = false
    return { ...decision, content: [...(decision.content ?? result.content), { type: 'text', text: CONTROL_CHANGED }] }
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

    async claim(binding, signal, method) {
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
        const device = options.deviceScope ? options.deviceScope(id) : transport
        if (!device) throw fail('PHONE_NOT_CONNECTED', 'Phone is not connected')
        turn = {
          agent,
          binding,
          epoch,
          token,
          controller,
          device,
          ready: Promise.withResolvers(),
          waiters: 0,
          sent: false,
          claimResult: undefined,
          claimPromise: null,
          released: false,
          releasing: false,
          inFlight: new Set(),
          releasePromise: null,
        }
        turns.set(agent, turn)
        turn.claimPromise = acquire(turn)
        turn.claimPromise.catch(error => {
          if (turns.get(agent) !== turn) return
          if (TRANSIENT_CLAIM_ERRORS.has(error?.code)) {
            void releaseRecord(agent, turn, turn.binding).catch(() => {})
          } else {
            // Cache a refusal for this turn without blocking other sessions.
            dequeue(turn)
          }
        })
      }
      const joinedBeforeGrant = !turn.granted
      turn.waiters++
      let claim
      try {
        claim = await waitWithSignal(turn.claimPromise, signal)
      } finally {
        // One cancelled caller must not cancel a shared claim. The last waiter
        // leaving must not silently acquire the phone later.
        if (--turn.waiters === 0 && signal?.aborted && !turn.granted) {
          void releaseRecord(agent, turn, turn.binding).catch(() => {})
        }
      }
      // Do not hand out a claim whose turn ended, or whose authorization was
      // replaced, while its asynchronous wait was in flight.
      if (disposed) throw fail('DISPOSED', 'The Android session manager is disposed')
      if (signal?.aborted) throw fail('CANCELLED', 'Phone turn claim was cancelled before dispatch')
      if (turn.released) throw fail('CANCELLED', 'Phone turn ended before the claim could be used')
      assertInteractive(session, epoch)
      if (turns.get(agent) !== turn) throw fail('CANCELLED', 'Phone turn claim is no longer active')
      turn.granted = true
      // getApp internally probes capabilities first. Keep the handover for
      // the first real operation, including nested calls from cua_run_code.
      if ((turn.afterWait || (joinedBeforeGrant && claim.waited)) && method && method !== 'getCapabilities') {
        turn.afterWait = false
        if (method !== 'getApp' && method !== 'launchApp') {
          throw fail('phone_control_changed', 'This operation was not executed. ' + CONTROL_CHANGED)
        }
      }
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
