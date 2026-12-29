import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerHandoff } from '../lib/handoff.js'

const binding = {
  agent: { session: { id: 'session-a', header: { origin: 'user', cwd: '/work/project' } } },
  sessionId: 'session-a',
  hostId: '0123456789abcdef0123456789abcdef',
  cwd: '/work/project',
  origin: 'user',
  interactive: true,
}

const tool = {
  name: 'hand_to_user',
  description: 'Ask the user to take over the phone',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function fakeCtx() {
  const registered = []
  const effects = []
  return {
    registered,
    effects,
    tools: {
      register(definition) {
        registered.push(definition)
        return () => {
          const index = registered.indexOf(definition)
          if (index >= 0) registered.splice(index, 1)
        }
      },
    },
    effect(fn) {
      effects.push(fn())
    },
  }
}

function createToolDefinition(ctx, config) {
  return {
    name: config.name,
    rawName: config.rawName,
    description: config.description,
    inputSchema: config.inputSchema,
    call: config.call,
  }
}

function rejectsWith(promise, code) {
  return assert.rejects(promise, error => {
    assert.equal(error.code, code)
    return true
  })
}

test('registerHandoff registers only mcp__deck_phone__hand_to_user and reuses lease', async () => {
  const ctx = fakeCtx()
  const claims = []
  const releases = []
  const rpcCalls = []
  const session = {
    current: () => binding,
    async claim(bound, signal) {
      claims.push({ bound, signal })
      return { token: 'tok-1' }
    },
    async release(bound) { releases.push(bound) },
  }
  const transport = {
    async rpc(method, params, bound, signal) {
      rpcCalls.push({ method, params, bound, signal })
      if (method === 'tools/call') {
        return {
          isError: false,
          content: [{ type: 'text', text: JSON.stringify({ ok: true, waiting: false }) }],
        }
      }
      return {}
    },
  }
  const handle = await registerHandoff(ctx, {
    transport, session, tool, createToolDefinition,
  })
  assert.equal(ctx.registered.length, 1)
  assert.equal(ctx.registered[0].name, 'mcp__deck_phone__hand_to_user')
  assert.equal(handle.name, 'mcp__deck_phone__hand_to_user')
  assert.equal(ctx.registered[0].description, tool.description)
  assert.deepEqual(ctx.registered[0].inputSchema, tool.inputSchema)

  const controller = new AbortController()
  const result = await ctx.registered[0].call({ text: 'please tap', _meta: { callId: 'model' } }, {
    agent: binding.agent, signal: controller.signal, callId: 'outer-call',
  })
  assert.deepEqual(result, {
    isError: false,
    content: [{ type: 'text', text: JSON.stringify({ ok: true, waiting: false }) }],
  })
  assert.equal(claims.length, 1)
  assert.equal(claims[0].bound, binding)
  assert.equal(releases.length, 0)
  const callRpc = rpcCalls.find(call => call.method === 'tools/call')
  assert.equal(callRpc.bound.toolScope, 'user')
  assert.equal(callRpc.params.name, 'hand_to_user')
  assert.equal(callRpc.params._meta.turnToken, 'tok-1')
  assert.deepEqual(callRpc.params.arguments, { text: 'please tap' })
  assert.match(callRpc.params._meta.callId, /^[0-9a-f-]{36}$/)
  assert.equal(callRpc.signal.aborted, false)
  handle.dispose()
})

test('DSH resolves a handoff only for the current Agent and rejects a stale step', async () => {
  const ctx = fakeCtx()
  let entries, active = binding.agent
  ctx.tools.include = source => {
    entries = source
    return () => { entries = undefined }
  }
  const handle = await registerHandoff(ctx, {
    transport: { rpc: assert.fail }, session: { current: () => binding, claim: assert.fail },
    tool, createToolDefinition, visible: agent => agent === active,
  })
  assert.deepEqual(ctx.registered, [])
  assert.deepEqual(entries.getAll(active), [handle.definition])
  assert.equal(entries.get(handle.name, active), handle.definition)
  assert.deepEqual(entries.getAll({}), [])
  assert.equal(entries.get(handle.name, {}), undefined)
  assert.equal(entries.get('other', active), undefined)
  active = undefined
  assert.deepEqual(entries.getAll(binding.agent), [])
  await rejectsWith(handle.definition.call({}, { agent: binding.agent, callId: 'expired' }), 'FORBIDDEN_CONTEXT')
  handle.dispose()
  assert.equal(entries, undefined)
})

test('handoff discovery uses tools/list with user scope and rejects other tools', async () => {
  const ctx = fakeCtx()
  const seen = []
  const session = { current: () => binding, async claim() { return { token: 't' } } }
  const transport = {
    async rpc(method, params, bound) {
      seen.push({ method, bound })
      if (method === 'tools/list') return { tools: [tool] }
      return { isError: false, content: [] }
    },
  }
  await registerHandoff(ctx, {
    transport, session, tool: undefined, binding, createToolDefinition, discoveryTimeoutMs: 1000,
  })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].method, 'tools/list')
  assert.equal(seen[0].bound.toolScope, 'user')
  assert.equal(ctx.registered[0].name, 'mcp__deck_phone__hand_to_user')

  assert.deepEqual(ctx.registered[0].inputSchema, tool.inputSchema)
  assert.match(ctx.registered[0].description, /waits for the user to return control/)
  assert.match(ctx.registered[0].description, /observe the current screen first/)
  assert.doesNotMatch(ctx.registered[0].description, /call ask_user/)

  const empty = fakeCtx()
  await rejectsWith(registerHandoff(empty, {
    transport: {
      async rpc() { return { tools: [{ name: 'phone_tap' }] } },
    },
    session, binding, createToolDefinition,
  }), 'HANDOFF_TOOL_MISSING')
  assert.equal(empty.registered.length, 0)

  await rejectsWith(registerHandoff(fakeCtx(), {
    transport, session, tool: { name: 'phone_tap' }, createToolDefinition,
  }), 'INVALID_OPTIONS')
  await rejectsWith(registerHandoff({}, { transport, session, tool, createToolDefinition }), 'INVALID_OPTIONS')
})

test('pre-cancel and in-flight cancellation never dispatch or fake approval', async () => {
  const ctx = fakeCtx()
  let claimCount = 0
  let rpcCount = 0
  const rpcGate = deferred()
  let rpcSignal
  const session = {
    current: () => binding,
    async claim() { claimCount += 1; return { token: 't' } },
  }
  const transport = {
    rpc(method, params, bound, signal) {
      rpcCount += 1
      rpcSignal = signal
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' })), { once: true })
        rpcGate.promise.then(resolve, reject)
      })
    },
  }
  const handle = await registerHandoff(ctx, {
    transport, session, tool, createToolDefinition,
  })
  const definition = ctx.registered[0]
  await rejectsWith(definition.call({ text: 'hi' }, { signal: AbortSignal.abort(), callId: 'call-pre' }), 'CANCELLED')
  assert.equal(claimCount, 0)
  assert.equal(rpcCount, 0)

  const controller = new AbortController()
  const pending = definition.call({ text: 'waiting' }, { signal: controller.signal, callId: 'call-wait' })
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(claimCount, 1)
  assert.equal(rpcCount, 1)
  assert.equal(rpcSignal.aborted, false)
  controller.abort()
  await rejectsWith(pending, 'CANCELLED')
  assert.equal(rpcSignal.aborted, true)
  assert.equal(ctx.registered.length, 1)
  handle.dispose()
  assert.equal(ctx.registered.length, 0)
})

test('disposal aborts a waiting handoff independently of the outer turn', async () => {
  const ctx = fakeCtx()
  let rpcSignal
  const session = { current: () => binding, async claim() { return { token: 't' } } }
  const transport = {
    rpc(method, params, bound, signal) {
      rpcSignal = signal
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('disposed'), { code: 'CANCELLED' })), { once: true })
      })
    },
  }
  await registerHandoff(ctx, {
    transport, session, tool, createToolDefinition,
  })
  const controller = new AbortController()
  const pending = ctx.registered[0].call({ text: 'wait' }, { signal: controller.signal, callId: 'call-dispose' })
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(rpcSignal.aborted, false)
  // ctx.effect registered the lifetime disposer.
  assert.equal(ctx.effects.length, 1)
  ctx.effects[0]()
  await rejectsWith(pending, 'CANCELLED')
  assert.equal(rpcSignal.aborted, true)
  assert.equal(controller.signal.aborted, false)
  assert.equal(ctx.registered.length, 0)
})


test('real transport uses trusted execution.callId for handoff and cancellation while _meta.callId stays random', async () => {
  const { createServer } = await import('node:http')
  const { createDeckTransport } = await import('../lib/transport.js')
  const requests = []
  let release
  const pending = new Promise(resolve => { release = resolve })
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', async () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      requests.push(parsed)
      if (parsed.method === 'notifications/cancelled') {
        res.writeHead(202)
        res.end()
        return
      }
      if (parsed.method === 'tools/call' && parsed.id === 'exec-id-1') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          jsonrpc: '2.0', id: parsed.id,
          result: { isError: false, content: [{ type: 'text', text: '{}' }] },
        }))
        return
      }
      await pending
      try {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          jsonrpc: '2.0', id: parsed.id,
          result: { isError: false, content: [{ type: 'text', text: '{}' }] },
        }))
      } catch {}
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const transport = createDeckTransport({
    url: `http://127.0.0.1:${port}/mcp`, authorization: 'test-secret',
    webHost: '0123456789abcdef0123456789abcdef',
  })
  const ctx = fakeCtx()
  const session = { current: () => binding, async claim() { return { token: 't' } } }
  const handle = await registerHandoff(ctx, { transport, session, tool, createToolDefinition })
  const definition = ctx.registered[0]
  try {
    await definition.call({ text: 'one' }, { callId: 'exec-id-1', signal: new AbortController().signal })
    const first = requests.find(entry => entry.method === 'tools/call')
    assert.equal(first.id, 'exec-id-1')
    assert.match(first.params._meta.callId, /^[0-9a-f-]{36}$/)
    assert.notEqual(first.params._meta.callId, 'exec-id-1')

    const controller = new AbortController()
    const waiting = definition.call({ text: 'two' }, { callId: 'exec-id-2', signal: controller.signal })
    while (!requests.some(entry => entry.method === 'tools/call' && entry.id === 'exec-id-2')) {
      await new Promise(resolve => setTimeout(resolve, 2))
    }
    const second = requests.find(entry => entry.method === 'tools/call' && entry.id === 'exec-id-2')
    assert.equal(second.id, 'exec-id-2')
    assert.match(second.params._meta.callId, /^[0-9a-f-]{36}$/)
    assert.notEqual(second.params._meta.callId, 'exec-id-2')
    controller.abort()
    await new Promise(resolve => waiting.then(() => resolve(), () => resolve()))
    const cancelled = requests.find(entry => entry.method === 'notifications/cancelled')
    assert.equal(cancelled.params.requestId, 'exec-id-2')
    release()
  } finally {
    release()
    handle.dispose()
    await transport.close()
    await new Promise(resolve => server.close(resolve))
  }
})

test('handoff joins the turn signal and tracks its waiting request', async () => {
  const ctx = fakeCtx()
  const turn = new AbortController()
  const tracked = []
  const session = {
    current: () => binding,
    async claim() { return { token: 't' } },
    signal: () => turn.signal,
    track(bound, promise) { tracked.push(promise); return promise },
  }
  let rpcSignal
  const transport = {
    rpc(method, params, bound, signal) {
      rpcSignal = signal
      return new Promise((resolve, reject) => {
        if (signal.aborted) reject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' }))
        signal.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' })), { once: true })
      })
    },
  }
  await registerHandoff(ctx, { transport, session, tool, createToolDefinition })
  const pending = ctx.registered[0].call({ text: 'wait' }, { callId: 'call-track', signal: new AbortController().signal })
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(tracked.length, 1)
  assert.equal(rpcSignal.aborted, false)
  turn.abort()
  await rejectsWith(pending, 'CANCELLED')
  assert.equal(rpcSignal.aborted, true)
})

test('a listing returned after disposal cannot install a tool in the next host', async () => {
  const parent = new AbortController()
  const listed = deferred()
  const received = deferred()
  const ctx = fakeCtx()
  const installing = registerHandoff(ctx, {
    session: { current: () => binding, async claim() { throw new Error('unexpected claim') } },
    transport: { rpc() { received.resolve(); return listed.promise } },
    createToolDefinition, signal: parent.signal,
  })
  await received.promise
  parent.abort()
  listed.resolve({ tools: [tool] })
  await rejectsWith(installing, 'CANCELLED')
  assert.deepEqual(ctx.registered, [])
})

test('execution for another agent cannot use the ambient phone session', async () => {
  const ctx = fakeCtx()
  let claims = 0
  const handle = await registerHandoff(ctx, {
    session: { current: () => binding, async claim() { claims++ } },
    transport: { async rpc() { throw new Error('unexpected RPC') } }, tool, createToolDefinition,
  })
  await rejectsWith(handle.definition.call({}, {
    agent: { session: { id: 'other' } }, callId: 'foreign',
  }), 'FORBIDDEN_CONTEXT')
  assert.equal(claims, 0)
  handle.dispose()
})

test('completed requests do not retain cancellation listeners on the host signal', async () => {
  const { getEventListeners } = await import('node:events')
  const host = new AbortController()
  const ctx = fakeCtx()
  const handle = await registerHandoff(ctx, {
    session: { current: () => binding, async claim() { return { token: 'claim' } } },
    transport: { async rpc() { return { isError: false, content: [] } } },
    tool, createToolDefinition, signal: host.signal,
  })
  for (let i = 0; i < 15; i++) {
    await handle.definition.call({}, { agent: binding.agent, callId: 'call-' + i })
  }
  assert.equal(getEventListeners(host.signal, 'abort').length, 0)
  handle.dispose()
})

test('only a completed handback attaches a freshly confirmed view for this Agent', async () => {
  const ctx = fakeCtx()
  const target = { appHandle: 'android-app-' + 'a'.repeat(36), windowId: 'android-window-' + 'b'.repeat(36) }
  const caps = { methods: ['getState', 'screenshot'], window: target }
  const calls = []
  let status = 'skipped'
  let confirm = true
  ctx.tools.get = name => name === 'cua_run_code' ? {} : undefined
  ctx.tools.execute = async ({ calls: [call], agent }) => {
    assert.equal(agent, binding.agent)
    calls.push(call)
    if (confirm) caps.window = { ...target }
    return { results: [{ result: { content: [{ type: 'image', attachment: { width: 99 } }] } }] }
  }
  const { definition } = await registerHandoff(ctx, {
    session: { current: () => binding, async claim() { return { token: 't' } } },
    transport: { async rpc() { return { isError: false, content: [
      { type: 'text', text: JSON.stringify({ ok: true, outcome: status }) },
    ] } } },
    tool, createToolDefinition, current: () => caps,
  })
  const run = async args => {
    const exec = { agent: binding.agent, callId: 'return', signal: new AbortController().signal }
    const value = await definition.call(args, exec)
    return definition.projectContent(exec, { value, content: value.content, isError: false }) ?? value.content
  }
  assert.equal(definition.inputSchema.properties.observation.default, 'screenshot')
  for (status of ['skipped', 'timeout', 'aborted']) assert.equal((await run({})).length, 1)
  assert.equal(calls.length, 0)
  status = 'complete'
  const attached = await run({ message: 'private text must never enter a program' })
  assert.equal(attached.at(-1).attachment.width, 99)
  assert.equal(calls.length, 1)
  assert.match(JSON.parse(calls[0].arguments).code, /tools\.cua.*screenshot/)
  assert.doesNotMatch(calls[0].arguments, /private|launchApp|activate/)
  confirm = false
  assert.ok(!(await run({})).some(b => b.type === 'image'))
  await rejectsWith(run({ observation: 'arbitrary' }), 'INVALID_ARGS')
  assert.equal(calls.length, 2)
})
