/**
 * Runtime capability probes. Public deletion/cache capabilities are separated
 * from the private live-release bridge so the cold path never touches the
 * bridge's fields during capability detection.
 * @module dsh-session-deleater/capabilities
 */

import { getCacheTable } from './cache.js'

/**
 * Probe only public capabilities and backend facts.
 * @param ctx - Host context.
 * @returns public capability flags.
 */
export function probePublicCapabilities(ctx) {
  const persistence = ctx.get?.('sessionPersistence')
  const workspace = ctx.get?.('workspaceRegistry')
  const schedule = ctx.get?.('schedule')
  const spill = ctx.get?.('spillStore')
  const cacheTable = getCacheTable(ctx)
  const cacheTableReady = cacheTable !== undefined
    && ['get', 'delete'].every(name => typeof cacheTable[name] === 'function')
  const cacheGuard = cacheTableReady && typeof ctx.on === 'function'
  let deleteCapability = false
  try {
    deleteCapability = typeof persistence?.capabilities === 'function'
      && persistence.capabilities()?.delete === true
  } catch {
    deleteCapability = false
  }
  const nativeDelete = typeof workspace?.deleteSession === 'function'
    && typeof persistence?.reserveDeletion === 'function'
    && deleteCapability
  return {
    cacheTable: cacheTableReady,
    cacheGuard,
    cacheTombstone: cacheGuard,
    nativeDelete,
    workspace: typeof workspace?.list === 'function',
    schedule: typeof schedule?.catalog === 'function' && typeof schedule?.edit === 'function',
    spill: typeof spill?.root === 'string',
  }
}

/**
 * Probe the private bridge required only when public stop leaves a live root.
 * @param ctx - Host context.
 * @returns private live-release capability flags.
 */
export function probeLiveReleaseCapabilities(ctx) {
  const sessions = ctx.get?.('sessions')
  const agents = ctx.get?.('agents')
  const persistence = ctx.get?.('sessionPersistence')
  const sessionsStore = typeof sessions?.store?.get === 'function'
  const agentsStore = typeof agents?.store?.get === 'function'
  const agentsDetach = typeof agents?.detachEntered === 'function'
  const persistenceTracker = typeof persistence?.tracker?.writers?.get === 'function'
    && typeof persistence?.tracker?.openHandles?.[Symbol.iterator] === 'function'
  return {
    sessionsStore,
    agentsStore,
    agentsDetach,
    persistenceTracker,
    liveRelease: sessionsStore && agentsStore && agentsDetach && persistenceTracker,
  }
}

/**
 * Probe every capability, including the optional live bridge, for health.
 * @param ctx - Host context.
 * @returns full capability flags.
 */
export function probeCapabilities(ctx) {
  const pub = probePublicCapabilities(ctx)
  const live = probeLiveReleaseCapabilities(ctx)
  return { ...pub, ...live }
}

/**
 * Whether the public storage, cache and Workspace capabilities for native
 * deletion are present.
 * @param capabilities - public or full capability result.
 * @returns true when the native commit path can proceed.
 */
export function nativeCapabilitiesReady(capabilities) {
  return capabilities.nativeDelete && capabilities.cacheTable && capabilities.cacheGuard
}

/**
 * Whether the private bridge needed to release an otherwise-unreleasable live
 * root is present.
 * @param capabilities - live capability result.
 * @returns true when the live bridge can be used.
 */
export function liveCapabilitiesReady(capabilities) {
  return capabilities.liveRelease === true
}

/**
 * Whether every capability needed for a hot delete is present.
 * @param capabilities - full capability result.
 * @returns true when both the native path and live bridge are available.
 */
export function hotCapabilitiesReady(capabilities) {
  return nativeCapabilitiesReady(capabilities) && liveCapabilitiesReady(capabilities)
}
