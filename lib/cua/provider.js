/** Sole integration point with the real host CUA package and computer-use registry. */
import { CuaConfig, installCua } from '@deepseek-ai/dsh-cua'
import { ANDROID_METHODS, createDispatcher } from './operations.js'
import { createNativeChannel } from './channel.js'
import { getAndroidGuidance } from './guidance.js'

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

export function installAndroidProvider(ctx, input, transport, session) {
  // DSH overlays backend methods on the native getCapabilities response.
  // Use the existing turn signal as the key so concurrent agents stay isolated.
  const perTurn = new WeakMap()
  const dispatch = createDispatcher({ transport, session, onMethods(binding, methods) {
    const turn = session.signal(binding)
    if (turn && !turn.aborted) perTurn.set(turn, methods)
  } })
  const capabilities = {
    ...CAPABILITIES,
    get methods() {
      return perTurn.get(session.signal(session.current())) ?? ['getCapabilities']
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
    getGuidance: kind => getAndroidGuidance(kind, CAPABILITIES),
    permissionParameters: () => ({}),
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
