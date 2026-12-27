/**
 * The Host-side delete service.
 *
 * New deletions commit through the public WorkspaceRegistry native deletion
 * path. The plugin retains its durable intent, preflight, cache/media/schedule
 * cleanup and startup recovery. A narrow bridge remains only for live targets
 * whose public stop handlers did not release them.
 *
 * @module dsh-session-deleater/service
 */

import * as fs from 'node:fs/promises'
import { dirname } from 'node:path'

import { assertHeader, assertSessionId } from './ids.js'
import { beginCacheDeletion, getCacheTable, listCacheRecords, removeCacheFiles } from './cache.js'
import {
  hotCapabilitiesReady,
  liveCapabilitiesReady,
  nativeCapabilitiesReady,
  probeCapabilities,
  probeLiveReleaseCapabilities,
  probePublicCapabilities,
} from './capabilities.js'
import { exists, fsyncDir, removePath, resolveHome, withTimeout } from './fsx.js'
import { Journal } from './journal.js'
import { attachmentsOf, noLiveSessions, purgeMedia } from './media.js'
import {
  assertSessionDirectory,
  assertUnderSessionsRoot,
  deleteQuarantineDir,
  deleteSessionDirDirect,
  listQuarantine,
  pruneProjectDir,
  quarantineRoot,
  quarantineSessionDir,
  sessionsRoot,
} from './paths.js'
import {
  findHighestArtifact,
  findSessionDirByIdentity,
  sessionDirFromLocation,
} from './session-log.js'

export const API_PREFIX = '/session-deleater/api'
const STEP_TIMEOUT_MS = 4000
const EXTERNAL_WARNING =
  '本地删除不会撤回已发送给模型 provider 的日志/图片，也不会删除导出文件、备份或工作区文件。'

/** A user-facing failure with an HTTP status and optional partial-failure fields. */
export class DeleteError extends Error {
  /**
   * @param code - stable code.
   * @param message - human message.
   * @param status - HTTP status.
   * @param fields - extra result fields.
   */
  constructor(code, message, status = 500, fields = {}) {
    super(message)
    this.name = 'DeleteError'
    this.code = code
    this.status = status
    Object.assign(this, fields)
  }
}

/** Log a warning if the host logger exists. */
function warn(ctx, message) {
  try {
    ctx.logger?.warn?.(`session-deleter: ${message}`)
  } catch {
    // Logging is best-effort.
  }
}

/** Whether a header represents a Session removed with its parent. */
function isDescendant(header) {
  return header?.origin === 'subagent' || header?.origin === 'side'
}

/** Convert a native deletion failure into the plugin's HTTP error vocabulary. */
function nativeError(error) {
  if (error instanceof DeleteError) return error
  const name = error?.name ?? ''
  const remainingSessionIds = Array.isArray(error?.remainingSessionIds) ? error.remainingSessionIds : []
  if (name === 'WorkspaceUnknownSessionError') {
    return new DeleteError('session-not-found', String(error?.message ?? error), 404)
  }
  if (name === 'WorkspaceSessionDeleteOriginError') {
    return new DeleteError('delete-child-unsupported', String(error?.message ?? error), 409)
  }
  if (name === 'SessionAlreadyOwnedError' || name === 'WorkspaceSessionReleaseTimeoutError') {
    return new DeleteError('session-busy', String(error?.message ?? error), 409, { remainingSessionIds })
  }
  if (name === 'WorkspaceSessionDeleteUnsupportedError' || error?.code === 'SESSION_DELETE_UNSUPPORTED') {
    return new DeleteError('delete-unsupported', String(error?.message ?? error), 503)
  }
  if (name === 'WorkspaceSessionDeleteFailedError') {
    return new DeleteError('delete-failed', String(error?.message ?? error), 500, {
      partialFailure: remainingSessionIds.length > 0,
      remainingSessionIds,
    })
  }
  return new DeleteError('delete-failed', String(error?.message ?? error), 500)
}

/** Build the service bound to a Host context. */
export function createDeleteService(ctx) {
  const home = resolveHome()
  const quarantineBase = quarantineRoot(home)
  const journal = new Journal(home)
  const ready = journal.load()

  const persistence = () => {
    const service = ctx.get?.('sessionPersistence')
    if (service === undefined) throw new DeleteError('unsupported', 'sessionPersistence 不可用', 503)
    return service
  }
  const sessions = () => ctx.get?.('sessions')
  const agents = () => ctx.get?.('agents')
  const schedule = () => ctx.get?.('schedule')
  const registry = () => ctx.get?.('workspaceRegistry')

  const isLive = id => sessions()?.get?.(id) !== undefined || agents()?.get?.(id) !== undefined

  /**
   * Resolve one session to its live/durable identity and directory.
   * @param id - session id.
   * @returns target descriptor, or undefined when no live/stored session exists.
   */
  async function resolveTarget(id) {
    assertSessionId(id)
    const liveSession = sessions()?.get?.(id)
    let snapshot
    try {
      snapshot = await persistence().stat(id)
    } catch {
      snapshot = undefined
    }
    const header = liveSession?.header ?? snapshot?.header
    if (header === undefined) return undefined
    assertHeader(header)
    let dir
    if (typeof snapshot?.location?.path === 'string') {
      dir = sessionDirFromLocation(snapshot.location.path, id)
      await assertSessionDirectory(dir, id)
    } else {
      const found = await findSessionDirByIdentity(sessionsRoot(), id).catch(() => undefined)
      if (found !== undefined) {
        dir = await assertUnderSessionsRoot(found.dir, id)
      }
    }
    return {
      id,
      header,
      live: liveSession !== undefined,
      dir,
      artifact: dir === undefined ? undefined : await findHighestArtifact(dir),
    }
  }

  /**
   * Resolve all target descriptors from a root plus its subagent and side
   * conversation descendants.
   * @param root - root target.
   * @returns root and descendants.
   */
  async function collectTargets(root) {
    let snapshots = []
    try {
      snapshots = await persistence().list()
    } catch (error) {
      throw new DeleteError('scan-failed', `无法扫描会话列表: ${String(error)}`, 500)
    }
    const headers = new Map()
    for (const snapshot of snapshots) {
      const header = snapshot?.header
      if (header?.id !== undefined) headers.set(header.id, header)
    }
    for (const live of sessions()?.list?.() ?? []) {
      if (live?.header?.id !== undefined) headers.set(live.header.id, live.header)
    }
    headers.set(root.id, root.header)
    const children = new Map()
    for (const header of headers.values()) {
      if (!isDescendant(header) || typeof header.parentSession !== 'string') continue
      const list = children.get(header.parentSession) ?? []
      list.push(header)
      children.set(header.parentSession, list)
    }
    const targets = [root]
    const visited = new Set([root.id])
    const queue = [root.id]
    while (queue.length > 0) {
      const parent = queue.shift()
      for (const child of children.get(parent) ?? []) {
        if (visited.has(child.id)) continue
        visited.add(child.id)
        queue.push(child.id)
        const live = sessions()?.get?.(child.id)
        targets.push({
          id: child.id,
          header: live?.header ?? child,
          live: live !== undefined,
          dir: undefined,
          artifact: undefined,
        })
      }
    }
    // Resolve directories after the tree is known, so a bad child aborts before
    // any destructive step.
    for (const target of targets) {
      if (target.dir !== undefined) continue
      const resolved = await resolveTarget(target.id)
      if (resolved !== undefined) {
        target.dir = resolved.dir
        target.artifact = resolved.artifact
        target.header = resolved.header
        target.live = resolved.live || target.live
      }
    }
    return targets
  }

  /**
   * Ask the composition what is still running for one session.
   * @param id - session id.
   * @returns activity rows.
   */
  async function activityOf(id) {
    const rows = []
    const agent = agents()?.get?.(id)
    if (agent?.status === 'running') rows.push({ kind: 'turn', items: [{ id }] })
    if (typeof ctx.waterfall === 'function') {
      try {
        const reported = await withTimeout(
          ctx.waterfall('workspace/session-activity', { sessionId: id }, () => Promise.resolve([])),
          STEP_TIMEOUT_MS,
          `检查会话 '${id}' 活动`,
        )
        if (Array.isArray(reported)) rows.push(...reported)
      } catch (error) {
        throw new DeleteError('activity-check-failed', String(error?.message ?? error), 500)
      }
    }
    return rows
  }

  /**
   * Stop every target through public Agent methods and one public stop event.
   * @param targets - all targets.
   */
  async function stopTargets(targets) {
    for (const target of targets.slice().reverse()) {
      const agent = agents()?.get?.(target.id)
      if (agent === undefined) continue
      try {
        if (typeof agent.cancel === 'function') {
          await withTimeout(agent.cancel({ kind: 'disposed' }), STEP_TIMEOUT_MS, `取消会话 '${target.id}'`)
        }
        if (typeof agent.whenIdle === 'function') {
          await withTimeout(agent.whenIdle(), STEP_TIMEOUT_MS, `等待会话 '${target.id}' 空闲`)
        }
      } catch (error) {
        throw new DeleteError('stop-failed', `无法停止会话 '${target.id}': ${String(error)}`, 409)
      }
    }
    if (typeof ctx.parallel === 'function') {
      try {
        await withTimeout(
          ctx.parallel('workspace/session-stop', { sessionIds: targets.map(target => target.id) }),
          STEP_TIMEOUT_MS,
          '停止会话活动',
        )
      } catch (error) {
        throw new DeleteError('stop-failed', `停止会话活动失败: ${String(error)}`, 409)
      }
    }
    for (const target of targets) {
      const remaining = await activityOf(target.id)
      if (remaining.length > 0) {
        throw new DeleteError('session-busy', `会话 '${target.id}' 仍有活动任务，未删除文件`, 409)
      }
    }
  }

  /**
   * Close every write handle the persistence tracker knows for one id. This is
   * part of the isolated live-release bridge; it is never used for cold
   * sessions or for filesystem deletion.
   * @param id - session id.
   */
  async function closeWriters(id) {
    const tracker = persistence()?.tracker
    if (tracker === undefined) {
      throw new DeleteError('unsupported', '持久化 writer 跟踪不可用，拒绝释放 live 根会话', 503)
    }
    const writers = new Set()
    const direct = tracker?.writers?.get?.(id)
    if (direct) writers.add(direct)
    for (const handle of tracker?.openHandles ?? []) {
      if (handle?.id === id && handle.access === 'write') writers.add(handle)
    }
    for (const writer of writers) {
      if (typeof writer?.close !== 'function') {
        throw new DeleteError('unsupported', `会话 '${id}' 的写入句柄不可关闭`, 503)
      }
      await withTimeout(writer.close(), STEP_TIMEOUT_MS, `关闭会话 '${id}' 写入`)
    }
  }

  /**
   * Remove one remaining live root from its in-memory registries.
   * @param id - session id.
   */
  async function detachLive(id) {
    const session = sessions()?.get?.(id)
    if (session !== undefined) {
      const entry = sessions()?.store?.get?.(id)
      if (entry === undefined || typeof entry.detach !== 'function') {
        throw new DeleteError('unsupported', `会话 '${id}' 缺少可用的 detach 能力`, 503)
      }
      entry.detach()
    }
    const agentEntry = agents()?.store?.get?.(id)
    const detachEntered = agents()?.detachEntered
    if (agentEntry !== undefined) {
      if (typeof detachEntered !== 'function') {
        throw new DeleteError('unsupported', `会话 '${id}' 缺少可用的 Agent detach 能力`, 503)
      }
      detachEntered.call(agents(), agentEntry)
    }
    await closeWriters(id)
  }

  /**
   * Release live targets that public stop handlers left behind, after proving
   * each will remain discoverable by the native deletion backend.
   * @param targets - all targets.
   */
  async function releaseLiveForNative(targets) {
    const remaining = targets.filter(target => isLive(target.id))
    if (remaining.length === 0) return
    if (!liveCapabilitiesReady(probeLiveReleaseCapabilities(ctx))) {
      throw new DeleteError('delete-unsupported', '公开 stop 后仍有 live 会话，且缺少可用的释放能力', 503)
    }
    for (const target of remaining) {
      const session = sessions()?.get?.(target.id)
      if (session === undefined) continue
      try {
        await withTimeout(sessions()?.flush?.(session), STEP_TIMEOUT_MS, `刷新会话 '${target.id}'`)
      } catch (error) {
        throw new DeleteError('flush-failed', `刷新会话 '${target.id}' 失败: ${String(error)}`, 500)
      }
    }
    for (const target of targets) {
      let snapshot
      try {
        snapshot = await persistence().stat(target.id)
      } catch (error) {
        throw new DeleteError('persist-check-failed', `无法确认会话 '${target.id}' 的持久化状态: ${String(error)}`, 500)
      }
      if (snapshot === undefined) {
        if (remaining.includes(target)) {
          throw new DeleteError('not-persisted', `无法确认 live 会话 '${target.id}' 已持久化，拒绝继续删除`, 409)
        }
        target.dir = undefined
        target.artifact = undefined
        continue
      }
      if (typeof snapshot.location?.path !== 'string') {
        throw new DeleteError('not-persisted', `无法确认会话 '${target.id}' 已持久化，拒绝继续删除`, 409)
      }
      const dir = sessionDirFromLocation(snapshot.location.path, target.id)
      await assertSessionDirectory(dir, target.id)
      target.dir = dir
      target.header = snapshot.header
      target.artifact = await findHighestArtifact(dir)
    }
    for (const target of remaining.slice().reverse()) {
      const before = isLive(target.id)
      if (!before) continue
      await detachLive(target.id)
      if (isLive(target.id)) {
        throw new DeleteError('release-failed', `会话 '${target.id}' 的 live 注册未能完全释放`, 503)
      }
    }
  }

  /**
   * Detach workspace membership, pin, and archive for one id. Used only by
   * legacy recovery and as crash compensation, never on the normal native path.
   * @param id - session id.
   * @param warnings - warning sink.
   */
  async function cleanWorkspace(id, warnings) {
    const service = registry()
    if (service === undefined) return
    try {
      for (const workspace of service.list?.() ?? []) {
        if (typeof workspace?.detachSession === 'function') {
          await workspace.detachSession(id)
        }
      }
    } catch (error) {
      warnings.push(`workspace 成员清理失败: ${String(error)}`)
    }
    try {
      if (typeof service.unpinSession === 'function') await service.unpinSession(id)
    } catch (error) {
      warnings.push(`pin 清理失败: ${String(error)}`)
    }
    try {
      if (typeof service.unarchiveSession === 'function') await service.unarchiveSession(id)
    } catch (error) {
      warnings.push(`archive 清理失败: ${String(error)}`)
    }
  }

  /**
   * Delete schedule tasks that reference one id. Default mode relies on the
   * public stop event removing active tasks; only secure purge removes all.
   * @param id - session id.
   * @param all - true for secure purge.
   * @param warnings - warning sink.
   */
  async function cleanSchedule(id, all, warnings) {
    const service = schedule()
    if (service === undefined || all !== true) return 0
    try {
      const tasks = await service.catalog()
      let removed = 0
      for (const task of tasks) {
        const hit = (task?.target?.kind === 'session' && task.target.sessionId === id)
          || (Array.isArray(task?.involvedSessionIds) && task.involvedSessionIds.includes(id))
          || (task?.pendingDelivery?.targetSessionId === id)
        if (!hit) continue
        await service.edit({ id: task.id, action: 'delete' })
        removed += 1
      }
      return removed
    } catch (error) {
      warnings.push(`计划任务清理失败: ${String(error)}`)
      return 0
    }
  }

  /**
   * Count schedule references for a set of target ids.
   * @param ids - session ids.
   * @returns number of unique tasks referencing any id.
   */
  async function scheduleRefCount(ids) {
    try {
      const tasks = await schedule()?.catalog?.()
      if (!Array.isArray(tasks)) return 0
      const wanted = new Set(ids)
      const hits = new Set()
      for (const task of tasks) {
        const hit = (task?.target?.kind === 'session' && wanted.has(task.target.sessionId))
          || (Array.isArray(task?.involvedSessionIds) && task.involvedSessionIds.some(id => wanted.has(id)))
          || wanted.has(task?.pendingDelivery?.targetSessionId)
        if (hit) hits.add(task.id)
      }
      return hits.size
    } catch {
      return 0
    }
  }

  /**
   * Remove one cache row through the table when possible, otherwise by file.
   * The file fallback serves legacy journals and startup orphan cleanup.
   * @param target - target descriptor with id and header.
   * @param warnings - warning sink.
   */
  async function removeCacheRow(target, warnings) {
    const table = getCacheTable(ctx)
    if (table !== undefined) {
      try {
        const record = table.get(target.id)
        if (record !== undefined && record.identity?.createdAt !== target.header.createdAt) return
        await table.delete(target.id)
        return
      } catch (error) {
        warnings.push(`投影缓存表删除失败 (${target.id}): ${String(error)}`)
      }
    }
    try {
      await removeCacheFiles(home, target.id)
    } catch (error) {
      warnings.push(`投影缓存文件清理失败 (${target.id}): ${String(error)}`)
    }
  }

  /**
   * Read a display title from the projection cache without requiring a log read.
   * @param header - session header.
   * @returns title or undefined.
   */
  function cachedTitle(header) {
    try {
      const projections = ctx.get?.('sessionProjections')
      if (projections === undefined || typeof projections?.getProjectionsFromCache !== 'function') return undefined
      const keys = typeof projections.summaryKeys === 'function' ? projections.summaryKeys() : undefined
      const snapshot = projections.getProjectionsFromCache(header, keys)
        ?? projections.getProjectionsFromCache(header, ['title'], { acceptLowerFormatVersion: true })
      const title = snapshot?.values?.title
      return typeof title === 'string' && title !== '' ? title : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Whether a user-requested root is blocked by the upstream child-deletion rule.
   * @param root - root target.
   * @returns a user-facing reason, or undefined.
   */
  async function childDeletionBlocked(root) {
    if (root.header.origin !== 'subagent' || typeof root.header.parentSession !== 'string') return undefined
    let parentExists = false
    try {
      parentExists = sessions()?.get?.(root.header.parentSession) !== undefined
        || await persistence().stat(root.header.parentSession).then(snapshot => snapshot !== undefined)
    } catch {
      parentExists = true
    }
    return parentExists
      ? { code: 'delete-child-unsupported', message: '父会话仍存在时不能直接删除子智能体会话；请删除父会话。' }
      : undefined
  }

  /**
   * Build a candidate deletion intent from a validated root.
   * @param root - root target.
   * @param secure - whether media is in purge mode.
   * @returns validated targets and intent.
   */
  async function prepareTargets(root, secure) {
    const targets = await collectTargets(root)
    let capabilities = probePublicCapabilities(ctx)
    if (!nativeCapabilitiesReady(capabilities)) {
      throw new DeleteError('delete-unsupported', '当前 DSH 缺少原生会话删除或公开缓存控制能力', 503)
    }
    const blocked = await childDeletionBlocked(root)
    if (blocked !== undefined) throw new DeleteError(blocked.code, blocked.message, 409)
    if (targets.some(target => target.live)) {
      capabilities = { ...capabilities, ...probeLiveReleaseCapabilities(ctx) }
      if (!liveCapabilitiesReady(capabilities)) {
        throw new DeleteError('delete-unsupported', '存在 live 会话，且当前 DSH 缺少可用的释放能力', 503)
      }
    }
    for (const target of targets) {
      if (target.dir !== undefined) await assertSessionDirectory(target.dir, target.id)
    }
    return {
      capabilities,
      targets,
      root,
      intent: {
        id: root.id,
        header: root.header,
        createdAt: Date.now(),
        phase: 'starting',
        mode: 'native',
        media: secure ? 'purge' : 'keep',
        mediaPending: false,
        attachmentIds: [],
        targets: targets.map(target => ({
          id: target.id,
          header: target.header,
          live: target.live,
          dir: target.dir,
          deleted: false,
        })),
      },
    }
  }

  /**
   * Build the preview payload.
   * @param id - session id.
   * @returns preview payload.
   */
  async function preview(id) {
    const root = await resolveTarget(id)
    if (root === undefined) throw new DeleteError('session-not-found', `会话 '${id}' 不存在`, 404)
    const targets = await collectTargets(root)
    const activity = []
    for (const target of targets) activity.push(...await activityOf(target.id))
    const live = targets.some(target => target.live)
    let capabilities = probePublicCapabilities(ctx)
    if (live) capabilities = { ...capabilities, ...probeLiveReleaseCapabilities(ctx) }
    const blocked = await childDeletionBlocked(root)
    const nativeReady = nativeCapabilitiesReady(capabilities)
    const liveReady = !live || liveCapabilitiesReady(capabilities)
    const canDelete = nativeReady && liveReady && blocked === undefined
    return {
      sessionId: id,
      displayTitle: cachedTitle(root.header) ?? id,
      origin: root.header.origin ?? null,
      live,
      running: activity.length > 0,
      activity,
      subagentCount: targets.length - 1,
      subagents: targets.slice(1).map(target => ({ id: target.id, displayTitle: cachedTitle(target.header) ?? target.id })),
      scheduleRefs: await scheduleRefCount(targets.map(target => target.id)),
      attachmentsKnown: false,
      canDelete,
      hotReady: canDelete,
      capabilities,
      blockedReason: blocked?.message,
      blockedCode: blocked?.code,
      externalWarning: EXTERNAL_WARNING,
      childOnlyWarning: root.header.origin === 'subagent'
        ? '这是子智能体会话；删除后父会话日志中的 catalog 引用仍会保留该 id/标题。'
        : undefined,
    }
  }

  /**
   * Read all attachment ids from the target logs before they are destroyed.
   * @param targets - target descriptors.
   * @param warnings - warning sink.
   * @returns unique ids.
   */
  async function collectTargetAttachments(targets, warnings) {
    const ids = new Set()
    for (const target of targets) {
      if (target.artifact?.path === undefined) continue
      try {
        for (const id of await attachmentsOf(target.artifact.path)) ids.add(id)
      } catch (error) {
        warnings.push(`读取附件引用失败 (${target.id}): ${String(error)}`)
      }
    }
    return ids
  }

  /**
   * Check which target ids still exist in persistence.
   * @param targets - expected targets.
   * @param returned - ids reported as removed by the native path.
   * @param warnings - optional warning sink for stat failures.
   * @returns gone and remaining target sets.
   */
  async function partitionTargets(targets, returned, warnings = []) {
    const gone = new Set(Array.isArray(returned) ? returned : [])
    const remaining = []
    for (const target of targets) {
      if (gone.has(target.id)) continue
      try {
        const snapshot = await persistence().stat(target.id)
        if (snapshot === undefined) gone.add(target.id)
        else remaining.push(target)
      } catch (error) {
        warnings.push(`无法确认会话 '${target.id}' 的删除状态: ${String(error)}`)
        remaining.push(target)
      }
    }
    return { gone, remaining }
  }

  /**
   * Remove cache/schedule/media state for targets already gone and finalize or
   * retain the intent. Every action is idempotent for startup recovery.
   * @param options - cleanup inputs.
   * @returns finalized result fields.
   */
  async function finishIntent(options) {
    const { intent, targets, gone, controllers, secure, warnings, recover = false } = options
    const goneSet = new Set(gone)
    for (const target of targets) {
      if (!goneSet.has(target.id)) {
        controllers.get(target.id)?.rollback?.()
        continue
      }
      const controller = controllers.get(target.id)
      if (controller !== undefined) {
        try {
          await controller.remove()
        } catch (error) {
          warnings.push(`投影缓存清理失败 (${target.id}): ${String(error)}`)
        }
      } else {
        await removeCacheRow(target, warnings)
      }
      if (target.dir !== undefined) await pruneProjectDir(target.dir)
      await cleanSchedule(target.id, secure, warnings)
      if (recover) await cleanWorkspace(target.id, warnings)
      if (recover || !target.live) {
        try {
          ctx.emit?.('api-session/removed', target.id)
        } catch {
          // The API event is an internal notification; client refresh remains.
        }
      }
    }
    let mediaPending = false
    if (secure && intent.attachmentIds.length > 0) {
      if (noLiveSessions(ctx)) {
        try {
          const result = await purgeMedia({
            ctx,
            persistence: persistence(),
            home,
            targetIds: [...goneSet],
            attachmentIds: new Set(intent.attachmentIds),
          })
          if (result.skipped) {
            warnings.push(result.reason ?? '媒体清理跳过')
            mediaPending = true
          }
        } catch (error) {
          warnings.push(`媒体清理失败: ${String(error)}`)
          mediaPending = true
        }
      } else {
        mediaPending = true
      }
    }
    const remaining = targets.filter(target => !goneSet.has(target.id))
    const phase = remaining.length > 0 ? 'partial' : mediaPending ? 'media-pending' : warnings.length > 0 ? 'cleanup-warnings' : 'completed'
    const patch = {
      targets: intent.targets,
      gone: [...goneSet],
      phase,
      mediaPending,
    }
    if (remaining.length === 0 && warnings.length === 0 && !mediaPending) {
      try {
        await journal.remove(intent.id)
      } catch (error) {
        warnings.push(`journal 清理失败: ${String(error)}`)
        await journal.patch(intent.id, { ...patch, phase: 'cleanup-warnings' }).catch(() => {})
      }
    } else {
      await journal.patch(intent.id, patch)
    }
    return { goneSet, remaining, mediaPending }
  }

  /**
   * Create the API result from finalized deletion state.
   * @param root - root target.
   * @param targets - all expected targets.
   * @param outcome - final sets.
   * @param warnings - warnings.
   * @returns result payload.
   */
  function deletionResult(root, targets, outcome, warnings) {
    const { goneSet, remaining, mediaPending } = outcome
    const rootTarget = targets.find(target => target.id === root.id)
    return {
      deleted: goneSet.has(root.id),
      filesRemoved: goneSet.has(root.id) && rootTarget?.dir !== undefined,
      wasLive: rootTarget?.live === true,
      deletedSubagents: goneSet.has(root.id)
        ? targets.filter(target => target.id !== root.id && goneSet.has(target.id)).map(target => target.id)
        : [],
      subagentCount: targets.length - 1,
      remainingSessionIds: remaining.map(target => target.id),
      warnings,
      partialFailure: remaining.length > 0 || warnings.length > 0,
      mediaPending,
      quarantinePath: undefined,
    }
  }

  /**
   * Delete one session and its subagent/side descendants through the native
   * WorkspaceRegistry path.
   * @param id - session id.
   * @param options - media mode.
   * @returns result payload.
   */
  async function deleteSession(id, options = {}) {
    await ready
    assertSessionId(id)
    const secure = options.media === 'purge'
    const root = await resolveTarget(id)
    if (root === undefined) {
      return {
        deleted: false,
        filesRemoved: false,
        deletedSubagents: [],
        warnings: [],
        mediaPending: false,
      }
    }
    let targets = []
    let intent
    let controllers = new Map()
    let prepared
    try {
      prepared = await prepareTargets(root, secure)
      targets = prepared.targets
      intent = prepared.intent
      await journal.put(intent)
      for (const target of targets) {
        const controller = beginCacheDeletion(ctx, target.id, target.header)
        if (controller === undefined) {
          throw new DeleteError('delete-unsupported', `会话 '${target.id}' 的公开投影缓存守卫不可用`, 503)
        }
        controllers.set(target.id, controller)
      }
      await stopTargets(targets)

      // Stop may have disposed managed subagents or removed unmaterialized
      // targets. Recompute before freezing the set used by the native commit.
      const originalLive = new Map(targets.map(target => [target.id, target.live]))
      const refreshed = await collectTargets(root)
      const refreshedIds = new Set(refreshed.map(target => target.id))
      for (const previous of targets) {
        if (!refreshedIds.has(previous.id)) refreshed.push(previous)
      }
      targets = refreshed
      for (const target of targets) {
        target.live = originalLive.get(target.id) ?? target.live
        target.wasLive = originalLive.get(target.id) === true
        if (controllers.has(target.id)) continue
        const controller = beginCacheDeletion(ctx, target.id, target.header)
        if (controller === undefined) {
          throw new DeleteError('delete-unsupported', `会话 '${target.id}' 的公开投影缓存守卫不可用`, 503)
        }
        controllers.set(target.id, controller)
      }
      intent.targets = targets.map(target => ({
        id: target.id,
        header: target.header,
        live: target.wasLive === true,
        dir: target.dir,
        deleted: false,
      }))
      await journal.patch(id, { targets: intent.targets })
      if (secure) {
        const ids = await collectTargetAttachments(targets, [])
        intent.attachmentIds = [...ids]
        await journal.patch(id, { attachmentIds: intent.attachmentIds, mediaPending: ids.size > 0 })
      }
      await releaseLiveForNative(targets)
      if (targets.some(target => isLive(target.id))) {
        throw new DeleteError('release-failed', '仍有 live 会话未释放，拒绝执行原生删除', 409)
      }
    } catch (error) {
      for (const controller of controllers.values()) controller.rollback?.()
      if (intent !== undefined) await journal.remove(id).catch(() => {})
      throw error instanceof DeleteError
        ? error
        : new DeleteError('delete-failed', String(error?.message ?? error), 500)
    }

    const workspace = registry()
    if (workspace === undefined || typeof workspace.deleteSession !== 'function') {
      for (const controller of controllers.values()) controller.rollback?.()
      await journal.remove(id).catch(() => {})
      throw new DeleteError('delete-unsupported', 'workspaceRegistry.deleteSession 不可用', 503)
    }

    let returned
    try {
      returned = await workspace.deleteSession(root.id)
    } catch (error) {
      const state = await partitionTargets(targets, [], [])
      if (state.gone.size === 0) {
        for (const controller of controllers.values()) controller.rollback?.()
        await journal.remove(id).catch(() => {})
        throw nativeError(error)
      }
      const warnings = []
      const extras = [...state.gone].filter(goneId => !targets.some(target => target.id === goneId))
      if (extras.length > 0) warnings.push(`原生删除额外移除了 ${extras.length} 个未预期的后代；其插件级收尾留给启动清理`)
      for (const target of targets) {
        if (!state.gone.has(target.id) || target.dir === undefined) continue
        await fsyncDir(dirname(target.dir))
      }
      intent.phase = 'partial'
      await journal.patch(id, { targets: intent.targets, gone: [...state.gone], phase: 'partial' }).catch(() => {})
      const outcome = await finishIntent({
        intent,
        targets,
        gone: state.gone,
        controllers,
        secure,
        warnings,
      })
      const result = deletionResult(root, targets, outcome, warnings)
      throw new DeleteError('delete-partial', `会话 '${id}' 部分删除`, 500, {
        deletedSubagents: result.deletedSubagents,
        remainingSessionIds: result.remainingSessionIds,
        partialFailure: true,
        mediaPending: outcome.mediaPending,
        warnings,
      })
    }

    const warnings = []
    const state = await partitionTargets(targets, returned, warnings)
    const extras = [...state.gone].filter(goneId => !targets.some(target => target.id === goneId))
    if (extras.length > 0) warnings.push(`原生删除额外移除了 ${extras.length} 个未预期的后代；其插件级收尾留给启动清理`)
    for (const target of targets) {
      if (goneOrReturned(target.id, state, returned) && target.dir !== undefined) await fsyncDir(dirname(target.dir))
    }
    await journal.patch(id, { targets: intent.targets, gone: [...state.gone], phase: 'deleted' }).catch(() => {})
    const outcome = await finishIntent({
      intent,
      targets,
      gone: state.gone,
      controllers,
      secure,
      warnings,
    })
    if (outcome.remaining.length > 0) {
      const result = deletionResult(root, targets, outcome, warnings)
      throw new DeleteError('delete-partial', `会话 '${id}' 部分删除`, 500, {
        deletedSubagents: result.deletedSubagents,
        remainingSessionIds: result.remainingSessionIds,
        partialFailure: true,
        mediaPending: outcome.mediaPending,
        warnings,
      })
    }
    return deletionResult(root, targets, outcome, warnings)
  }

  /** Whether a target belongs to the gone set reported by the native path. */
  function goneOrReturned(id, state, returned) {
    return state.gone.has(id) || (Array.isArray(returned) && returned.includes(id))
  }

  /**
   * Resume one legacy journal entry that used the plugin's old quarantine flow.
   * @param entry - legacy journal entry.
   */
  async function resumeLegacyEntry(entry) {
    const warnings = []
    const targetIds = entry.targets.map(target => target.id)
    for (const target of entry.targets) {
      const targetHeader = target.header
      if (targetHeader === undefined) continue
      if (sessions()?.get?.(target.id) !== undefined) {
        warnings.push(`会话 '${target.id}' 在启动恢复时仍是 live，跳过`)
        continue
      }
      const current = await persistence().stat(target.id).catch(() => undefined)
      if (current !== undefined && current.header.createdAt !== targetHeader.createdAt) {
        warnings.push(`会话 '${target.id}' 已被新生命周期复用，跳过`)
        continue
      }
      if (target.quarantine !== undefined && await exists(target.quarantine)) {
        await deleteQuarantineDir(target.quarantine).catch(error => warnings.push(String(error)))
      } else if (target.direct === true) {
        const found = await findSessionDirByIdentity(sessionsRoot(), target.id).catch(() => undefined)
        if (found !== undefined) await deleteSessionDirDirect(found.dir).catch(error => warnings.push(String(error)))
      } else {
        const resolved = await resolveTarget(target.id).catch(() => undefined)
        if (resolved?.dir !== undefined) {
          const quarantine = await quarantineSessionDir(resolved.dir, target.id, quarantineBase)
          if (quarantine !== undefined) {
            await deleteQuarantineDir(quarantine).catch(error => warnings.push(String(error)))
          } else {
            await deleteSessionDirDirect(resolved.dir).catch(error => warnings.push(String(error)))
          }
        }
      }
      await removeCacheRow({ id: target.id, header: targetHeader }, warnings)
      await cleanWorkspace(target.id, warnings)
      const allSchedule = entry.media === 'purge'
      await cleanSchedule(target.id, allSchedule, warnings)
    }
    if (entry.media === 'purge' && Array.isArray(entry.attachmentIds) && entry.attachmentIds.length > 0) {
      if (noLiveSessions(ctx)) {
        try {
          const result = await purgeMedia({
            ctx,
            persistence: persistence(),
            home,
            targetIds,
            attachmentIds: new Set(entry.attachmentIds),
          })
          if (result.skipped) {
            warnings.push(result.reason ?? '媒体清理跳过')
            warn(ctx, warnings.join('; '))
            return
          }
        } catch (error) {
          warnings.push(`媒体清理失败: ${String(error)}`)
          warn(ctx, warnings.join('; '))
          return
        }
      } else {
        warn(ctx, '仍有 live 会话，媒体清理延后')
        return
      }
    }
    if (warnings.length > 0) {
      warn(ctx, `启动恢复完成但有警告: ${warnings.join('; ')}`)
    }
    await journal.remove(entry.id)
  }

  /**
   * Resume one native-mode journal entry. Use real persistence state as the
   * source of truth and never assume that a previous process reached a phase.
   * @param entry - native journal entry.
   */
  async function resumeNativeEntry(entry) {
    const warnings = []
    const targets = entry.targets.map(target => ({
      ...target,
      wasLive: target.live === true,
    }))
    if (targets.some(target => isLive(target.id))) {
      warn(ctx, `原生删除意图 '${entry.id}' 在启动恢复时仍有 live 会话，保留待后续处理`)
      return
    }
    const capabilities = probeCapabilities(ctx)
    if (!nativeCapabilitiesReady(capabilities)) {
      warn(ctx, `原生删除意图 '${entry.id}' 暂不可恢复：原生能力不可用`)
      return
    }
    const workspace = registry()
    if (workspace === undefined || typeof workspace.deleteSession !== 'function') {
      warn(ctx, `原生删除意图 '${entry.id}' 暂不可恢复：workspaceRegistry 不可用`)
      return
    }
    const returned = []
    const existing = async () => {
      const list = []
      for (const target of targets) {
        try {
          const snapshot = await persistence().stat(target.id)
          if (snapshot === undefined) continue
          target.header = snapshot.header
          list.push(target)
        } catch (error) {
          warnings.push(`无法检查会话 '${target.id}': ${String(error)}`)
        }
      }
      return list
    }
    const deleteOne = async (target) => {
      try {
        const resolved = await resolveTarget(target.id)
        if (resolved === undefined) return
        if (resolved.dir !== undefined) await assertSessionDirectory(resolved.dir, target.id)
        target.dir = resolved.dir
        target.live = resolved.live
        const ids = await workspace.deleteSession(target.id)
        if (Array.isArray(ids)) returned.push(...ids)
      } catch (error) {
        warnings.push(`恢复删除会话 '${target.id}' 失败: ${String(error)}`)
      }
    }
    const rootTarget = targets.find(target => target.id === entry.id)
    const rootStillExists = rootTarget === undefined
      ? false
      : await persistence().stat(rootTarget.id).then(snapshot => snapshot !== undefined, () => true)
    if (rootStillExists && rootTarget !== undefined) {
      await deleteOne(rootTarget)
    } else {
      for (const target of await existing()) {
        if (target.header?.origin === 'subagent' && typeof target.header.parentSession === 'string') {
          const parentStillExists = await persistence().stat(target.header.parentSession).then(snapshot => snapshot !== undefined, () => true)
          if (parentStillExists) continue
        }
        await deleteOne(target)
      }
    }
    for (const target of targets) {
      if ((returned.includes(target.id) || !(await persistence().stat(target.id).then(snapshot => snapshot !== undefined, () => true)))
        && target.dir !== undefined) {
        await fsyncDir(dirname(target.dir))
      }
    }
    const state = await partitionTargets(targets, returned, warnings)
    const extras = [...state.gone].filter(goneId => !targets.some(target => target.id === goneId))
    if (extras.length > 0) warnings.push(`原生删除额外移除了 ${extras.length} 个未预期的后代；其插件级收尾留给启动清理`)
    const goneEntry = {
      ...entry,
      attachmentIds: Array.isArray(entry.attachmentIds) ? entry.attachmentIds : [],
      mediaPending: entry.mediaPending === true,
    }
    const outcome = await finishIntent({
      intent: goneEntry,
      targets,
      gone: state.gone,
      controllers: new Map(),
      secure: entry.media === 'purge',
      warnings,
      recover: true,
    })
    if (warnings.length > 0) warn(ctx, `原生删除恢复 '${entry.id}' 有警告: ${warnings.join('; ')}`)
    return outcome
  }

  /**
   * Resume one journaled operation at startup.
   * @param entry - journal entry.
   */
  async function resumeEntry(entry) {
    if (entry.mode === 'native') return resumeNativeEntry(entry)
    return resumeLegacyEntry(entry)
  }

  /**
   * Startup: resume intents and remove old/orphan residue.
   */
  async function startup() {
    await ready
    for (const entry of journal.list()) {
      try {
        await resumeEntry(entry)
      } catch (error) {
        warn(ctx, `恢复删除意图 '${entry.id}' 失败: ${String(error)}`)
      }
    }
    try {
      const snapshots = await persistence().list()
      const known = new Set(snapshots.map(snapshot => snapshot.header.id))
      for (const live of sessions()?.list?.() ?? []) known.add(live.header.id)
      const cacheTable = getCacheTable(ctx)
      for (const record of await listCacheRecords(home)) {
        if (known.has(record.id)) continue
        if (journal.get(record.id) !== undefined) continue
        if (cacheTable !== undefined) {
          await cacheTable.delete(record.id).catch(() => {})
        } else {
          await removePath(record.path).catch(() => {})
        }
      }
      const service = registry()
      if (service !== undefined) {
        for (const id of service.pinnedSessionIds ?? []) {
          if (!known.has(id) && sessions()?.get?.(id) === undefined) {
            await service.unpinSession?.(id).catch(() => {})
          }
        }
        for (const id of service.archivedSessionIds ?? []) {
          if (!known.has(id) && sessions()?.get?.(id) === undefined) {
            await service.unarchiveSession?.(id).catch(() => {})
          }
        }
      }
    } catch (error) {
      warn(ctx, `孤儿缓存/引用清理失败: ${String(error)}`)
    }
    try {
      const journalPaths = new Set(journal.list().flatMap(entry =>
        entry.targets.map(target => target.quarantine).filter(Boolean)))
      for (const path of await listQuarantine(home)) {
        if (journalPaths.has(path)) continue
        const info = await fs.lstat(path).catch(() => undefined)
        if (info === undefined) continue
        if (Date.now() - info.mtimeMs < 10 * 60 * 1000) continue
        if (info.isDirectory()) await deleteQuarantineDir(path).catch(() => {})
      }
    } catch (error) {
      warn(ctx, `隔离区清理失败: ${String(error)}`)
    }
  }

  /**
   * Health/capability payload.
   * @returns health payload.
   */
  function health() {
    const capabilities = probeCapabilities(ctx)
    return {
      ok: true,
      version: '0.2.0',
      capabilities,
      hotReady: hotCapabilitiesReady(capabilities),
      home,
      api: API_PREFIX,
    }
  }

  return { preview, deleteSession, startup, health, resolveTarget, collectTargets }
}
