import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'

import { createDeleteService, DeleteError } from '../lib/service.js'
import { projectKey } from '../lib/ids.js'

const ROOT = 'session-root'
const CHILD = 'session-child'
const SIDE = 'session-side'

/** Build a temporary home and fake Host context around the public deletion seams. */
async function fixture(options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-session-deleater-test-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const cwd = join(home, 'project')
  await mkdir(cwd, { recursive: true })
  const headers = new Map()
  const dirs = new Map()
  const snapshots = new Map()
  const records = new Map()
  const listeners = new Map()
  const liveSessions = new Map()
  const liveAgents = new Map()
  const sessionStore = new Map()
  const agentStore = new Map()
  const tracker = { writers: new Map(), openHandles: new Set() }
  const calls = {
    native: [],
    nativeStates: [],
    stopRequests: [],
    removed: [],
    workspaceDetach: [],
    unpin: 0,
    unarchive: 0,
    gets: [],
    warnings: [],
    flush: 0,
    sessionDetach: 0,
    agentDetach: 0,
    writerClose: 0,
    cancel: 0,
    idle: 0,
    privateSessionStore: 0,
    privateAgentStore: 0,
    privateTracker: 0,
  }

  const attachmentId = label => `sha256:${label.repeat(64)}`
  const attachmentPath = id => {
    const hex = id.slice('sha256:'.length)
    return join(home, 'attachments', 'v1', 'objects', hex.slice(0, 2), hex)
  }

  const add = async (id, spec = {}) => {
    const header = {
      type: 'session',
      version: 4,
      id,
      createdAt: spec.createdAt ?? 1234567890,
      cwd,
      isSeeded: false,
      delegationDepth: 0,
      ...(spec.origin === undefined ? {} : { origin: spec.origin }),
      ...(spec.parentSession === undefined ? {} : { parentSession: spec.parentSession }),
    }
    const dir = join(home, 'sessions', projectKey(cwd), id)
    await mkdir(dir, { recursive: true })
    await mkdir(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
    const logPath = join(dir, 'session.v4.jsonl.zstd')
    const events = (spec.attachments ?? []).map((attachmentId, seq) => ({
      type: 'user/message',
      seq,
      time: 1,
      data: { content: [{ type: 'image', attachment: { attachmentId } }] },
    }))
    const text = [header, ...events].map(value => JSON.stringify(value)).join('\n') + '\n'
    await writeFile(logPath, zstdCompressSync(text))
    headers.set(id, header)
    dirs.set(id, dir)
    snapshots.set(id, {
      header,
      formatStatus: 'current',
      revision: `rev-${id}`,
      location: { kind: 'jsonl', path: logPath },
    })
    records.set(id, {
      identity: { formatVersion: 4, createdAt: header.createdAt, cwd, isSeeded: false, inheritedEventCount: 0 },
      rows: {},
    })
    for (const attachment of spec.attachments ?? []) {
      const path = attachmentPath(attachment)
      await mkdir(join(path, '..'), { recursive: true })
      await writeFile(path, 'image')
    }
  }

  await add(ROOT, { attachments: options.attachments?.root })
  if (options.withChildren !== false) {
    await add(CHILD, {
      parentSession: ROOT,
      origin: 'subagent',
      createdAt: 1234567891,
      attachments: options.attachments?.child,
    })
    await add(SIDE, {
      parentSession: ROOT,
      origin: 'side',
      createdAt: 1234567892,
      attachments: options.attachments?.side,
    })
  }

  const emit = (name, ...args) => {
    for (const listener of listeners.get(name) ?? []) listener(...args)
  }
  const table = {
    get: id => records.get(id),
    async delete(id) {
      const had = records.has(id)
      records.delete(id)
      return had
    },
    async put(id, value) {
      records.set(id, value)
      emit('domain/changed', {
        domain: 'session_projcache',
        table: 'sessions',
        key: id,
        operation: 'put',
        value,
      })
    },
  }
  const persistence = {
    async stat(id) {
      const snapshot = snapshots.get(id)
      if (snapshot === undefined) return undefined
      try {
        await stat(snapshot.location.path)
      } catch {
        return undefined
      }
      return snapshot
    },
    async list() {
      const found = []
      for (const [id, snapshot] of snapshots) {
        try {
          await stat(snapshot.location.path)
          found.push(snapshot)
        } catch {
          // A deleted artifact disappears from the fake store.
        }
      }
      return found
    },
    capabilities() { return { delete: true } },
    async reserveDeletion() { throw new Error('reserveDeletion is exercised through WorkspaceRegistry') },
  }
  Object.defineProperty(persistence, 'tracker', {
    enumerable: true,
    get() {
      calls.privateTracker += 1
      return tracker
    },
  })
  const sessions = {
    get: id => liveSessions.get(id),
    list: () => [...liveSessions.values()],
    async flush(session) {
      calls.flush += 1
      assert.ok(liveSessions.has(session.header.id))
      return true
    },
  }
  Object.defineProperty(sessions, 'store', {
    enumerable: true,
    get() {
      calls.privateSessionStore += 1
      return sessionStore
    },
  })
  const agents = {
    get: id => liveAgents.get(id),
    list: () => [...liveAgents.values()],
  }
  Object.defineProperty(agents, 'store', {
    enumerable: true,
    get() {
      calls.privateAgentStore += 1
      return agentStore
    },
  })
  agents.detachEntered = function detachEntered(entry) {
    if (entry === undefined || agentStore.get(entry.id) !== entry) return
    agentStore.delete(entry.id)
    liveAgents.delete(entry.id)
    calls.agentDetach += 1
  }
  const collectIds = rootId => {
    const all = [...snapshots.values()].map(snapshot => snapshot.header)
    const children = new Map()
    for (const header of all) {
      if ((header.origin === 'subagent' || header.origin === 'side') && header.parentSession !== undefined) {
        const list = children.get(header.parentSession) ?? []
        list.push(header.id)
        children.set(header.parentSession, list)
      }
    }
    const ids = [rootId]
    for (let index = 0; index < ids.length; index += 1) {
      for (const child of children.get(ids[index]) ?? []) if (!ids.includes(child)) ids.push(child)
    }
    return ids
  }
  const workspace = {
    async deleteSession(rootId) {
      calls.native.push(rootId)
      if (!snapshots.has(rootId)) {
        throw Object.assign(new Error('unknown root'), { name: 'WorkspaceUnknownSessionError' })
      }
      calls.nativeStates.push({
        liveSessions: liveSessions.size,
        liveAgents: liveAgents.size,
        openWriters: tracker.writers.size,
      })
      const ids = collectIds(rootId)
      for (const id of [...ids].reverse()) {
        await rm(dirs.get(id), { recursive: true, force: true })
      }
      return ids
    },
    list() {
      return [{
        workspaceId: 'w1',
        async detachSession(id) { calls.workspaceDetach.push(id) },
      }]
    },
    pinnedSessionIds: [],
    archivedSessionIds: [],
    async unpinSession() { calls.unpin += 1 },
    async unarchiveSession() { calls.unarchive += 1 },
  }
  const ctx = {
    logger: { warn(message) { calls.warnings.push(String(message)) } },
    get(name) {
      calls.gets.push(name)
      if (name === 'sessionPersistence') return persistence
      if (name === 'sessions') return sessions
      if (name === 'agents') return agents
      if (name === 'workspaceRegistry') return workspace
      if (name === 'storageDomain') return { get: domain => domain === 'session_projcache' ? { table: tableName => tableName === 'sessions' ? table : undefined } : undefined }
      return undefined
    },
    on(name, callback) {
      const list = listeners.get(name) ?? []
      list.push(callback)
      listeners.set(name, list)
      return () => {
        const index = list.indexOf(callback)
        if (index !== -1) list.splice(index, 1)
      }
    },
    async parallel(name, payload) {
      if (name === 'workspace/session-stop') calls.stopRequests.push(payload)
    },
    async waterfall(_name, _request, next) { return next() },
    emit(name, ...args) {
      if (name === 'api-session/removed') calls.removed.push(args[0])
    },
  }
  const service = createDeleteService(ctx)
  const markLive = id => {
    const header = headers.get(id)
    const session = { header }
    liveSessions.set(id, session)
    sessionStore.set(id, {
      id,
      detach() {
        liveSessions.delete(id)
        sessionStore.delete(id)
        calls.sessionDetach += 1
      },
    })
    const agent = {
      status: 'idle',
      cancel() { calls.cancel += 1 },
      async whenIdle() { calls.idle += 1 },
    }
    liveAgents.set(id, agent)
    agentStore.set(id, { id, agent })
    const writer = {
      id,
      access: 'write',
      async close() {
        tracker.writers.delete(id)
        tracker.openHandles.delete(writer)
        calls.writerClose += 1
      },
    }
    tracker.writers.set(id, writer)
    tracker.openHandles.add(writer)
  }
  const lateCacheWrite = async id => {
    const snapshot = snapshots.get(id)
    if (snapshot === undefined) throw new Error(`no header for ${id}`)
    await table.put(id, {
      identity: { formatVersion: 4, createdAt: snapshot.header.createdAt, cwd, isSeeded: false, inheritedEventCount: 0 },
      rows: {},
    })
  }
  return {
    home,
    cwd,
    headers,
    dirs,
    snapshots,
    records,
    calls,
    ctx,
    service,
    workspace,
    table,
    add,
    attachmentId,
    attachmentPath,
    collectIds,
    markLive,
    lateCacheWrite,
    async cleanup() {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      await rm(home, { recursive: true, force: true })
    },
  }
}

test('cold delete commits through WorkspaceRegistry, cascades side, and cleans public cache', async () => {
  const f = await fixture()
  try {
    const ids = f.collectIds(ROOT)
    const preview = await f.service.preview(ROOT)
    assert.equal(preview.subagentCount, 2)
    assert.equal(preview.canDelete, true)
    assert.deepEqual(new Set(preview.subagents.map(row => row.id)), new Set([CHILD, SIDE]))
    assert.equal(f.calls.privateSessionStore, 0)
    assert.equal(f.calls.privateAgentStore, 0)
    assert.equal(f.calls.privateTracker, 0)

    const result = await f.service.deleteSession(ROOT, { media: 'keep' })
    assert.equal(result.deleted, true)
    assert.equal(result.filesRemoved, true)
    assert.equal(result.partialFailure, false)
    assert.equal(result.wasLive, false)
    assert.deepEqual(new Set(result.deletedSubagents), new Set([CHILD, SIDE]))
    assert.deepEqual(f.calls.native, [ROOT])
    assert.equal(f.calls.stopRequests.length, 1)
    assert.deepEqual([...f.calls.stopRequests[0].sessionIds].sort(), [...ids].sort())
    assert.deepEqual([...f.calls.removed].sort(), [...ids].sort())
    assert.equal(f.calls.workspaceDetach.length, 0)
    assert.equal(f.calls.unpin, 0)
    assert.equal(f.calls.unarchive, 0)
    assert.equal(f.calls.privateSessionStore, 0)
    assert.equal(f.calls.privateAgentStore, 0)
    assert.equal(f.calls.privateTracker, 0)
    assert.ok(!f.calls.gets.includes('sessionProjectionCache'), 'the cache private requireTable path must not be used')

    for (const id of ids) {
      await assert.rejects(stat(f.dirs.get(id)), { code: 'ENOENT' })
      assert.equal(f.records.has(id), false)
    }
    const journal = JSON.parse(await readFile(join(f.home, 'dsh-session-deleater', 'pending.v1.json'), 'utf8'))
    assert.deepEqual(journal.entries, [])

    await f.lateCacheWrite(ROOT)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(f.records.has(ROOT), false, 'a late checkpoint for the deleted lifecycle is revoked')
  } finally {
    await f.cleanup()
  }
})

test('parent-present subagent deletion is refused without side effects', async () => {
  const f = await fixture()
  try {
    const preview = await f.service.preview(CHILD)
    assert.equal(preview.canDelete, false)
    assert.equal(preview.blockedCode, 'delete-child-unsupported')
    await assert.rejects(
      f.service.deleteSession(CHILD, { media: 'keep' }),
      error => error instanceof DeleteError && error.code === 'delete-child-unsupported' && error.status === 409,
    )
    assert.deepEqual(f.calls.native, [])
    assert.deepEqual(f.calls.stopRequests, [])
    await stat(f.dirs.get(CHILD))
  } finally {
    await f.cleanup()
  }
})

test('live root releases through public stop plus the isolated bridge before native commit', async () => {
  const f = await fixture({ withChildren: false })
  try {
    f.markLive(ROOT)
    const result = await f.service.deleteSession(ROOT, { media: 'keep' })
    assert.equal(result.deleted, true)
    assert.equal(result.wasLive, true)
    assert.deepEqual(f.calls.native, [ROOT])
    assert.deepEqual(f.calls.nativeStates, [{ liveSessions: 0, liveAgents: 0, openWriters: 0 }])
    assert.equal(f.calls.cancel, 1)
    assert.equal(f.calls.idle, 1)
    assert.equal(f.calls.flush, 1)
    assert.equal(f.calls.sessionDetach, 1)
    assert.equal(f.calls.agentDetach, 1)
    assert.equal(f.calls.writerClose, 1)
    assert.deepEqual(f.calls.removed, [], 'session/disposed owns the live removal notification')
  } finally {
    await f.cleanup()
  }
})

test('partial native failure keeps the survivor and never purges attachments it references', async () => {
  const shared = 'a'.repeat(64)
  const rootOnly = 'b'.repeat(64)
  const childOnly = 'c'.repeat(64)
  const sharedId = `sha256:${shared}`
  const rootOnlyId = `sha256:${rootOnly}`
  const childOnlyId = `sha256:${childOnly}`
  const f = await fixture({
    withChildren: false,
    attachments: { root: [sharedId, rootOnlyId] },
  })
  try {
    await (async () => {
      const header = {
        type: 'session', version: 4, id: CHILD, createdAt: 1234567891, cwd: f.cwd,
        isSeeded: false, delegationDepth: 0, origin: 'subagent', parentSession: ROOT,
      }
      const dir = join(f.home, 'sessions', projectKey(f.cwd), CHILD)
      await mkdir(dir, { recursive: true })
      const logPath = join(dir, 'session.v4.jsonl.zstd')
      const events = [sharedId, childOnlyId].map((attachmentId, seq) => ({
        type: 'user/message', seq, time: 1,
        data: { content: [{ type: 'image', attachment: { attachmentId } }] },
      }))
      await writeFile(logPath, zstdCompressSync([header, ...events].map(value => JSON.stringify(value)).join('\n') + '\n'))
      f.headers.set(CHILD, header)
      f.dirs.set(CHILD, dir)
      f.snapshots.set(CHILD, {
        header, formatStatus: 'current', revision: `rev-${CHILD}`,
        location: { kind: 'jsonl', path: logPath },
      })
      f.records.set(CHILD, {
        identity: { formatVersion: 4, createdAt: header.createdAt, cwd: f.cwd, isSeeded: false, inheritedEventCount: 0 },
        rows: {},
      })
    })()
    const childPath = f.attachmentPath(childOnlyId)
    await mkdir(join(childPath, '..'), { recursive: true })
    await writeFile(childPath, 'child image')
    f.workspace.deleteSession = async () => {
      f.calls.native.push(ROOT)
      await rm(f.dirs.get(CHILD), { recursive: true, force: true })
      throw Object.assign(new Error('partial deletion'), {
        name: 'WorkspaceSessionDeleteFailedError',
        remainingSessionIds: [ROOT],
      })
    }
    const result = f.service.deleteSession(ROOT, { media: 'purge' })
    await assert.rejects(result, error => (
      error instanceof DeleteError
      && error.code === 'delete-partial'
      && error.status === 500
      && error.remainingSessionIds.includes(ROOT)
    ))
    await stat(f.dirs.get(ROOT))
    assert.equal(f.records.has(ROOT), true)
    assert.equal(f.records.has(CHILD), false)
    assert.equal(await stat(f.attachmentPath(sharedId)).then(() => true), true)
    assert.equal(await stat(f.attachmentPath(rootOnlyId)).then(() => true), true)
    await assert.rejects(stat(f.attachmentPath(childOnlyId)), { code: 'ENOENT' })
    const journal = JSON.parse(await readFile(join(f.home, 'dsh-session-deleater', 'pending.v1.json'), 'utf8'))
    assert.equal(journal.entries.length, 1)
    assert.equal(journal.entries[0].mode, 'native')
    assert.deepEqual(journal.entries[0].gone, [CHILD])

    await f.lateCacheWrite(ROOT)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(f.records.has(ROOT), true, 'the surviving lifecycle is no longer guarded')
    await f.lateCacheWrite(CHILD)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(f.records.has(CHILD), false, 'the deleted lifecycle stays guarded')
  } finally {
    await f.cleanup()
  }
})

test('missing native or cache capability refuses before stopping or writing files', async () => {
  const f = await fixture({ withChildren: false })
  try {
    f.workspace.deleteSession = undefined
    const preview = await f.service.preview(ROOT)
    assert.equal(preview.canDelete, false)
    await assert.rejects(
      f.service.deleteSession(ROOT, { media: 'keep' }),
      error => error instanceof DeleteError && error.code === 'delete-unsupported' && error.status === 503,
    )
    assert.deepEqual(f.calls.native, [])
    assert.deepEqual(f.calls.stopRequests, [])
    await stat(f.dirs.get(ROOT))
  } finally {
    await f.cleanup()
  }
})

test('secure purge removes unique media across the native cascade and keeps shared media', async () => {
  const rootOnly = 'e'.repeat(64)
  const childOnly = 'f'.repeat(64)
  const probe = await fixture({ withChildren: false })
  try {
    const sharedId = `sha256:${'d'.repeat(64)}`
    const rootOnlyId = `sha256:${rootOnly}`
    const childOnlyId = `sha256:${childOnly}`
    await probe.add('session-other', { attachments: [sharedId] })
    probe.records.set(ROOT, {
      identity: { formatVersion: 4, createdAt: probe.headers.get(ROOT).createdAt, cwd: probe.cwd, isSeeded: false, inheritedEventCount: 0 },
      rows: {},
    })
    // Rebuild the root log so it references the shared and root-unique media.
    {
      const header = probe.headers.get(ROOT)
      const logPath = join(probe.dirs.get(ROOT), 'session.v4.jsonl.zstd')
      const events = [sharedId, rootOnlyId].map((attachmentId, seq) => ({
        type: 'user/message', seq, time: 1,
        data: { content: [{ type: 'image', attachment: { attachmentId } }] },
      }))
      await writeFile(logPath, zstdCompressSync([header, ...events].map(value => JSON.stringify(value)).join('\n') + '\n'))
      for (const id of [sharedId, rootOnlyId]) {
        const path = probe.attachmentPath(id)
        await mkdir(join(path, '..'), { recursive: true })
        await writeFile(path, 'image')
      }
    }
    {
      const header = {
        type: 'session', version: 4, id: CHILD, createdAt: 1234567891, cwd: probe.cwd,
        isSeeded: false, delegationDepth: 0, origin: 'subagent', parentSession: ROOT,
      }
      const dir = join(probe.home, 'sessions', projectKey(probe.cwd), CHILD)
      await mkdir(dir, { recursive: true })
      const logPath = join(dir, 'session.v4.jsonl.zstd')
      const events = [childOnlyId].map((attachmentId, seq) => ({
        type: 'user/message', seq, time: 1,
        data: { content: [{ type: 'image', attachment: { attachmentId } }] },
      }))
      await writeFile(logPath, zstdCompressSync([header, ...events].map(value => JSON.stringify(value)).join('\n') + '\n'))
      probe.headers.set(CHILD, header)
      probe.dirs.set(CHILD, dir)
      probe.snapshots.set(CHILD, {
        header, formatStatus: 'current', revision: `rev-${CHILD}`,
        location: { kind: 'jsonl', path: logPath },
      })
      probe.records.set(CHILD, {
        identity: { formatVersion: 4, createdAt: header.createdAt, cwd: probe.cwd, isSeeded: false, inheritedEventCount: 0 },
        rows: {},
      })
      const childPath = probe.attachmentPath(childOnlyId)
      await mkdir(join(childPath, '..'), { recursive: true })
      await writeFile(childPath, 'child image')
    }
    const result = await probe.service.deleteSession(ROOT, { media: 'purge' })
    assert.equal(result.deleted, true)
    assert.equal(result.partialFailure, false)
    assert.equal(result.mediaPending, false)
    assert.equal(await stat(probe.attachmentPath(sharedId)).then(() => true), true)
    await assert.rejects(stat(probe.attachmentPath(rootOnlyId)), { code: 'ENOENT' })
    await assert.rejects(stat(probe.attachmentPath(childOnlyId)), { code: 'ENOENT' })
  } finally {
    await probe.cleanup()
  }
})

test('startup resumes a native intent and only finishes gone members', async () => {
  const f = await fixture()
  try {
    const entry = {
      id: ROOT,
      header: f.headers.get(ROOT),
      createdAt: Date.now(),
      phase: 'starting',
      mode: 'native',
      media: 'keep',
      mediaPending: false,
      attachmentIds: [],
      targets: [ROOT, CHILD, SIDE].map(id => ({
        id,
        header: f.headers.get(id),
        live: false,
        dir: f.dirs.get(id),
        deleted: false,
      })),
    }
    const journalPath = join(f.home, 'dsh-session-deleater', 'pending.v1.json')
    await mkdir(join(f.home, 'dsh-session-deleater'), { recursive: true })
    await writeFile(journalPath, JSON.stringify({ version: 1, entries: [entry] }))
    const recovered = createDeleteService(f.ctx)
    await recovered.startup()
    assert.deepEqual(f.calls.native, [ROOT])
    for (const id of [ROOT, CHILD, SIDE]) {
      await assert.rejects(stat(f.dirs.get(id)), { code: 'ENOENT' })
      assert.equal(f.records.has(id), false)
    }
    assert.deepEqual(new Set(f.calls.workspaceDetach), new Set([ROOT, CHILD, SIDE]))
    const journal = JSON.parse(await readFile(journalPath, 'utf8'))
    assert.deepEqual(journal.entries, [])
  } finally {
    await f.cleanup()
  }
})

test('legacy quarantine journal entries remain recoverable', async () => {
  const f = await fixture({ withChildren: false })
  try {
    const entry = {
      id: ROOT,
      header: f.headers.get(ROOT),
      createdAt: Date.now(),
      phase: 'renamed',
      media: 'keep',
      mediaPending: false,
      attachmentIds: [],
      targets: [{
        id: ROOT,
        header: f.headers.get(ROOT),
        live: false,
        quarantine: undefined,
        direct: false,
        deleted: false,
      }],
    }
    const journalPath = join(f.home, 'dsh-session-deleater', 'pending.v1.json')
    await mkdir(join(f.home, 'dsh-session-deleater'), { recursive: true })
    await writeFile(journalPath, JSON.stringify({ version: 1, entries: [entry] }))
    const recovered = createDeleteService(f.ctx)
    await recovered.startup()
    await assert.rejects(stat(f.dirs.get(ROOT)), { code: 'ENOENT' })
    assert.equal(f.records.has(ROOT), false)
    assert.deepEqual(f.calls.workspaceDetach, [ROOT])
    const journal = JSON.parse(await readFile(journalPath, 'utf8'))
    assert.deepEqual(journal.entries, [])
  } finally {
    await f.cleanup()
  }
})
