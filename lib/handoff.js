/** Register only the original mcp__deck_phone__hand_to_user user-wait tool. */
import { randomUUID } from 'node:crypto'

function fail(code, message, cause) {
  const error = new Error(message)
  error.code = code
  if (cause !== undefined) error.cause = cause
  return error
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function mergeSignals(signals) {
  return AbortSignal.any(signals.filter(Boolean))
}

function checkActive(signal) {
  if (signal?.aborted) throw fail('CANCELLED', 'Handoff cancelled')
}

async function resolveMcp(options) {
  if (options.mcpClient && typeof options.mcpClient.createMcpToolDefinition === 'function') {
    return options.mcpClient
  }
  if (typeof options.createToolDefinition === 'function') {
    return { createMcpToolDefinition: options.createToolDefinition }
  }
  let module
  try {
    module = await import('@deepseek-ai/dsh-mcp-client')
  } catch (error) {
    throw fail('MCP_CLIENT_UNAVAILABLE', 'The host MCP client is unavailable for handoff registration', error)
  }
  if (!module || typeof module.createMcpToolDefinition !== 'function') {
    throw fail('MCP_CLIENT_UNAVAILABLE', 'The host MCP client lacks createMcpToolDefinition')
  }
  return module
}

async function fetchHandoffTool(transport, binding, options) {
  const timeoutMs = Number.isFinite(options.discoveryTimeoutMs) && options.discoveryTimeoutMs > 0
    ? options.discoveryTimeoutMs
    : 5000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(fail('TIMEOUT', 'Handoff tool discovery timed out')), timeoutMs)
  const signal = mergeSignals([options.signal, controller.signal])
  try {
    const listed = await transport.rpc('tools/list', {}, { ...binding, toolScope: 'user' }, signal)
    checkActive(signal)
    if (!isObject(listed) || !Array.isArray(listed.tools)) {
      throw fail('HANDOFF_TOOL_MISSING', 'Android returned an invalid handoff tool listing')
    }
    const tool = listed.tools.find(entry => isObject(entry) && entry.name === 'hand_to_user')
    if (!tool) {
      throw fail('HANDOFF_TOOL_MISSING', 'Android did not offer the hand_to_user tool')
    }
    // The device descriptor covers SDK tasks too. Interactive DSH has its own
    // question and approval tools, and the handoff call itself waits for completion.
    return { ...tool, description:
      'Hand the phone to the user once for a step only they can perform on the screen, such as signing in, entering a code or completing a payment. ' +
      'Say what to do and where. Never ask for passwords or codes in chat. Use ordinary questions for choices and the existing approvals for permissions. ' +
      'This call waits for the user to return control. Do not ask separately to take over or confirm completion. ' +
      'After return, observe the current screen first and verify the outcome even if inputCount is zero. Never replay uncertain input, especially payments. ' +
      'A timeout or skip is not completion. Do not request another handoff for the same step unless the user asks.' }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Register only the original user handoff MCP tool, sharing session binding and lease.
 * @param ctx - Host plugin context with tools registration.
 * @param options - Transport, session manager, optional tool descriptor and binding.
 * @returns Registered tool name, definition and disposer.
 */
export async function registerHandoff(ctx, options) {
  if (!isObject(ctx) || !isObject(ctx.tools) || typeof ctx.tools.register !== 'function') {
    throw fail('INVALID_OPTIONS', 'registerHandoff requires a host context with tools.register')
  }
  if (!isObject(options)) {
    throw fail('INVALID_OPTIONS', 'registerHandoff options are required')
  }
  const transport = options.transport
  const session = options.session
  if (!isObject(transport) || typeof transport.rpc !== 'function') {
    throw fail('INVALID_OPTIONS', 'registerHandoff requires the Deck transport')
  }
  if (!isObject(session) || typeof session.claim !== 'function') {
    throw fail('INVALID_OPTIONS', 'registerHandoff requires the session manager')
  }
  if (options.tool !== undefined && (!isObject(options.tool) || options.tool.name !== 'hand_to_user')) {
    throw fail('INVALID_OPTIONS', 'Only the original hand_to_user tool may be registered')
  }
  checkActive(options.signal)
  const mcp = await resolveMcp(options)
  checkActive(options.signal)
  let tool = options.tool
  if (!tool) {
    let binding = options.binding
    if (!binding && options.agent && typeof session.bindingFor === 'function') {
      binding = session.bindingFor(options.agent)
    }
    if (!binding && typeof session.current === 'function') binding = session.current()
    if (!binding) {
      throw fail('HANDOFF_TOOL_REQUIRED', 'Handoff tool metadata or a trusted binding is required')
    }
    tool = await fetchHandoffTool(transport, binding, options)
  }
  if (!isObject(tool) || tool.name !== 'hand_to_user') {
    throw fail('INVALID_OPTIONS', 'Only the original hand_to_user tool may be registered')
  }
  const lifetime = new AbortController()
  const exposedName = 'mcp__deck_phone__hand_to_user'
  let disposeRegistered
  const config = {
    name: exposedName,
    rawName: 'hand_to_user',
    description: typeof tool.description === 'string' ? tool.description : '',
    inputSchema: isObject(tool.inputSchema) ? tool.inputSchema : { type: 'object' },
    async call(args, execution) {
      if (!isObject(args)) {
        throw fail('INVALID_ARGS', 'hand_to_user arguments must be an object')
      }
      let binding = options.binding
      if (!binding && typeof session.current === 'function') binding = session.current()
      if (!binding && isObject(execution) && isObject(execution.agent) &&
          typeof session.bindingFor === 'function') {
        binding = session.bindingFor(execution.agent)
      }
      if ((execution?.agent && execution.agent !== binding?.agent) ||
          (options.visible && (!execution?.agent || !options.visible(execution.agent)))) {
        throw fail('FORBIDDEN_CONTEXT', 'Handoff requires the calling Agent session')
      }
      const turnSignal = binding && typeof session.signal === 'function'
        ? session.signal(binding)
        : undefined
      const signal = mergeSignals([
        lifetime.signal,
        options.signal,
        isObject(execution) ? execution.signal : undefined,
        turnSignal,
      ])
      checkActive(signal)
      const callId = isObject(execution) ? execution.callId : undefined
      if (typeof callId !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/.test(callId)) {
        throw fail('INVALID_EXECUTION', 'hand_to_user requires a trusted tool execution callId')
      }
      if (!binding) {
        throw fail('FORBIDDEN_CONTEXT', 'hand_to_user requires a trusted interactive Agent session')
      }
      const claim = await session.claim(binding, signal)
      if (typeof claim?.token !== 'string' || !claim.token) {
        throw fail('INVALID_BINDING', 'A claimed Android turn is required')
      }
      const activeTurnSignal = typeof session.signal === 'function'
        ? session.signal(binding)
        : undefined
      const activeSignal = mergeSignals([signal, activeTurnSignal])
      checkActive(activeSignal)
      const cleanArgs = { ...args }
      delete cleanArgs._meta
      const params = {
        name: 'hand_to_user',
        arguments: cleanArgs,
        _meta: { callId: randomUUID(), turnToken: claim.token },
      }
      const bound = { ...binding, toolScope: 'user' }
      const promise = typeof transport.rpcWithId === 'function'
        ? transport.rpcWithId('tools/call', params, bound, activeSignal, callId)
        : transport.rpc('tools/call', params, bound, activeSignal)
      if (typeof session.track === 'function') session.track(binding, promise)
      return promise
    },
  }
  const definition = mcp.createMcpToolDefinition(ctx, config)
  if (!definition) {
    throw fail('HANDOFF_UNAVAILABLE', 'Could not create the handoff tool definition')
  }
  checkActive(options.signal)
  const visible = agent => agent === undefined || options.visible(agent)
  const registered = options.visible ? ctx.tools.include({
    get: (name, agent) => name === exposedName && visible(agent) ? definition : undefined,
    getAll: agent => visible(agent) ? [definition] : [],
  }) : ctx.tools.register(definition)
  if (typeof registered === 'function') disposeRegistered = registered

  function dispose() {
    lifetime.abort(fail('CANCELLED', 'Handoff tool was disposed'))
    if (typeof disposeRegistered === 'function') {
      try { disposeRegistered() } catch {}
      disposeRegistered = undefined
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => { dispose() })
  }
  return { name: exposedName, definition, dispose }
}
