/** A Cordis platform provider. DSH owns computerUse, tools, approvals and their lifetimes. */
import { createSessionManager } from './session.js'
import { installAndroidProvider } from './cua/provider.js'
import { registerHandoff } from './handoff.js'

export const name = 'dsh-cua-android'
export const inject = ['computerUse', 'tools', 'systemPrompt', 'agents', 'deckPhoneBridge']

export async function apply(ctx, config = {}) {
  if (config.enabled === false) return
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
      claimTimeoutMs: config.claimTimeoutMs,
      releaseTimeoutMs: config.releaseTimeoutMs,
    })
    installAndroidProvider(ctx, config.cua, transport, session)

    // Discovery needs a real session. Coalesce concurrent agent creation and retry only on a later agent.
    let registered = false
    let discovering = false
    ctx.on('agent/created', async payload => {
      const agent = payload?.agent ?? payload
      if (!agent?.session || agent.session.header?.origin === 'subagent') return
      if (registered || discovering || lifetime.signal.aborted) return
      discovering = true
      try {
        await registerHandoff(ctx, { transport, session, agent, signal: lifetime.signal })
        registered = true
      } catch {
        if (!lifetime.signal.aborted) ctx.logger?.warn?.('Android handoff discovery unavailable')
      } finally {
        discovering = false
      }
    })
  } catch (error) {
    await cleanup()
    throw error
  }
}
