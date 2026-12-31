/** A Cordis platform provider. DSH owns computerUse, tools, approvals and their lifetimes. */
import { createSessionManager } from './session.js'
import { installAndroidProvider } from './cua/provider.js'

export const name = 'dsh-cua-android'
export const inject = ['deckPhoneBridge']

export function apply(ctx, config = {}) {
  if (config.enabled === false) return
  // Linux profiles can load this component before Computer Use is enabled.
  // Bind every provider resource to the lifetime of the official services.
  ctx.inject(['cuaEnabled', 'computerUse', 'tools', 'systemPrompt', 'agents'],
    scope => mount(scope, config))
}

async function mount(ctx, config) {
  const registry = ctx.get('computerUse')
  if (!registry || registry.providerName !== undefined) return
  const bridge = ctx.get('deckPhoneBridge')
  if (!bridge) return

  // The host creates an authenticated transport. Settings and process.env never carry credentials.
  const opened = bridge.open()
  const { transport, webHost } = opened ?? {}
  if (typeof transport?.close !== 'function' || !webHost || typeof webHost !== 'string') {
    await transport?.close?.()
    return
  }

  let session
  const lifetime = new AbortController()
  const cleanup = ctx.effect(() => async () => {
    lifetime.abort()
    try { await session?.dispose() } finally { await transport.close() }
  }, 'dsh-cua-android.transport')

  try {
    session = createSessionManager(ctx, {
      transport, webHost, logger: ctx.logger,
      deviceScope: bridge.workflowScope?.bind(bridge),
      claimTimeoutMs: config.claimTimeoutMs,
      releaseTimeoutMs: config.releaseTimeoutMs,
    })
    installAndroidProvider(ctx, config.cua, transport, session, lifetime.signal)
  } catch (error) {
    await cleanup()
    throw error
  }
}
