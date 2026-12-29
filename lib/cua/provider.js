/** Sole integration point with the real host CUA package and computer-use registry. */
import { CuaConfig, installCua } from '@deepseek-ai/dsh-cua'
import { ANDROID_METHODS, createDispatcher } from './operations.js'
import { createNativeChannel } from './channel.js'
import { getAndroidGuidance } from './guidance.js'
import { registerHandoff } from '../handoff.js'

export const CAPABILITIES = Object.freeze({
  platform: 'android',
  systemPermissions: 'external',
  methods: ANDROID_METHODS,
  appLevelAccessibility: false,
  systemInput: true,
  keyboard: Object.freeze(['window']),
  browser: false,
  coordinateSpace: 'screenshot-pixels',
})

export function resolveConfig(input = {}, logger) {
  const config = CuaConfig(input)
  if (config.agentPreset === false) {
    logger?.warn?.('Raw CUA mode (agentPreset=false) requires JSON objects. The default preset provides cua_run_code.')
  }
  return config
}

export function installAndroidProvider(ctx, input, transport, session, lifetime) {
  // DSH overlays backend methods on the native getCapabilities response.
  // Use the existing turn signal as the key so concurrent agents stay isolated.
  const perTurn = new WeakMap()
  const current = binding => perTurn.get(session.signal(binding))
  let handoff
  const dispatch = createDispatcher({ transport, session, async onCapabilities(binding, caps) {
    const turn = session.signal(binding)
    if (!turn || turn.aborted) return
    if (!caps) return void perTurn.delete(turn)
    perTurn.set(turn, caps)
    // One original MCP descriptor. DSH resolves visibility for each Agent
    // when it takes the next tool snapshot, never from another phone's list.
    if (!caps.tools.has('hand_to_user') || lifetime?.aborted) return
    handoff ??= registerHandoff(ctx, {
      transport, session, agent: binding.agent, signal: lifetime,
      discoveryTimeoutMs: 1200,
      current,
      visible: agent => current({ agent })?.tools.has('hand_to_user') === true,
    }).catch(() => {
      handoff = undefined
      if (!lifetime?.aborted) ctx.logger?.warn?.('Android handoff discovery unavailable')
    })
    await handoff
  } })
  const capabilities = {
    ...CAPABILITIES,
    get methods() {
      return current(session.current())?.methods ?? ['getCapabilities']
    },
    get keyboard() {
      return this.methods.some(name => name === 'typeText' || name === 'pressKey') ? ['window'] : []
    },
  }
  const channels = new Set()
  // installCua owns shutdown ordering, including draining channels before releasing its registry slot.
  return installCua(ctx, resolveConfig(input, ctx.logger), {
    helperPath: 'dsh-cua-android:in-process',
    capabilities,
    // DSH formats both prompts at installation, before any phone is bound.
    getGuidance: kind => getAndroidGuidance(kind, capabilities),
    permissionParameters: () => ({}),
    // DSH invokes this receipt only after successful host decoding. Keep opaque
    // handles for this turn, never pixels, tree contents or a second grant.
    windowRead({ agent, appHandle, windowId }) {
      const caps = current({ agent })
      return () => {
        if (caps && current({ agent }) === caps) caps.window = { appHandle, windowId }
      }
    },
    createChannel(_owner, native) {
      const channel = createNativeChannel({ ...session.current() }, dispatch, native)
      channels.add(channel)
      const forget = () => channels.delete(channel)
      channel.done.then(forget, forget)
      return channel
    },
    async disposeNative() {
      await Promise.allSettled([...channels].map(channel => channel.close()))
    },
  })
}
