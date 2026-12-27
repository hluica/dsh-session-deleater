/**
 * Projection-cache deletion helpers.
 *
 * The cache has no high-level delete API. We access its open `KvTable` through
 * the public storage-domain diagnostic handle, and guard late checkpoints by
 * observing the public `domain/changed` event instead of replacing a method on
 * another plugin's table.
 *
 * @module dsh-session-deleater/cache
 */

import * as fs from 'node:fs/promises'
import { join } from 'node:path'

import { lifecycleKey } from './ids.js'
import { exists, fsyncDir, removePath } from './fsx.js'

/** Guard state by the plugin context that installed it. */
const guards = new WeakMap()

/** How long a successfully deleted lifecycle remains blocked from cache writes. */
const TOMBSTONE_TTL_MS = 10 * 60 * 1000

/** Log a failed late-write revocation without breaking event dispatch. */
function warn(ctx, message) {
  try {
    ctx.logger?.warn?.(`session-deleter: ${message}`)
  } catch {
    // Logging is best-effort.
  }
}

/**
 * Locate the open `session_projcache` table through the public storage-domain
 * facility. `DomainFacility.get` is documented as a diagnostic surface and
 * `Domain.table`/`KvTable` are public handles.
 * @param ctx - Host context.
 * @returns the table, or undefined.
 */
export function getCacheTable(ctx) {
  try {
    return ctx.get?.('storageDomain')?.get?.('session_projcache')?.table?.('sessions')
  } catch {
    // The storage domain may not be initialized yet.
    return undefined
  }
}

/**
 * Install the public event observer that revokes late cache checkpoints for
 * protected lifecycles. A missing event facility makes the guard unavailable;
 * callers must fail closed rather than fall back to patching another object.
 * @param ctx - Host context.
 * @param table - the public cache table handle.
 * @returns guard state, or undefined.
 */
function prepareGuard(ctx, table) {
  const existing = guards.get(ctx)
  if (existing !== undefined && existing.table === table) return existing
  if (typeof ctx.on !== 'function') return undefined
  const removed = new Map()
  const onDomainChanged = (change) => {
    if (change?.domain !== 'session_projcache' || change?.table !== 'sessions' || change?.operation !== 'put') return
    const blocked = removed.get(change.key)
    if (blocked === undefined || !blocked.has(lifecycleKey(change.value?.identity))) return
    // The write is already durable when this event arrives. Re-delete it and
    // keep the lifecycle guard installed until its original TTL expires.
    try {
      void Promise.resolve(table.delete(change.key)).catch((error) => {
        warn(ctx, `late projection cache row removal failed (${change.key}): ${String(error)}`)
      })
    } catch (error) {
      warn(ctx, `late projection cache row removal failed (${change.key}): ${String(error)}`)
    }
  }
  let dispose
  try {
    dispose = ctx.on('domain/changed', onDomainChanged)
  } catch (error) {
    warn(ctx, `projection cache guard unavailable: ${String(error)}`)
    return undefined
  }
  const guard = { table, removed, dispose }
  guards.set(ctx, guard)
  return guard
}

/**
 * Install a tombstone for one session lifecycle.
 * @param ctx - Host context.
 * @param id - session id.
 * @param header - session header (lifecycle identity).
 * @returns a controller, or undefined when the public surface is unavailable.
 */
export function beginCacheDeletion(ctx, id, header) {
  const table = getCacheTable(ctx)
  if (table === undefined || ['get', 'delete'].some(name => typeof table[name] !== 'function')) {
    return undefined
  }
  const guard = prepareGuard(ctx, table)
  if (guard === undefined) return undefined
  let current
  try {
    current = table.get(id)
  } catch {
    current = undefined
  }
  const identity = current?.identity ?? header
  const key = lifecycleKey(identity)
  const previous = guard.removed.get(id)
  const blocked = new Set(previous ?? [])
  blocked.add(key)
  guard.removed.set(id, blocked)
  const timer = setTimeout(() => {
    if (guard.removed.get(id) !== blocked) return
    if (previous !== undefined) guard.removed.set(id, previous)
    else guard.removed.delete(id)
  }, TOMBSTONE_TTL_MS)
  timer.unref?.()
  return {
    /** Delete the durable/memory row after the log commit. */
    async remove() {
      const latest = table.get(id)
      if (latest !== undefined && lifecycleKey(latest.identity) !== key) {
        // A new lifecycle reused the id; never delete its row.
        return false
      }
      return table.delete(id)
    },
    /** Restore the pre-deletion guard state when the operation aborts. */
    rollback() {
      clearTimeout(timer)
      if (guard.removed.get(id) !== blocked) return
      if (previous !== undefined) guard.removed.set(id, previous)
      else guard.removed.delete(id)
    },
    /** Stop the guard's TTL but keep the tombstone for the process lifetime. */
    retain() {
      clearTimeout(timer)
    },
  }
}

/**
 * Direct cache-file deletion used only for legacy journals and the startup
 * orphan sweep.
 * @param home - DSH home.
 * @param id - session id.
 * @returns number of files removed.
 */
export async function removeCacheFiles(home, id) {
  const dir = join(home, 'storages', 'session_projcache', 'sessions')
  const file = join(dir, `${id}.json`)
  let count = 0
  if (await exists(file)) {
    await removePath(file)
    count += 1
  }
  let entries = []
  try {
    entries = await fs.readdir(dir)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  for (const name of entries) {
    if (name.startsWith(`${id}.json.bak.`)) {
      await removePath(join(dir, name))
      count += 1
    }
  }
  await fsyncDir(dir)
  return count
}

/**
 * List cache record ids for the startup orphan sweep.
 * @param home - DSH home.
 * @returns ids and file paths.
 */
export async function listCacheRecords(home) {
  const dir = join(home, 'storages', 'session_projcache', 'sessions')
  let entries
  try {
    entries = await fs.readdir(dir)
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const rows = []
  for (const name of entries) {
    if (!name.endsWith('.json')) continue
    rows.push({ id: name.slice(0, -5), path: join(dir, name) })
  }
  return rows
}
