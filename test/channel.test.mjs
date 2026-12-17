import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import { createNativeChannel } from '../lib/cua/channel.js'

const binding = { agent: { session: { id: 'session-a' } }, sessionId: 'session-a' }

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function collector(channel) {
  const lines = []
  let buffer = ''
  channel.stdout.setEncoding('utf8')
  channel.stdout.on('data', chunk => {
    buffer += chunk
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      lines.push(JSON.parse(line))
    }
  })
  return {
    lines,
    async waitFor(predicate, timeoutMs = 1000) {
      const start = Date.now()
      while (!predicate(lines)) {
        if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for channel output')
        await new Promise(resolve => setTimeout(resolve, 2))
      }
      return lines
    },
  }
}

test('channel processes JSONL requests and returns results using the fixed binding', async () => {
  const seen = []
  const channel = createNativeChannel(binding, async (bound, request, signal) => {
    seen.push({ bound, request, aborted: signal.aborted })
    return { ok: true, method: request.method, value: request.params.value }
  })
  const out = collector(channel)
  channel.stdin.write(JSON.stringify({ id: 'req-1', method: 'getState', params: { value: 7 } }) + '\n')
  await out.waitFor(lines => lines.length === 1)
  assert.deepEqual(out.lines[0], { id: 'req-1', result: { ok: true, method: 'getState', value: 7 } })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].bound, binding)
  assert.deepEqual(seen[0].request, { id: 'req-1', method: 'getState', params: { value: 7 } })
  assert.equal(seen[0].aborted, false)
  await channel.close()
  await channel.waitForClose()
})

test('channel handles split and glued frames with single in-flight enforcement', async () => {
  const first = deferred()
  const calls = []
  const channel = createNativeChannel(binding, (bound, request) => {
    calls.push(request.id)
    if (request.id === 'first') return first.promise
    return { ok: true }
  })
  const out = collector(channel)
  const line = JSON.stringify({ id: 'first', method: 'click', params: {} }) + '\n'
  channel.stdin.write(line.slice(0, 10))
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(calls.length, 0)
  channel.stdin.write(line.slice(10))
  await out.waitFor(lines => false, 20).catch(() => {})
  assert.deepEqual(calls, ['first'])
  const second = JSON.stringify({ id: 'second', method: 'click', params: {} }) + '\n'
  channel.stdin.write(second)
  await out.waitFor(lines => lines.length === 1)
  assert.equal(out.lines[0].id, 'second')
  assert.equal(out.lines[0].error.code, 'NATIVE_BUSY')
  first.resolve({ ok: true, id: 1 })
  await out.waitFor(lines => lines.length === 2)
  assert.deepEqual(out.lines[1], { id: 'first', result: { ok: true, id: 1 } })
  assert.deepEqual(calls, ['first'])

  // Two complete frames glued in a single chunk are parsed separately.
  channel.stdin.write(
    JSON.stringify({ id: 'third', method: 'click', params: {} }) + '\n' +
    JSON.stringify({ id: 'fourth', method: 'getState', params: {} }) + '\n',
  )
  await out.waitFor(lines => lines.length === 4)
  const third = out.lines.find(item => item.id === 'third')
  const fourth = out.lines.find(item => item.id === 'fourth')
  assert.deepEqual(third, { id: 'third', result: { ok: true } })
  assert.equal(fourth.error.code, 'NATIVE_BUSY')
  await channel.close()
})

test('cancel aborts the operation, replies once and ignores late replies', async () => {
  const gate = deferred()
  let aborted = false
  const calls = []
  const channel = createNativeChannel(binding, (bound, request, signal) => {
    calls.push(request.id)
    if (request.id === 'slow') {
      signal.addEventListener('abort', () => { aborted = true }, { once: true })
      return gate.promise
    }
    return { ok: true, after: request.id }
  })
  const out = collector(channel)
  channel.stdin.write(JSON.stringify({ id: 'slow', method: 'screenshot', params: {} }) + '\n')
  await new Promise(resolve => setTimeout(resolve, 5))
  channel.stdin.write(JSON.stringify({ type: 'cancel', id: 'slow' }) + '\n')
  await out.waitFor(lines => lines.length === 1)
  assert.equal(aborted, true)
  assert.equal(out.lines[0].id, 'slow')
  assert.equal(out.lines[0].error.code, 'NATIVE_CANCELLED')
  gate.resolve({ ok: true, late: true })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(out.lines.length, 1)

  channel.stdin.write(JSON.stringify({ id: 'next', method: 'click', params: {} }) + '\n')
  await out.waitFor(lines => lines.length === 2)
  assert.deepEqual(out.lines[1], { id: 'next', result: { ok: true, after: 'next' } })
  assert.deepEqual(calls, ['slow', 'next'])
  await channel.close()
})

test('dispatch failures serialize safe errors without leaking message content', async () => {
  const channel = createNativeChannel(binding, (bound, request) => {
    if (request.id === 'code') {
      const error = new Error('bad\ninput ' + 'A'.repeat(1000))
      error.code = 'STALE_SNAPSHOT'
      throw error
    }
    throw new Error('plain failure')
  })
  const out = collector(channel)
  channel.stdin.write(JSON.stringify({ id: 'code', method: 'click', params: {} }) + '\n')
  await out.waitFor(lines => lines.length === 1)
  assert.equal(out.lines[0].error.code, 'STALE_SNAPSHOT')
  assert.equal(out.lines[0].error.message.includes('\n'), false)
  assert.equal(out.lines[0].error.message.length <= 500, true)
  channel.stdin.write(JSON.stringify({ id: 'plain', method: 'click', params: {} }) + '\n')
  await out.waitFor(lines => lines.length === 2)
  assert.deepEqual(out.lines[1].error, { code: 'NATIVE_ERROR', message: 'plain failure' })
  await channel.close()
})

test('channel enforces request and response byte limits', async () => {
  let dispatched = 0
  const rejected = createNativeChannel(binding, () => {
    dispatched += 1
    return { ok: true }
  }, { maxRequestBytes: 80 })
  const big = JSON.stringify({ id: 'x', method: 'click', params: { text: 'a'.repeat(200) } }) + '\n'
  rejected.stdin.write(big)
  await assert.rejects(rejected.waitForClose(), error => error.code === 'NATIVE_REQUEST_LIMIT')
  await assert.rejects(rejected.done, error => error.code === 'NATIVE_REQUEST_LIMIT')
  assert.equal(dispatched, 0)

  const bigResponse = createNativeChannel(binding, () => ({ data: 'x'.repeat(500) }), {
    maxResponseBytes: 120,
  })
  const out = collector(bigResponse)
  bigResponse.stdin.write(JSON.stringify({ id: 'r1', method: 'screenshot', params: {} }) + '\n')
  await out.waitFor(lines => lines.length === 1)
  assert.equal(out.lines[0].error.code, 'NATIVE_RESPONSE_LIMIT')
  await assert.rejects(bigResponse.waitForClose(), error => error.code === 'NATIVE_RESPONSE_LIMIT')

  assert.throws(() => createNativeChannel(binding, () => ({}), { maxResponseBytes: 0 }), TypeError)
  assert.throws(() => createNativeChannel(null, () => ({})), TypeError)
  assert.throws(() => createNativeChannel(binding, null), TypeError)
  assert.throws(() => createNativeChannel(binding, () => ({}), { maxRequestBytes: -1 }), TypeError)
})

test('malformed JSONL and invalid UTF-8 fail closed without dispatch', async () => {
  for (const [label, bytes] of [
    ['invalid json', Buffer.from('{nope}\n')],
    ['empty line', Buffer.from('\n')],
    ['missing id', Buffer.from(JSON.stringify({ method: 'click', params: {} }) + '\n')],
    ['bad method', Buffer.from(JSON.stringify({ id: 'a', method: 'bad method!', params: {} }) + '\n')],
    ['array frame', Buffer.from('[1,2,3]\n')],
    ['unknown control', Buffer.from(JSON.stringify({ type: 'dispatch', id: 'a' }) + '\n')],
    ['invalid utf8', Buffer.from([0xff, 0xfe, 0x0a])],
  ]) {
    let calls = 0
    const channel = createNativeChannel(binding, () => { calls += 1; return {} })
    const out = collector(channel)
    channel.stdin.write(bytes)
    await assert.rejects(channel.waitForClose(), error => error.code === 'NATIVE_PROTOCOL', label)
    assert.equal(calls, 0, label)
    assert.equal(out.lines.length, 0, label)
  }
})

test('close aborts active dispatch, waits for cleanup and ignores late output', async () => {
  const gate = deferred()
  let aborted = false
  const channel = createNativeChannel(binding, (bound, request, signal) => {
    signal.addEventListener('abort', () => {
      aborted = true
      gate.resolve({ ok: true, late: true })
    }, { once: true })
    return gate.promise
  })
  const out = collector(channel)
  channel.stdin.write(JSON.stringify({ id: 'active', method: 'screenshot', params: {} }) + '\n')
  await new Promise(resolve => setTimeout(resolve, 5))
  const closing = channel.close()
  await closing
  assert.equal(aborted, true)
  await channel.waitForClose()
  assert.equal(out.lines.length, 0)
  // Writes after close are ignored.
  channel.stdin.write(JSON.stringify({ id: 'late', method: 'click', params: {} }) + '\n')
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(out.lines.length, 0)
  await channel.close()
})
