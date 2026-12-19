/** Sole integration point with the real host CUA package and computer-use registry. */
import { createDispatcher } from './operations.js'
import { createNativeChannel } from './channel.js'
import { getAndroidGuidance } from './guidance.js'

const CAPABILITIES = Object.freeze({
  platform: 'android',
  methods: Object.freeze([
    'getCapabilities', 'listApps', 'findApps', 'getApp', 'launchApp', 'listWindows',
    'getState', 'screenshot', 'click', 'scroll', 'setValue', 'pressKey',
  ]),
  appLevelAccessibility: false,
  systemInput: false,
  keyboard: Object.freeze(['window']),
  browser: false,
  coordinateSpace: 'screenshot-pixels',
})

function fail(code, message, cause) {
  const error = new Error(message)
  error.code = code
  if (cause !== undefined) error.cause = cause
  return error
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function service(ctx, name) {
  if (isObject(ctx) && typeof ctx.get === 'function') return ctx.get(name)
  return undefined
}

async function loadCuaModule(options) {
  const host = options.hostModules || options.modules || options.host
  if (isObject(host) && isObject(host.cua)) return host.cua
  if (isObject(options.cuaModule)) return options.cuaModule
  if (isObject(host) && typeof host.installCua === 'function') return host
  try {
    return await import('@deepseek-ai/dsh-cua')
  } catch (error) {
    throw fail('HOST_CUA_UNAVAILABLE', 'The host @deepseek-ai/dsh-cua package is unavailable', error)
  }
}

async function loadComputerUseModule(options) {
  const host = options.hostModules || options.modules || options.host
  if (isObject(host) && isObject(host.computerUse)) return host.computerUse
  if (isObject(options.computerUseModule)) return options.computerUseModule
  try {
    return await import('@deepseek-ai/dsh-computer-use')
  } catch (error) {
    throw fail('HOST_CUA_UNAVAILABLE', 'The host @deepseek-ai/dsh-computer-use package is unavailable', error)
  }
}

function resolveComputerUseClass(module) {
  const candidate = module.default || module.ComputerUseRegistry || module
  if (typeof candidate !== 'function') {
    throw fail('HOST_CUA_UNAVAILABLE', 'The host computer-use registry export is unavailable')
  }
  return candidate
}

function validateCuaModule(module) {
  if (!isObject(module) || typeof module.installCua !== 'function') {
    throw fail('HOST_CUA_UNAVAILABLE', 'The host CUA package does not export installCua')
  }
  if (typeof module.CuaConfig !== 'function') {
    throw fail('HOST_CUA_UNAVAILABLE', 'The host CUA package does not export CuaConfig')
  }
  return module
}

/**
 * Install the Android CUA backend through the real host installCua entry.
 * @param ctx - Host Cordis context owning computerUse, tools, prompt and agents services.
 * @param options - Transport/session or dispatcher plus host modules and CUA config.
 * @returns Installation details; occupied computer-use slots are never preempted.
 */
export async function installAndroidProvider(ctx, options) {
  if (!isObject(ctx)) throw fail('INVALID_OPTIONS', 'A host context is required')
  if (!isObject(options)) throw fail('INVALID_OPTIONS', 'Provider options are required')
  const cuaHost = validateCuaModule(await loadCuaModule(options))
  const existing = service(ctx, 'computerUse')
  if (existing && existing.providerName !== undefined) {
    if (options.logger && typeof options.logger.warn === 'function') {
      options.logger.warn(`dsh-cua-android: computer use provider "${existing.providerName}" is already registered`)
    }
    return { installed: false, reason: 'computer-use-occupied', provider: existing.providerName }
  }
  let registry = existing
  if (!registry) {
    const computerUse = await loadComputerUseModule(options)
    const Registry = resolveComputerUseClass(computerUse)
    const fiber = await ctx.plugin(Registry)
    registry = service(ctx, 'computerUse')
    if (!registry) {
      throw fail('HOST_CUA_UNAVAILABLE', 'The host computer-use registry did not start')
    }
    if (isObject(ctx) && typeof ctx.effect === 'function' && fiber && typeof fiber.dispose === 'function') {
      ctx.effect(() => () => fiber.dispose(), 'dsh-cua-android.registry')
    }
  }
  if (!service(ctx, 'tools') || !service(ctx, 'systemPrompt') || !service(ctx, 'agents')) {
    throw fail('HOST_CUA_UNAVAILABLE', 'The host tools, systemPrompt and agents services are required')
  }
  let dispatch = options.dispatch
  if (typeof dispatch !== 'function') {
    dispatch = createDispatcher({
      transport: options.transport,
      session: options.session,
      logger: options.logger,
    })
  }
  const session = options.session
  const limits = isObject(options.limits) ? options.limits : {}
  const channels = new Set()
  const createChannel = (owner, native) => {
    let binding = {}
    if (session && typeof session.current === 'function') {
      const current = session.current()
      if (isObject(current)) binding = { ...current }
    }
    const bounds = {
      maxRequestBytes: limits.maxRequestBytes !== undefined
        ? limits.maxRequestBytes
        : isObject(native) ? native.maxRequestBytes : undefined,
      maxResponseBytes: limits.maxResponseBytes !== undefined
        ? limits.maxResponseBytes
        : isObject(native) ? native.maxResponseBytes : undefined,
    }
    for (const key of Object.keys(bounds)) {
      if (bounds[key] === undefined) delete bounds[key]
    }
    const channel = createNativeChannel(
      binding,
      (bound, request, signal) => dispatch(bound, request, signal),
      bounds,
    )
    channels.add(channel)
    channel.done.then(
      () => { channels.delete(channel) },
      () => { channels.delete(channel) },
    )
    return channel
  }
  const rawConfig = options.cuaConfig !== undefined
    ? options.cuaConfig
    : isObject(options.config) && options.config.cua !== undefined
      ? options.config.cua
      : isObject(options.config) ? options.config : {}
  let config
  try {
    config = cuaHost.CuaConfig(rawConfig)
  } catch (error) {
    throw fail('INVALID_CONFIG', 'Invalid host CUA configuration', error)
  }
  if (config.agentPreset === false) {
    options.logger?.warn?.(
      'dsh-cua-android: raw cua mode is enabled (agentPreset=false); ' +
      'use the default cua_run_code program surface, and raw call params must be JSON objects',
    )
  }
  const backend = {
    helperPath: typeof options.helperPath === 'string' && options.helperPath.length > 0
      ? options.helperPath : 'dsh-cua-android:in-process',
    createChannel,
    getGuidance: (kind, systemInput) => getAndroidGuidance(kind, CAPABILITIES),
    capabilities: CAPABILITIES,
    permissionParameters: () => ({}),
    disposeNative: async () => {
      await Promise.allSettled([...channels].map(channel => channel.close()))
      for (const channel of [...channels]) {
        try { await channel.waitForClose() } catch {}
      }
      channels.clear()
    },
  }
  if (typeof ctx.inject !== 'function') {
    throw fail('HOST_CUA_UNAVAILABLE', 'The host context does not support dependency injection')
  }
  let native
  const injection = ctx.inject(['computerUse'], scope => {
    native = cuaHost.installCua(scope, config, backend)
  })
  if (injection && typeof injection.then === 'function') await injection
  else if (injection && typeof injection.await === 'function') await injection.await()
  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    await backend.disposeNative()
  }
  if (isObject(ctx) && typeof ctx.effect === 'function') {
    ctx.effect(() => () => dispose(), 'dsh-cua-android.provider')
  }
  return { installed: true, capabilities: CAPABILITIES, config, native, dispose }
}
