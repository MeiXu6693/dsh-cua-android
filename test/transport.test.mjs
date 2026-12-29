import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { createDeckTransport } from '../lib/transport.js'

const WEB_HOST = '0123456789abcdef0123456789abcdef'
const AUTH = 'test-auth-secret-value'

const binding = {
  agent: { session: { id: 'session-a', header: { origin: 'user', cwd: '/work/project' } } },
  sessionId: 'session-a',
  hostId: WEB_HOST,
  cwd: '/work/project',
  origin: 'user',
}

function startServer(handler) {
  return new Promise(resolve => {
    const server = createServer((req, res) => {
      const chunks = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let parsed = null
        try { parsed = JSON.parse(raw) } catch {}
        Promise.resolve(handler({ req, res, raw, parsed })).catch(error => {
          res.writeHead(500)
          res.end(String(error))
        })
      })
    })
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        url: `http://127.0.0.1:${port}/mcp`,
        port,
        close: () => new Promise(done => server.close(done)),
      })
    })
  })
}

function reply(res, id, result) {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
}

function rejectsWith(promise, code) {
  return assert.rejects(promise, error => {
    assert.equal(error.code, code)
    return true
  })
}

function toolResult(payload, extra = {}) {
  return {
    content: [
      { type: 'text', text: JSON.stringify(payload) },
      { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
    ],
    structuredContent: { androidUse: extra.androidUse },
    isError: false,
  }
}

test('createDeckTransport rejects unauthenticated, non-loopback and non-/mcp endpoints', () => {
  const base = { url: 'http://127.0.0.1:1/mcp', authorization: AUTH, webHost: WEB_HOST }
  assert.throws(() => createDeckTransport({ ...base, url: 'https://127.0.0.1:1/mcp' }), /HTTP loopback/)
  assert.throws(() => createDeckTransport({ ...base, url: 'http://example.com/mcp' }), /loopback/)
  assert.throws(() => createDeckTransport({ ...base, url: 'http://127.0.0.1:1/other' }), /\/mcp/)
  assert.throws(() => createDeckTransport({ ...base, url: 'http://user:pass@127.0.0.1:1/mcp' }), /credentials/)
  assert.throws(() => createDeckTransport({ ...base, authorization: '' }), /authorization/)
  assert.throws(() => createDeckTransport({ ...base, webHost: 'not-a-host' }), /host id/)
  // localhost and IPv6 loopback are accepted loopback forms.
  assert.equal(typeof createDeckTransport({ ...base, url: 'http://localhost:1/mcp' }).rpc, 'function')
  assert.equal(typeof createDeckTransport({ ...base, url: 'http://[::1]:1/mcp' }).rpc, 'function')
})

test('rpc sends authenticated signed web headers and validates reply id', async () => {
  const seen = []
  const server = await startServer(({ req, raw, parsed, res }) => {
    seen.push({ headers: req.headers, raw, parsed })
    reply(res, parsed.id, { schemaVersion: 1, tools: [] })
  })
  const transport = createDeckTransport({ url: server.url, authorization: AUTH, webHost: WEB_HOST })
  try {
    const caps = await transport.rpc('phone/capabilities', {}, binding)
    assert.deepEqual(caps, { schemaVersion: 1, tools: [] })
    assert.equal(seen.length, 1)
    const { headers, raw, parsed } = seen[0]
    assert.equal(headers.authorization, AUTH)
    assert.equal(headers['x-deck-session'], `${WEB_HOST}.session-a`)
    assert.equal(headers['x-deck-cwd'], undefined)
    assert.equal(headers['x-deck-tool-scope'], 'automatic')
    assert.equal(headers['x-deck-signature'], createHmac('sha256', AUTH).update(raw).digest('hex'))
    assert.equal(parsed.method, 'phone/capabilities')
    assert.equal(parsed.params && Object.keys(parsed.params).length, 0)
    assert.equal(typeof parsed.id, 'string')
    assert.equal(JSON.stringify(parsed).includes(AUTH), false)
  } finally {
    await transport.close()
    await server.close()
  }
})

test('Unicode workspaces stay in the session and never enter HTTP headers', async () => {
  const cwd = '/workspace/storage/下载/最近的文件 🐳'
  const local = { ...binding, cwd, agent: { session: { id: binding.sessionId, header: { cwd, origin: 'user' } } } }
  const server = await startServer(({ req, parsed, res }) => {
    assert.equal(req.headers['x-deck-cwd'], undefined)
    assert.equal(req.headers['x-deck-session'], WEB_HOST + '.session-a')
    reply(res, parsed.id, { schemaVersion: 1, tools: [] })
  })
  const transport = createDeckTransport({ url: server.url, authorization: AUTH, webHost: WEB_HOST })
  try {
    assert.deepEqual(await transport.rpc('phone/capabilities', {}, local), { schemaVersion: 1, tools: [] })
    await rejectsWith(transport.rpc('phone/capabilities', {}, { ...local, cwd: '/elsewhere' }), 'INVALID_BINDING')
  } finally {
    await transport.close()
    await server.close()
  }
})

test('rpc rejects mismatched ids, invalid JSON, HTTP failures and oversized responses', async () => {
  let mode = 'id'
  const server = await startServer(({ parsed, res }) => {
    if (mode === 'id') {
      reply(res, 'wrong-id', { ok: true })
    } else if (mode === 'json') {
      res.writeHead(200)
      res.end('{not json')
    } else if (mode === 'status') {
      res.writeHead(503)
      res.end('unavailable')
    } else if (mode === 'large') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { data: 'x'.repeat(5000) } }))
    } else if (mode === 'rpcerror') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        jsonrpc: '2.0', id: parsed.id,
        error: { code: -32000, message: `bad token ${AUTH}` },
      }))
    }
  })
  const transport = createDeckTransport({
    url: server.url, authorization: AUTH, webHost: WEB_HOST, maxResponseBytes: 1024,
  })
  try {
    await rejectsWith(transport.rpc('phone/capabilities', {}, binding), 'ID_MISMATCH')
    mode = 'json'
    await rejectsWith(transport.rpc('phone/capabilities', {}, binding), 'INVALID_RESPONSE')
    mode = 'status'
    await rejectsWith(transport.rpc('phone/capabilities', {}, binding), 'HTTP_STATUS')
    mode = 'large'
    await rejectsWith(transport.rpc('phone/capabilities', {}, binding), 'RESPONSE_LIMIT')
    mode = 'rpcerror'
    await assert.rejects(transport.rpc('phone/capabilities', {}, binding), error => {
      assert.equal(error.code, 'RPC_-32000')
      assert.equal(error.message.includes(AUTH), false)
      return true
    })
    await rejectsWith(transport.rpc('phone/capabilities', {}, {
      ...binding,
      agent: { session: { id: 'session-a', header: { origin: 'subagent', cwd: '/work' } } },
    }), 'FORBIDDEN_ORIGIN')
    await rejectsWith(transport.rpc('phone/capabilities', {}, {
      ...binding,
      agent: { session: { id: 'session-a', header: { origin: 'user', cwd: 'relative' } } },
    }), 'INVALID_BINDING')
    await rejectsWith(transport.rpc('phone/capabilities', {}, {
      ...binding, hostId: 'ffffffffffffffffffffffffffffffff',
    }), 'INVALID_BINDING')
  } finally {
    await transport.close()
    await server.close()
  }
})

test('call returns parsed content, images and androidUse and sends trusted expected metadata', async () => {
  const seen = []
  const expected = {
    package: 'com.example.probe', user: 0, displayId: 2, generation: 4,
    windowId: 'win-1', displayWidth: 1000, displayHeight: 2000,
    bounds: { x: 100, y: 200, width: 600, height: 800 },
  }
  const server = await startServer(({ parsed, res }) => {
    seen.push(parsed)
    if (parsed.params.name === 'phone_tap') {
      reply(res, parsed.id, toolResult(
        { ok: true, dispatched: true },
        { androidUse: expected },
      ))
    } else if (parsed.params.name === 'phone_scroll') {
      reply(res, parsed.id, {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'stale_snapshot' }) }],
      })
    } else {
      reply(res, parsed.id, {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify({ ok: true }) }],
      })
    }
  })
  const transport = createDeckTransport({ url: server.url, authorization: AUTH, webHost: WEB_HOST })
  try {
    const trusted = { ...binding, androidUse: expected }
    const result = await transport.call('phone_tap', {
      x: 400, y: 300, _meta: { androidUse: { package: 'fake' }, callId: 'fake' },
    }, trusted)
    assert.deepEqual(result, {
      content: { ok: true, dispatched: true },
      images: [{ data: 'iVBORw0KGgo=', mimeType: 'image/png' }],
      androidUse: expected,
    })
    const sent = seen[0]
    assert.equal(sent.method, 'tools/call')
    assert.equal(sent.params.name, 'phone_tap')
    assert.deepEqual(sent.params.arguments, { x: 400, y: 300 })
    assert.deepEqual(sent.params._meta.androidUse, expected)
    assert.match(sent.params._meta.callId, /^[0-9a-f-]{36}$/)

    const second = await transport.call('phone_tap', { x: 1, y: 2 }, trusted)
    assert.deepEqual(second.androidUse, expected)
    assert.notEqual(seen[1].params._meta.callId, seen[0].params._meta.callId)
    const noMeta = await transport.call('phone_list_elements', {}, binding)
    assert.equal('androidUse' in noMeta, true)
    assert.equal(noMeta.androidUse, undefined)
    assert.equal('androidUse' in seen[2].params._meta, false)
    const selected = { ...trusted, cuaApplicationId: 'a'.repeat(64) }
    await transport.call('phone_list_elements', { _meta: { windowOnly: true } }, selected)
    assert.equal('windowOnly' in seen[3].params._meta, false)
    await transport.call('phone_list_elements', {}, { ...selected, windowOnly: true })
    assert.equal(seen[4].params._meta.windowOnly, true)
    assert.deepEqual(seen[4].params.arguments, {})
    const tap = { ref: '@e4', snapshotId: 'p2', clicks: 1 }
    await transport.call('phone_tap', { ...tap, _meta: { refSystemInput: true } }, selected)
    assert.equal('refSystemInput' in seen[5].params._meta, false)
    await transport.call('phone_tap', tap, { ...selected, refSystemInput: true })
    assert.equal(seen[6].params._meta.refSystemInput, true)
    await transport.call('phone_tap', { x: 1, y: 2 }, { ...selected, refSystemInput: true })
    assert.equal('refSystemInput' in seen[7].params._meta, false)
    await transport.call('phone_tap', { ...tap, _meta: { nativeAction: 'ACTION_LONG_CLICK' } }, selected)
    assert.equal('nativeAction' in seen[8].params._meta, false)
    await transport.call('phone_tap', tap, { ...selected, refSystemInput: false, nativeAction: 'ACTION_LONG_CLICK' })
    assert.equal(seen[9].params._meta.nativeAction, 'ACTION_LONG_CLICK')

    await assert.rejects(transport.call('phone_scroll', {}, binding), error => {
      assert.equal(error.code, 'stale_snapshot')
      assert.equal(error.message.includes('stale_snapshot'), true)
      return true
    })
    await rejectsWith(transport.call('phone_system_command', {}, binding), 'UNSUPPORTED_TOOL')
    await rejectsWith(transport.call('shell_exec', {}, binding), 'UNSUPPORTED_TOOL')
    await rejectsWith(transport.call('phone_noop', {}, binding), 'UNSUPPORTED_TOOL')
    await rejectsWith(transport.call('hand_to_user', {}, binding), 'UNSUPPORTED_TOOL')
    await rejectsWith(transport.rpc('unknown/method', {}, binding), 'UNSUPPORTED_METHOD')
    await rejectsWith(transport.rpc('tools/call', { name: 'phone_noop' }, binding), 'UNSUPPORTED_TOOL')
    await rejectsWith(transport.call('phone_tap', null, binding), 'INVALID_ARGS')
    await rejectsWith(transport.call('phone_tap', { x: 1 }, binding, AbortSignal.abort()), 'CANCELLED')
  } finally {
    await transport.close()
    await server.close()
  }
})

test('runtime errors never expose credentials or private payload text', async () => {
  const server = await startServer(({ req, res, parsed }) => {
    if (req.headers['x-deck-test'] === 'slow') return
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      jsonrpc: '2.0', id: parsed.id,
      result: {
        isError: true,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: false, error: 'protected_content',
            message: `secret ${AUTH} private maybe`, data: 'A'.repeat(2000),
          }),
        }],
      },
    }))
  })
  const transport = createDeckTransport({ url: server.url, authorization: AUTH, webHost: WEB_HOST })
  try {
    await assert.rejects(transport.call('phone_list_elements', {}, binding), error => {
      assert.equal(error.code, 'protected_content')
      assert.equal(error.message.includes(AUTH), false)
      assert.equal(error.message.includes('private maybe'), false)
      assert.equal(error.message.includes('AAAA'), false)
      return true
    })
    await assert.rejects(transport.call('phone_tap', { x: 1, y: 1 }, binding, {
      aborted: true, addEventListener() {},
    }), error => {
      assert.equal(error.code, 'CANCELLED')
      assert.equal(error.message.includes(AUTH), false)
      return true
    })
  } finally {
    await transport.close()
    await server.close()
  }
})

test('Deck action refusals carry fixed actionable guidance without echoing payload text', async () => {
  const server = await startServer(({ parsed, res }) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      jsonrpc: '2.0', id: parsed.id,
      result: {
        isError: true,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: false, error: 'approval_unavailable',
            agentMessage: 'Deck refused this step before execution: the action was NOT executed. Do not retry; call hand_to_user with reason="payment".',
            message: `secret ${AUTH} raw screen text`,
          }),
        }],
      },
    }))
  })
  const transport = createDeckTransport({ url: server.url, authorization: AUTH, webHost: WEB_HOST })
  try {
    await assert.rejects(transport.call('phone_tap', {}, binding), error => {
      assert.equal(error.code, 'approval_unavailable')
      assert.match(error.message, /hand_to_user/)
      assert.match(error.message, /payment/)
      assert.equal(error.message.includes(AUTH), false)
      assert.equal(error.message.includes('raw screen text'), false)
      return true
    })
  } finally {
    await transport.close()
    await server.close()
  }
})

test('abort sends notifications/cancelled with the real request id and no late result', async () => {
  const requests = []
  let releaseLate
  const late = new Promise(resolve => { releaseLate = resolve })
  const server = await startServer(async ({ parsed, res }) => {
    requests.push(parsed)
    if (parsed.method === 'notifications/cancelled') {
      res.writeHead(202)
      res.end()
      return
    }
    if (parsed.params.name === 'phone_tap') {
      await late
      try { reply(res, parsed.id, toolResult({ ok: true, dispatched: true })) } catch {}
    }
  })
  const transport = createDeckTransport({ url: server.url, authorization: AUTH, webHost: WEB_HOST })
  try {
    const controller = new AbortController()
    const pending = transport.call('phone_tap', { x: 10, y: 20 }, binding, controller.signal)
    while (requests.length === 0) await new Promise(resolve => setTimeout(resolve, 5))
    const callRequest = requests[0]
    controller.abort()
    await rejectsWith(pending, 'CANCELLED')
    while (requests.length < 2) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(requests[1].method, 'notifications/cancelled')
    assert.equal(requests[1].params.requestId, callRequest.id)
    releaseLate()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(requests.length, 2)

    const pre = new AbortController()
    pre.abort()
    await rejectsWith(transport.rpc('deck/claimTurn', { token: 't' }, binding, pre.signal), 'CANCELLED')
    assert.equal(requests.length, 2)
  } finally {
    await transport.close()
    await server.close()
  }
})

test('write tool actions are never retried after transport failure', async () => {
  let count = 0
  const server = await startServer(({ res, parsed }) => {
    count += 1
    if (parsed.method === 'tools/call') {
      res.writeHead(502)
      res.end('bad gateway')
    }
  })
  const transport = createDeckTransport({ url: server.url, authorization: AUTH, webHost: WEB_HOST })
  try {
    await rejectsWith(transport.call('phone_tap', { x: 300, y: 400 }, binding), 'HTTP_STATUS')
    assert.equal(count, 1)
    await rejectsWith(transport.call('phone_type_text', { text: 'private' }, binding), 'HTTP_STATUS')
    assert.equal(count, 2)
  } finally {
    await transport.close()
    await server.close()
  }
})

test('close aborts in-flight requests and rejects later calls', async () => {
  const requests = []
  const server = await startServer(({ parsed, res }) => {
    requests.push(parsed)
    if (parsed.method === 'notifications/cancelled') {
      res.writeHead(202)
      res.end()
    }
    // Leave ordinary calls pending.
  })
  const transport = createDeckTransport({ url: server.url, authorization: AUTH, webHost: WEB_HOST })
  try {
    const pending = transport.call('phone_tap', { x: 1, y: 2 }, binding)
    while (requests.length === 0) await new Promise(resolve => setTimeout(resolve, 5))
    const closing = transport.close()
    await rejectsWith(pending, 'CLOSED')
    await closing
    await rejectsWith(transport.call('phone_tap', { x: 1, y: 2 }, binding), 'CLOSED')
    await rejectsWith(transport.rpc('phone/capabilities', {}, binding), 'CLOSED')
  } finally {
    await transport.close()
    await server.close()
  }
})

test('Deck agentMessage is forwarded while raw tool text stays hidden', async () => {
  const payloads = {
    setup: {
      ok: false, error: 'phone_setup_required', reason: 'not_connected',
      agentMessage: 'Phone control is not connected. Ask the user to complete phone control connection and retry.',
      message: `secret ${AUTH} private raw text`,
    },
    refusal: {
      ok: false, error: 'approval_unavailable',
      agentMessage: 'Deck refused this step. Call hand_to_user with reason="payment".',
      message: 'private raw text',
    },
    missing: {
      ok: false, error: 'phone_setup_required', reason: 'backend_not_ready',
      message: 'private raw text',
    },
  }
  let mode = 'setup'
  const server = await startServer(({ parsed, res }) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      jsonrpc: '2.0', id: parsed.id,
      result: {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(payloads[mode]) }],
      },
    }))
  })
  const transport = createDeckTransport({ url: server.url, authorization: AUTH, webHost: WEB_HOST })
  try {
    for (const [key, expected] of Object.entries({
      setup: 'Phone control is not connected. Ask the user to complete phone control connection and retry.',
      refusal: 'Deck refused this step. Call hand_to_user with reason="payment".',
    })) {
      mode = key
      await assert.rejects(transport.call('phone_list_elements', {}, binding), error => {
        assert.equal(error.code, payloads[key].error)
        assert.equal(error.message, expected)
        assert.equal(error.message.includes(AUTH), false)
        assert.equal(error.message.includes('private raw text'), false)
        return true
      })
    }
    mode = 'missing'
    await assert.rejects(transport.call('phone_list_elements', {}, binding), error => {
      assert.equal(error.code, 'phone_setup_required')
      assert.equal(error.message, 'Deck MCP tool call failed (phone_setup_required)')
      assert.equal(error.message.includes('private raw text'), false)
      return true
    })
  } finally {
    await transport.close()
    await server.close()
  }
})
