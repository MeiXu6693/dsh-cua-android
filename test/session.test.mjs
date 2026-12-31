import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSessionManager } from '../lib/session.js'

const WEB_HOST = '0123456789abcdef0123456789abcdef'

function eventBus() {
  const listeners = new Map()
  return {
    listeners,
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(handler)
      return () => listeners.get(event)?.delete(handler)
    },
    emit(event, ...args) {
      for (const handler of [...(listeners.get(event) || [])]) handler(...args)
    },
  }
}

function agentFor(id, overrides = {}) {
  const session = {
    id,
    header: { origin: 'user', cwd: '/work/project', ...overrides.header },
  }
  return { id, session, ...overrides.agent }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function fakeTransport(handlers = {}) {
  const calls = []
  const cancels = []
  return {
    calls,
    cancels,
    async rpc(method, params, binding, signal) {
      calls.push({ method, params, binding, signal })
      if (typeof handlers.rpc === 'function') return handlers.rpc(method, params, binding, signal)
      if (method === 'deck/claimTurn') return { isError: false }
      if (method === 'deck/releaseTurn') return {}
      return {}
    },
    async cancel(binding) {
      cancels.push(binding)
      if (typeof handlers.cancel === 'function') return handlers.cancel(binding)
    },
  }
}

function rejectsWith(promise, code) {
  return assert.rejects(promise, error => {
    assert.equal(error.code, code)
    return true
  })
}

async function tick(ms = 5) {
  await new Promise(resolve => setTimeout(resolve, ms))
}

test('current requires trusted Agent context and isolates concurrent sessions', async () => {
  const bus = eventBus()
  const transport = fakeTransport()
  const manager = createSessionManager(bus, { transport, webHost: WEB_HOST, deviceScope: id => id })
  assert.equal(manager.current(), undefined)

  const a = agentFor('session-a')
  const b = agentFor('session-b')
  bus.emit('session/event', a.session, { type: 'user/message', data: { source: { kind: 'user' } } })
  bus.emit('session/event', b.session, { type: 'user/message', data: { source: { kind: 'user' } } })

  const seen = []
  const handler = bus.listeners.get('tools/execute').values().next().value
  const runs = [
    handler({ agent: a, name: 'cua' }, async () => {
      await tick(10)
      seen.push(['a', manager.current()?.sessionId])
      const inner = handler({ agent: a, name: 'cua_run_code' }, () => manager.current()?.sessionId)
      await inner
    }),
    handler({ agent: b, name: 'cua' }, async () => {
      seen.push(['b', manager.current()?.sessionId])
    }),
  ]
  await Promise.all(runs)
  assert.deepEqual(seen.sort(), [['a', 'session-a'], ['b', 'session-b']])
  assert.equal(manager.current(), undefined)

  const sub = agentFor('session-sub', { header: { origin: 'subagent' } })
  const fromSub = await handler({ agent: sub }, () => manager.current())
  assert.equal(fromSub, undefined)
  const bad = agentFor('bad id!')
  const fromBad = await handler({ agent: bad }, () => manager.current())
  assert.equal(fromBad, undefined)
  await manager.dispose()
})

test('pre-cancel and non-interactive or subagent bindings make zero device calls', async () => {
  const bus = eventBus()
  const transport = fakeTransport()
  const manager = createSessionManager(bus, { transport, webHost: WEB_HOST })
  const handler = bus.listeners.get('tools/execute').values().next().value
  const agent = agentFor('session-a')
  let binding
  await handler({ agent }, () => { binding = manager.current() })

  await rejectsWith(manager.claim(binding, AbortSignal.abort()), 'CANCELLED')
  await rejectsWith(manager.claim(binding), 'NOT_INTERACTIVE')
  assert.equal(transport.calls.length, 0)

  bus.emit('session/event', agent.session, { type: 'user/message', data: { source: { kind: 'task' } } })
  await rejectsWith(manager.claim(binding), 'NOT_INTERACTIVE')
  assert.equal(transport.calls.length, 0)

  const sub = agentFor('session-sub', { header: { origin: 'subagent' } })
  await rejectsWith(manager.claim({
    agent: sub, sessionId: 'session-sub', hostId: WEB_HOST, cwd: '/work/project', interactive: true,
  }), 'FORBIDDEN_ORIGIN')
  assert.equal(transport.calls.length, 0)
  await manager.dispose()
})

test('same turn shares one claim; concurrent A and B are arbitrated and gated', async () => {
  const bus = eventBus()
  let claimed = false
  const transport = fakeTransport({
    async rpc(method, params) {
      if (method === 'deck/releaseTurn') claimed = false
      if (method === 'deck/claimTurn') {
        if (params.token && !claimed) {
          claimed = true
          return { isError: false }
        }
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'phone_in_use_by_other_session' }) }] }
      }
      return {}
    },
  })
  const manager = createSessionManager(bus, { transport, webHost: WEB_HOST })
  const handler = bus.listeners.get('tools/execute').values().next().value
  const a = agentFor('session-a')
  const b = agentFor('session-b')
  for (const agent of [a, b]) {
    bus.emit('session/event', agent.session, { type: 'user/message', data: { source: { kind: 'user' } } })
  }
  let bindingA
  let bindingB
  await handler({ agent: a }, () => { bindingA = manager.current() })
  await handler({ agent: b }, () => { bindingB = manager.current() })

  const [first, second] = await Promise.all([
    manager.claim(bindingA),
    manager.claim(bindingA),
  ])
  assert.equal(first.token, second.token)
  assert.equal(transport.calls.filter(call => call.method === 'deck/claimTurn').length, 1)

  const waiting = manager.claim(bindingB, undefined, 'getApp')
  await tick()
  assert.equal(transport.calls.length, 1)
  await manager.release(bindingA)
  assert.notEqual((await waiting).token, first.token)
  assert.deepEqual(transport.calls.map(call => call.method), ['deck/claimTurn', 'deck/releaseTurn', 'deck/claimTurn'])
  const release = transport.calls.find(call => call.method === 'deck/releaseTurn')
  assert.equal(release.params.token, first.token)
  assert.equal(release.binding.agent, a)
  await manager.dispose()
})

function interactive(manager, bus, id) {
  const agent = agentFor(id)
  bus.emit('session/event', agent.session, { type: 'user/message', data: { source: { kind: 'user' } } })
  return manager.bindingFor(agent)
}

test('the queue outlives the RPC deadline, preserves order and skips a cancelled waiter', async t => {
  const bus = eventBus()
  const transport = fakeTransport()
  const manager = createSessionManager(bus, { transport, webHost: WEB_HOST, claimTimeoutMs: 10 })
  t.after(() => manager.dispose())
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(id => interactive(manager, bus, id))
  await manager.claim(a)
  const waiting = manager.claim(b, undefined, 'click')
  const cancelled = new AbortController()
  const middle = manager.claim(c, cancelled.signal, 'getApp')
  const last = manager.claim(d, undefined, 'getApp')
  cancelled.abort()
  await rejectsWith(middle, 'CANCELLED')
  await tick(30)
  assert.equal(transport.calls.length, 1)
  await manager.release(a)
  await assert.rejects(waiting, { code: 'phone_control_changed', message: /not executed.*released.*current window/ })
  await manager.claim(b, undefined, 'listWindows')
  assert.deepEqual(transport.calls.map(call => call.binding.sessionId), ['a', 'a', 'b'])
  await manager.release(b)
  await last
  assert.deepEqual(transport.calls.map(call => call.binding.sessionId), ['a', 'a', 'b', 'b', 'd'])
})

test('queued programs start after release, keep the implicit probe and discard cancelled turns', async t => {
  const bus = eventBus()
  const release = deferred()
  const transport = fakeTransport({
    async rpc(method) {
      if (method === 'deck/releaseTurn') await release.promise
      return {}
    },
  })
  const manager = createSessionManager(bus, { transport, webHost: WEB_HOST })
  t.after(() => { release.resolve(); return manager.dispose() })
  const [a, b, c] = ['a', 'b', 'c'].map(id => interactive(manager, bus, id))
  const handler = bus.listeners.get('tools/execute').values().next().value
  await manager.claim(a)
  const events = []
  const program = binding => handler({ agent: binding.agent, name: 'cua_run_code' }, async () => {
    events.push(binding.sessionId)
    await manager.claim(binding, undefined, 'getCapabilities')
    await manager.claim(binding, undefined, 'getApp')
    await manager.claim(binding, undefined, 'launchApp')
  })
  const cancelled = program(b)
  const waiting = program(c)
  bus.emit('session/event', b.agent.session, { type: 'turn/end' })
  await rejectsWith(cancelled, 'CANCELLED')
  const releasing = manager.release(a)
  await tick()
  assert.deepEqual(events, [])
  release.resolve()
  await Promise.all([releasing, waiting])
  assert.deepEqual(events, ['c'])
  assert.deepEqual(transport.calls.map(call => call.binding.sessionId), ['a', 'a', 'c'])
})

test('another host holding the device only repeats the claim, never an action', async t => {
  const bus = eventBus()
  let count = 0
  const transport = fakeTransport({
    rpc(method) {
      if (method === 'deck/claimTurn' && ++count === 1) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({
          error: 'phone_in_use_by_other_session', retryable: false, executed: false,
        }) }] }
      }
      return {}
    },
  })
  const manager = createSessionManager(bus, { transport, webHost: WEB_HOST, claimTimeoutMs: 20 })
  t.after(() => manager.dispose())
  const a = interactive(manager, bus, 'a')
  const claim = await manager.claim(a, undefined, 'getCapabilities')
  await rejectsWith(manager.claim(a, undefined, 'hand_to_user'), 'phone_control_changed')
  assert.equal((await manager.claim(a, undefined, 'getApp')).token, claim.token)
  assert.equal(count, 2)
  assert.ok(transport.calls.every(call => call.method === 'deck/claimTurn' && call.params.token === claim.token))
})

test('a shared wait survives one cancellation but not a closed remote connection', async t => {
  const bus = eventBus()
  const transport = fakeTransport()
  const remote = new AbortController()
  const manager = createSessionManager(bus, { transport, webHost: WEB_HOST, deviceScope: () => remote })
  t.after(() => manager.dispose())
  const a = interactive(manager, bus, 'a')
  const b = interactive(manager, bus, 'b')
  await manager.claim(a)
  const abort = new AbortController()
  const first = manager.claim(b, abort.signal)
  const second = manager.claim(b)
  abort.abort()
  await rejectsWith(first, 'CANCELLED')
  assert.equal(manager.signal(b).aborted, false)
  remote.abort()
  await rejectsWith(second, 'CLOSED')
  await manager.release(a)
  assert.ok(transport.calls.every(call => call.binding.agent === a.agent))
})

test('turn end cancels and waits for in-flight work before releasing with the exact token', async () => {
  const bus = eventBus()
  const cancelGate = deferred()
  const trackedGate = deferred()
  const order = []
  const transport = fakeTransport({
    async cancel() {
      order.push('cancel-start')
      await cancelGate.promise
      order.push('cancel-end')
    },
  })
  const logRpc = transport.rpc.bind(transport)
  transport.rpc = (method, params, binding, signal) => {
    if (method === 'deck/releaseTurn') order.push('releaseTurn')
    return logRpc(method, params, binding, signal)
  }
  const manager = createSessionManager(bus, { transport, webHost: WEB_HOST })
  const handler = bus.listeners.get('tools/execute').values().next().value
  const a = agentFor('session-a')
  bus.emit('session/event', a.session, { type: 'user/message', data: { source: { kind: 'user' } } })
  let binding
  await handler({ agent: a }, () => { binding = manager.current() })
  const claim = await manager.claim(binding)
  const turnSignal = manager.signal(binding)
  manager.track(binding, trackedGate.promise)

  bus.emit('session/event', a.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.equal(turnSignal.aborted, true)
  assert.equal(manager.current() === undefined, true)
  await tick(5)
  assert.deepEqual(order, ['cancel-start'])
  cancelGate.resolve()
  await tick(5)
  assert.deepEqual(order, ['cancel-start', 'cancel-end'])
  trackedGate.resolve()
  await tick(10)
  assert.deepEqual(order, ['cancel-start', 'cancel-end', 'releaseTurn'])
  const release = transport.calls.filter(call => call.method === 'deck/releaseTurn')
  assert.equal(release.length, 1)
  assert.equal(release[0].params.token, claim.token)
  await rejectsWith(manager.claim(binding), 'NOT_INTERACTIVE')
  await manager.dispose()
})

test('cross-turn claims get new tokens and stale releases cannot release a new turn', async () => {
  const bus = eventBus()
  const transport = fakeTransport()
  const manager = createSessionManager(bus, { transport, webHost: WEB_HOST })
  const handler = bus.listeners.get('tools/execute').values().next().value
  const a = agentFor('session-a')
  bus.emit('session/event', a.session, { type: 'user/message', data: { source: { kind: 'user' } } })
  let binding
  await handler({ agent: a }, () => { binding = manager.current() })

  const first = await manager.claim(binding)
  bus.emit('session/event', a.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await tick(10)
  assert.equal(transport.calls.filter(call => call.method === 'deck/releaseTurn').length, 1)
  assert.equal(transport.calls.find(call => call.method === 'deck/releaseTurn').params.token, first.token)

  bus.emit('session/event', a.session, { type: 'user/message', data: { source: { kind: 'user' } } })
  const second = await manager.claim(binding)
  assert.notEqual(second.token, first.token)

  await rejectsWith(manager.release({ ...binding, token: first.token }), 'TOKEN_MISMATCH')
  assert.equal(transport.calls.filter(call => call.method === 'deck/releaseTurn').length, 1)
  await manager.release({ ...binding, token: second.token })
  const releases = transport.calls.filter(call => call.method === 'deck/releaseTurn')
  assert.equal(releases.length, 2)
  assert.equal(releases[1].params.token, second.token)
  await manager.dispose()
})

test('claim refusal is shared for the rest of the turn and resets on the next turn', async () => {
  const bus = eventBus()
  let refuse = true
  const transport = fakeTransport({
    async rpc(method) {
      if (method === 'deck/claimTurn') {
        if (refuse) {
          return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'phone_permission_denied' }) }] }
        }
        return { isError: false }
      }
      return {}
    },
  })
  const manager = createSessionManager(bus, { transport, webHost: WEB_HOST })
  const handler = bus.listeners.get('tools/execute').values().next().value
  const a = agentFor('session-a')
  bus.emit('session/event', a.session, { type: 'user/message', data: { source: { kind: 'user' } } })
  let binding
  await handler({ agent: a }, () => { binding = manager.current() })

  await rejectsWith(manager.claim(binding), 'phone_permission_denied')
  await rejectsWith(manager.claim(binding), 'phone_permission_denied')
  assert.equal(transport.calls.filter(call => call.method === 'deck/claimTurn').length, 1)

  bus.emit('session/event', a.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await tick(10)
  refuse = false
  bus.emit('session/event', a.session, { type: 'user/message', data: { source: { kind: 'user' } } })
  const claimed = await manager.claim(binding)
  assert.equal(typeof claimed.token, 'string')
  await manager.dispose()
})

test('claim timeout fails without dispatch and dispose releases every active session', async () => {
  const bus = eventBus()
  const transport = fakeTransport({
    async rpc(method, params, binding, signal) {
      if (method === 'deck/claimTurn' && params.token && signal && !signal.aborted) {
        const id = binding.sessionId
        if (id === 'session-timeout') {
          await new Promise(resolve => {
            signal.addEventListener('abort', resolve, { once: true })
          })
          throw Object.assign(new Error('cancelled'), { code: 'CANCELLED' })
        }
        return { isError: false }
      }
      return {}
    },
  })
  const manager = createSessionManager(bus, { transport, webHost: WEB_HOST, deviceScope: id => id, claimTimeoutMs: 25 })
  const handler = bus.listeners.get('tools/execute').values().next().value
  const timeoutAgent = agentFor('session-timeout')
  bus.emit('session/event', timeoutAgent.session, { type: 'user/message', data: { source: { kind: 'user' } } })
  let timeoutBinding
  await handler({ agent: timeoutAgent }, () => { timeoutBinding = manager.current() })
  await rejectsWith(manager.claim(timeoutBinding), 'CLAIM_TIMEOUT')

  const a = agentFor('session-a')
  const b = agentFor('session-b')
  for (const agent of [a, b]) {
    bus.emit('session/event', agent.session, { type: 'user/message', data: { source: { kind: 'user' } } })
  }
  let bindingA
  let bindingB
  await handler({ agent: a }, () => { bindingA = manager.current() })
  await handler({ agent: b }, () => { bindingB = manager.current() })
  await manager.claim(bindingA)
  await manager.claim(bindingB)
  await manager.dispose()
  assert.equal(manager.current(), undefined)
  const released = transport.calls.filter(call => call.method === 'deck/releaseTurn').map(call => call.binding.sessionId)
  assert.deepEqual(released.sort(), ['session-a', 'session-b', 'session-timeout'])
  await rejectsWith(manager.claim(bindingA), 'DISPOSED')
})

test('runtime-context after a user message preserves the current turn but cannot start one', async () => {
  const bus = eventBus()
  const manager = createSessionManager(bus, { transport: fakeTransport(), webHost: WEB_HOST })
  try {
    const agent = agentFor('context')
    const binding = manager.bindingFor(agent)
    const message = kind => bus.emit('session/event', agent.session,
      { type: 'user/message', data: { source: { kind } } })
    message('runtime-context')
    await assert.rejects(manager.claim(binding), { code: 'NOT_INTERACTIVE' })
    message('user')
    message('runtime-context')
    await manager.claim(binding)
    bus.emit('session/event', agent.session, { type: 'turn/end' })
    message('runtime-context')
    await assert.rejects(manager.claim(binding), { code: 'NOT_INTERACTIVE' })
  } finally {
    await manager.dispose()
  }
})

test('a queued turn waits for the previous turn release before a new claim', async () => {
  const bus = eventBus()
  const events = []
  const barrier = deferred()
  const transport = fakeTransport({
    async rpc(method, params) {
      events.push([method, params.token])
      if (method === 'deck/releaseTurn') await barrier.promise
      if (method === 'deck/claimTurn') return { isError: false }
      return {}
    },
  })
  const manager = createSessionManager(bus, { transport, webHost: WEB_HOST })
  const handler = bus.listeners.get('tools/execute').values().next().value
  const agent = agentFor('session-fence')
  bus.emit('session/event', agent.session, { type: 'user/message', data: { source: { kind: 'user' } } })
  let binding
  await handler({ agent }, () => { binding = manager.current() })
  await manager.claim(binding)
  bus.emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  bus.emit('session/event', agent.session, { type: 'user/message', data: { source: { kind: 'user' } } })
  const next = manager.claim(binding)
  await tick()
  assert.deepEqual(events.map(event => event[0]), ['deck/claimTurn', 'deck/releaseTurn'])
  barrier.resolve()
  const claimed = await next
  assert.deepEqual(events.map(event => event[0]), ['deck/claimTurn', 'deck/releaseTurn', 'deck/claimTurn'])
  assert.equal(events[0][1], events[1][1])
  assert.notEqual(events[0][1], events[2][1])
  assert.equal(claimed.token, events[2][1])
  await manager.dispose()
})

test('dispose drains a release already started by turn/end', async () => {
  const bus = eventBus()
  const barrier = deferred()
  const transport = fakeTransport({
    async rpc(method) {
      if (method === 'deck/releaseTurn') await barrier.promise
      if (method === 'deck/claimTurn') return { isError: false }
      return {}
    },
  })
  const manager = createSessionManager(bus, { transport, webHost: WEB_HOST })
  const handler = bus.listeners.get('tools/execute').values().next().value
  const agent = agentFor('session-dispose')
  bus.emit('session/event', agent.session, { type: 'user/message', data: { source: { kind: 'user' } } })
  let binding
  await handler({ agent }, () => { binding = manager.current() })
  await manager.claim(binding)
  bus.emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  let done = false
  const joining = manager.dispose().then(() => { done = true })
  await tick()
  assert.equal(done, false)
  barrier.resolve()
  await joining
  assert.equal(done, true)
})

test('saved binding cannot re-enable a noninteractive turn', async () => {
  const bus = eventBus()
  const transport = fakeTransport()
  const manager = createSessionManager(bus, { transport, webHost: WEB_HOST })
  const handler = bus.listeners.get('tools/execute').values().next().value
  const agent = agentFor('session-replay')
  bus.emit('session/event', agent.session, { type: 'user/message', data: { source: { kind: 'user' } } })
  let binding
  await handler({ agent }, () => { binding = manager.current() })
  await manager.claim(binding)
  bus.emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await tick(10)
  bus.emit('session/event', agent.session, { type: 'user/message', data: { source: { kind: 'schedule' } } })
  await rejectsWith(manager.claim({ ...binding, interactive: true }), 'NOT_INTERACTIVE')
  assert.equal(transport.calls.filter(call => call.method === 'deck/claimTurn').length, 1)
  await manager.dispose()
})

test('turn lifecycle: only a real user prompt authorizes the current turn; context injections neither grant nor revoke', async () => {
  const bus = eventBus()
  const transport = fakeTransport()
  const manager = createSessionManager(bus, { transport, webHost: WEB_HOST })
  try {
    const agent = agentFor('context-kinds')
    const binding = manager.bindingFor(agent)
    const emit = (type, data) => bus.emit('session/event', agent.session, { type, data })
    const message = kind => emit('user/message', { source: { kind } })
    const contextKinds = [
      'runtime-context', 'skill-catalog', 'ptc-mode', 'time-context',
      'cordis-host-runner', 'user-approval', 'unknown-context',
    ]

    emit('turn/start', { turn: 1 })
    for (const kind of contextKinds) {
      message(kind)
      await rejectsWith(manager.claim(binding), 'NOT_INTERACTIVE')
    }
    assert.equal(transport.calls.filter(call => call.method === 'deck/claimTurn').length, 0)

    message('user')
    for (const kind of contextKinds) {
      message(kind)
      const claim = await manager.claim(binding)
      assert.ok(claim.token)
    }
    assert.equal(transport.calls.filter(call => call.method === 'deck/claimTurn').length, 1)

    emit('turn/end', { reason: { kind: 'completed' } })
    await rejectsWith(manager.claim(binding), 'NOT_INTERACTIVE')
    emit('turn/start', { turn: 2 })
    for (const kind of contextKinds) message(kind)
    await rejectsWith(manager.claim(binding), 'NOT_INTERACTIVE')
    message('user')
    const next = await manager.claim(binding)
    assert.ok(next.token)
    assert.equal(transport.calls.filter(call => call.method === 'deck/claimTurn').length, 2)
  } finally {
    await manager.dispose()
  }
})

test('independent schedule, auto-resume, task and subagent turns cannot authorize Android use', async () => {
  const bus = eventBus()
  const transport = fakeTransport()
  const manager = createSessionManager(bus, { transport, webHost: WEB_HOST })
  try {
    for (const [index, kind] of ['schedule', 'session-auto-resume', 'task', 'subagent'].entries()) {
      const agent = agentFor(`independent-${index}`)
      const binding = manager.bindingFor(agent)
      bus.emit('session/event', agent.session, { type: 'turn/start', data: { turn: 1 } })
      bus.emit('session/event', agent.session, { type: 'user/message', data: { source: { kind } } })
      await rejectsWith(manager.claim(binding), 'NOT_INTERACTIVE')
      bus.emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    }
    assert.equal(transport.calls.filter(call => call.method === 'deck/claimTurn').length, 0)

    const sub = agentFor('subagent-origin', { header: { origin: 'subagent' } })
    bus.emit('session/event', sub.session, { type: 'turn/start', data: { turn: 1 } })
    bus.emit('session/event', sub.session, { type: 'user/message', data: { source: { kind: 'user' } } })
    await rejectsWith(manager.claim({
      agent: sub, sessionId: 'subagent-origin', hostId: WEB_HOST, cwd: '/work/project',
    }), 'FORBIDDEN_ORIGIN')
    assert.equal(transport.calls.filter(call => call.method === 'deck/claimTurn').length, 0)
  } finally {
    await manager.dispose()
  }
})

test('turn/start resets the lease and stale asynchronous claim waits cannot inherit a new turn', async () => {
  const bus = eventBus()
  const events = []
  const barrier = deferred()
  const transport = fakeTransport({
    async rpc(method) {
      events.push(method)
      if (method === 'deck/releaseTurn') await barrier.promise
      if (method === 'deck/claimTurn') return { isError: false }
      return {}
    },
  })
  const manager = createSessionManager(bus, { transport, webHost: WEB_HOST })
  try {
    const handler = bus.listeners.get('tools/execute').values().next().value
    const agent = agentFor('stale-turn')
    bus.emit('session/event', agent.session, { type: 'turn/start', data: { turn: 1 } })
    bus.emit('session/event', agent.session, { type: 'user/message', data: { source: { kind: 'user' } } })
    let binding
    await handler({ agent }, () => { binding = manager.current() })
    const first = await manager.claim(binding)
    const firstSignal = manager.signal(binding)
    assert.ok(firstSignal)

    // A new turn boundary releases the previous lease and aborts its signal.
    bus.emit('session/event', agent.session, { type: 'turn/start', data: { turn: 2 } })
    assert.equal(firstSignal.aborted, true)
    await rejectsWith(manager.claim(binding), 'NOT_INTERACTIVE')

    // A claim for turn 2 starts waiting for turn 1's release fence, then turn 2
    // ends and turn 3 gets its own real user prompt before the fence resolves.
    bus.emit('session/event', agent.session, { type: 'user/message', data: { source: { kind: 'user' } } })
    const staleWait = manager.claim(binding)
    bus.emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    bus.emit('session/event', agent.session, { type: 'turn/start', data: { turn: 3 } })
    bus.emit('session/event', agent.session, { type: 'user/message', data: { source: { kind: 'user' } } })
    barrier.resolve()
    await rejectsWith(staleWait, 'NOT_INTERACTIVE')
    assert.equal(events.filter(method => method === 'deck/claimTurn').length, 1)

    // Only a fresh claim for the current turn may use the new authorization.
    const fresh = await manager.claim(binding)
    assert.notEqual(fresh.token, first.token)
    assert.equal(events.filter(method => method === 'deck/claimTurn').length, 2)
  } finally {
    barrier.resolve()
    await manager.dispose()
  }
})
