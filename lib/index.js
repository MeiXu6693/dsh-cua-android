/** Android Use Cordis plugin: wires transport, session leases, handoff and the real CUA provider. */
import { createDeckTransport } from './transport.js'
import { createSessionManager } from './session.js'
import { createDispatcher } from './cua/operations.js'
import { installAndroidProvider } from './cua/provider.js'
import { registerHandoff } from './handoff.js'

export const name = 'dsh-cua-android'
export const inject = ['tools', 'systemPrompt', 'agents']

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readConfig(config) {
  const input = isObject(config) ? config : {}
  const env = process.env
  const enabled = input.enabled !== false &&
    input.webBinding !== false &&
    env.DECK_WEB_PHONE_BINDING === '1'
  const url = input.url !== undefined ? input.url
    : input.deckPhoneMcpUrl !== undefined ? input.deckPhoneMcpUrl
      : env.DECK_PHONE_MCP_URL
  const authorization = input.authorization !== undefined ? input.authorization
    : input.auth !== undefined ? input.auth
      : env.DECK_PHONE_MCP_AUTH
  const webHost = input.webHost !== undefined ? input.webHost
    : input.hostId !== undefined ? input.hostId
      : env.DECK_WEB_HOST_ID
  return { input, enabled, url, authorization, webHost }
}

/** Trusted host bridge service injected by dsh-deck-bridge; never read from env here. */
function hostBridgeOf(ctx) {
  if (!isObject(ctx)) return undefined
  if (typeof ctx.get === 'function') {
    try {
      const value = ctx.get('deckPhoneBridge')
      if (isObject(value) && typeof value.open === 'function') return value
    } catch {
      // Missing service simply falls back to explicit config/env for standalone hosts.
    }
  }
  try {
    const direct = ctx.deckPhoneBridge
    return isObject(direct) && typeof direct.open === 'function' ? direct : undefined
  } catch {
    return undefined
  }
}

async function startAndroidUse(ctx, config) {
  if (!isObject(ctx)) throw new TypeError('dsh-cua-android requires a host context')
  const input = isObject(config) ? config : {}
  if (input.enabled === false) return { enabled: false, reason: 'disabled' }
  const hostBridge = hostBridgeOf(ctx)
  let transport
  let webHost
  if (hostBridge !== undefined) {
    let opened
    try {
      opened = hostBridge.open()
    } catch {
      return { enabled: false, reason: 'incomplete-config' }
    }
    transport = isObject(opened) ? opened.transport : undefined
    webHost = isObject(opened) ? opened.webHost : undefined
    if (!isObject(transport) || typeof transport.close !== 'function' ||
        typeof webHost !== 'string' || webHost.length === 0) {
      try { transport?.close?.() } catch {}
      return { enabled: false, reason: 'incomplete-config' }
    }
  } else {
    const { input: fallbackInput, enabled, url, authorization, webHost: configHost } = readConfig(config)
    if (!enabled) return { enabled: false, reason: 'disabled' }
    if (typeof url !== 'string' || url.length === 0 ||
        typeof authorization !== 'string' || authorization.length === 0 ||
        typeof configHost !== 'string' || configHost.length === 0) {
      return { enabled: false, reason: 'incomplete-config' }
    }
    webHost = configHost
    const transportOptions = { url, authorization, webHost }
    if (fallbackInput.signingSecret !== undefined) transportOptions.signingSecret = fallbackInput.signingSecret
    for (const key of ['maxRequestBytes', 'maxResponseBytes', 'cancelTimeoutMs', 'timeoutMs']) {
      if (fallbackInput[key] !== undefined) transportOptions[key] = fallbackInput[key]
    }
    transport = createDeckTransport(transportOptions)
  }
  let session
  let dispatcher
  let provider
  let handoff
  let handoffStarting = false
  let active = true
  const logger = ctx.logger
  try {
    session = createSessionManager(ctx, {
      transport,
      webHost,
      claimTimeoutMs: input.claimTimeoutMs,
      releaseTimeoutMs: input.releaseTimeoutMs,
      logger,
    })
    dispatcher = createDispatcher({ transport, session, logger })
    provider = await installAndroidProvider(ctx, {
      transport,
      session,
      dispatch: dispatcher,
      cuaConfig: input.cua !== undefined ? input.cua : input,
      hostModules: input.hostModules,
      helperPath: input.helperPath,
      limits: input.limits,
      logger,
    })
  } catch (error) {
    await transport.close().catch(() => {})
    if (session) await session.dispose().catch(() => {})
    throw error
  }

  if (provider && provider.installed === false) {
    try { await session.dispose() } catch {}
    try { await transport.close() } catch {}
    return { enabled: false, reason: provider.reason || 'occupied', provider }
  }

  async function startHandoff(agent) {
    if (!active || handoff || handoffStarting) return
    handoffStarting = true
    try {
      const options = {
        transport,
        session,
        tool: input.handoffTool,
        agent,
        mcpClient: input.mcpClient,
        createToolDefinition: input.createToolDefinition,
        signal: input.signal,
      }
      handoff = await registerHandoff(ctx, options)
    } catch (error) {
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`dsh-cua-android: handoff registration unavailable (${error && error.code ? error.code : 'ERROR'})`)
      }
    } finally {
      handoffStarting = false
    }
  }

  const disposers = []
  if (input.handoffTool !== undefined) {
    await startHandoff(undefined)
  } else if (typeof ctx.on === 'function') {
    const off = ctx.on('agent/created', payload => {
      const agent = isObject(payload) && payload.agent !== undefined ? payload.agent : payload
      if (!isObject(agent) || !isObject(agent.session)) return
      if (isObject(agent.session.header) && agent.session.header.origin === 'subagent') return
      return startHandoff(agent)
    })
    if (typeof off === 'function') disposers.push(off)
  }

  async function dispose() {
    if (!active) return
    active = false
    for (const off of disposers.splice(0)) {
      try { off() } catch {}
    }
    if (handoff) {
      try { handoff.dispose() } catch {}
      handoff = undefined
    }
    if (provider && typeof provider.dispose === 'function') {
      try { await provider.dispose() } catch {}
    }
    if (session) {
      try { await session.dispose() } catch {}
    }
    try { await transport.close() } catch {}
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => dispose(), 'dsh-cua-android.lifecycle')
  } else if (typeof ctx.on === 'function') {
    const off = ctx.on('dispose', () => { void dispose() })
    if (typeof off === 'function') disposers.push(off)
  }
  return { enabled: provider?.installed !== false, transport, session, dispatcher, provider, dispose }
}

/**
 * Apply the Android Use plugin. Disabled or incomplete configuration has no device or tool side effects.
 * @param ctx - Host Cordis context.
 * @param config - Optional plugin configuration and switches.
 * @returns Nothing; Cordis plugins may only return void or a disposer.
 */
export async function apply(ctx, config) {
  await startAndroidUse(ctx, config)
}
