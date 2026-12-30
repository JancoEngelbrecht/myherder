import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Mock api.js before importing syncManager
vi.mock('../services/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    head: vi.fn(),
  },
}))

// Mock navigator.onLine (default true)
let _onLine = true
Object.defineProperty(navigator, 'onLine', { get: () => _onLine, configurable: true })

// Suppress Background Sync API (not in jsdom)
if (!('serviceWorker' in navigator)) {
  Object.defineProperty(navigator, 'serviceWorker', { value: undefined, configurable: true })
}

import Dexie from 'dexie'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db, { ensureDeviceId } from '../db/indexedDB'
import {
  enqueue,
  enqueueMany,
  hasPending,
  getPending,
  getPendingCount,
  pendingCount,
  failedItems,
  conflicts,
  waitingItems,
  dismissConflict,
  MAX_ATTEMPTS,
  connection,
  isOnline,
  isSyncing,
  lastSyncTime,
  initialSyncProgress,
  pushChanges,
  pullChanges,
  sync,
  initialSync,
  init,
  destroyListeners,
  PULL_INTERVAL_MS,
  PULL_CHUNK_SIZE,
  cacheServerRows,
  offlineWindowFrom,
  animalsVersion,
  milkVersion,
  requestFullPull,
  rowAfterPush,
  updateRequired,
} from '../services/syncManager'

const api = _api as unknown as MockedApi

// ── Helpers ─────────────────────────────────────────────────────

async function clearAllTables() {
  const tableNames = db.tables.map((t) => t.name)
  for (const name of tableNames) {
    await db.table(name).clear()
  }
}

function resetState() {
  connection.value = 'online'
  isSyncing.value = false
  pendingCount.value = 0
  lastSyncTime.value = null
  failedItems.value = []
  conflicts.value = []
  initialSyncProgress.value = null
  updateRequired.value = false
  _onLine = true
}

// ── Setup / Teardown ────────────────────────────────────────────

beforeEach(async () => {
  vi.clearAllMocks()
  resetState()
  // Ensure DB is open and clean
  if (!db.isOpen()) await db.open()
  await clearAllTables()
})

afterEach(() => {
  destroyListeners()
})

// ═══════════════════════════════════════════════════════════════
// PHASE 1: Queue Operations
// ═══════════════════════════════════════════════════════════════

describe('syncManager — queue operations', () => {
  describe('enqueue', () => {
    it('adds an entry to syncQueue with correct shape', async () => {
      await enqueue('animals', 'create', 'cow-1', { id: 'cow-1', name: 'Bessie' })

      const entries = await db.syncQueue.toArray()
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({
        id: 'cow-1',
        entityType: 'animals',
        action: 'create',
        data: { id: 'cow-1', name: 'Bessie' },
        attempts: 0,
        lastError: null,
      })
      expect(entries[0].createdAt).toBeTruthy()
      expect(entries[0].autoId).toBeGreaterThan(0)
    })

    it('increments pendingCount reactive ref', async () => {
      expect(pendingCount.value).toBe(0)
      await enqueue('animals', 'create', 'cow-1', { id: 'cow-1' })
      expect(pendingCount.value).toBe(1)
      await enqueue('animals', 'update', 'cow-2', { id: 'cow-2' })
      expect(pendingCount.value).toBe(2)
    })
  })

  // One queue entry per record keeps the server's view simple and ordered:
  // later offline edits fold into what is already waiting.
  describe('enqueue compaction', () => {
    it('folds an update into a pending create (one create with the latest values)', async () => {
      await enqueue('animals', 'create', 'cow-1', { id: 'cow-1', name: 'A', sex: 'female' })
      await enqueue('animals', 'update', 'cow-1', { name: 'B' })

      const entries = await db.syncQueue.toArray()
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({
        action: 'create',
        data: { id: 'cow-1', name: 'B', sex: 'female' },
      })
    })

    it('merges two updates and keeps the first clash base', async () => {
      await enqueue('animals', 'update', 'cow-1', { name: 'B' }, { baseUpdatedAt: 'T1' })
      await enqueue('animals', 'update', 'cow-1', { notes: 'x' }, { baseUpdatedAt: 'T2' })

      const entries = await db.syncQueue.toArray()
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({
        action: 'update',
        data: { name: 'B', notes: 'x' },
        baseUpdatedAt: 'T1',
      })
    })

    it('drops a create and its updates when the record is deleted before syncing', async () => {
      await enqueue('animals', 'create', 'cow-1', { id: 'cow-1' })
      await enqueue('animals', 'update', 'cow-1', { name: 'B' })
      await enqueue('animals', 'delete', 'cow-1', { id: 'cow-1' })

      expect(await db.syncQueue.count()).toBe(0)
      expect(pendingCount.value).toBe(0)
    })

    it('replaces pending updates with the delete', async () => {
      await enqueue('animals', 'update', 'cow-1', { name: 'B' }, { baseUpdatedAt: 'T1' })
      await enqueue('animals', 'delete', 'cow-1', { id: 'cow-1' })

      const entries = await db.syncQueue.toArray()
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({ action: 'delete', baseUpdatedAt: null })
    })

    it('never merges into an entry that is already being pushed', async () => {
      await enqueue('animals', 'create', 'cow-1', { id: 'cow-1', name: 'A' })
      const [entry] = await db.syncQueue.toArray()
      await db.syncQueue.update(entry.autoId, { pushingSince: new Date().toISOString() })

      await enqueue('animals', 'update', 'cow-1', { name: 'B' })

      const entries = await db.syncQueue.orderBy('autoId').toArray()
      expect(entries).toHaveLength(2)
      expect(entries[0].data.name).toBe('A')
      expect(entries[1]).toMatchObject({ action: 'update', data: { name: 'B' } })
    })

    it('keeps different entity types apart', async () => {
      await enqueue('animals', 'create', 'id-1', { id: 'id-1' })
      await enqueue('treatments', 'update', 'id-1', { notes: 'x' })

      expect(await db.syncQueue.count()).toBe(2)
    })

    // A change sent without an answer may already be on the server: later
    // changes go after it as their own entries, never folded or dropped
    it('an edit after a sent create is queued after it, not folded in', async () => {
      await enqueue('milkRecords', 'create', 'm-1', { id: 'm-1', litres: 12 }, { sent: true })
      await enqueue('milkRecords', 'update', 'm-1', { litres: 14 })

      const entries = await db.syncQueue.orderBy('autoId').toArray()
      expect(entries).toHaveLength(2)
      expect(entries[0]).toMatchObject({ action: 'create', data: { litres: 12 }, sent: true })
      expect(entries[1]).toMatchObject({ action: 'update', data: { litres: 14 } })
      expect(entries[1].sent).toBeUndefined()
    })

    it('a delete after a sent create keeps the create: the server may hold it', async () => {
      await enqueue('milkRecords', 'create', 'm-1', { id: 'm-1', litres: 12 }, { sent: true })
      await enqueue('milkRecords', 'delete', 'm-1', { id: 'm-1' })

      const entries = await db.syncQueue.orderBy('autoId').toArray()
      expect(entries.map((e) => e.action)).toEqual(['create', 'delete'])
    })

    it('dropSent: a delete the server already handled drops sent entries too', async () => {
      await enqueue('treatments', 'create', 't-1', { id: 't-1' }, { sent: true })
      await enqueueMany('treatments', 'delete', [{ id: 't-1', data: { id: 't-1' } }], {
        dropSent: true,
      })

      expect(await db.syncQueue.count()).toBe(0)
    })

    it('never folds into an entry whose push was cut off (reload mid-push)', async () => {
      await enqueue('milkRecords', 'create', 'm-1', { id: 'm-1', litres: 12 })
      const [entry] = await db.syncQueue.toArray()
      // Marked by a push 3 minutes ago that never finished: no longer "in flight"
      await db.syncQueue.update(entry.autoId, {
        pushingSince: new Date(Date.now() - 3 * 60_000).toISOString(),
      })

      await enqueue('milkRecords', 'update', 'm-1', { litres: 14 })

      const entries = await db.syncQueue.orderBy('autoId').toArray()
      expect(entries.map((e) => e.action)).toEqual(['create', 'update'])
      expect(entries[0].data.litres).toBe(12)
    })

    it('an abandoned push leaves its entries marked as sent', async () => {
      await enqueue('milkRecords', 'create', 'm-1', { id: 'm-1', litres: 12 })
      const [entry] = await db.syncQueue.toArray()
      await db.syncQueue.update(entry.autoId, {
        pushingSince: new Date(Date.now() - 10 * 60_000).toISOString(),
      })

      await init()
      destroyListeners()

      const [after] = await db.syncQueue.toArray()
      expect(after.pushingSince).toBeUndefined()
      expect(after.sent).toBe(true)
    })
  })

  describe('hasPending', () => {
    it('reports whether a record has unsent changes', async () => {
      expect(await hasPending('animals', 'cow-1')).toBe(false)
      await enqueue('animals', 'create', 'cow-1', { id: 'cow-1' })
      expect(await hasPending('animals', 'cow-1')).toBe(true)
      expect(await hasPending('treatments', 'cow-1')).toBe(false)
    })
  })

  describe('getPending', () => {
    it('returns entries ordered by createdAt', async () => {
      // Enqueue with slight delays to ensure different timestamps
      await enqueue('animals', 'create', 'cow-a', { id: 'cow-a' })
      await enqueue('animals', 'create', 'cow-b', { id: 'cow-b' })
      await enqueue('animals', 'create', 'cow-c', { id: 'cow-c' })

      const pending = await getPending()
      expect(pending).toHaveLength(3)
      expect(pending[0].id).toBe('cow-a')
      expect(pending[2].id).toBe('cow-c')
    })
  })

  describe('getPendingCount', () => {
    it('returns count of all queue entries', async () => {
      expect(await getPendingCount()).toBe(0)
      await enqueue('animals', 'create', 'cow-1', { id: 'cow-1' })
      expect(await getPendingCount()).toBe(1)
    })
  })

  describe('ensureDeviceId', () => {
    it('generates and persists a deviceId on first call', async () => {
      const id = await ensureDeviceId()
      expect(id).toBeTruthy()
      expect(typeof id).toBe('string')

      const entry = await db.syncMeta.get('deviceId')
      expect(entry.value).toBe(id)
    })

    it('returns the same deviceId on subsequent calls', async () => {
      const id1 = await ensureDeviceId()
      const id2 = await ensureDeviceId()
      expect(id1).toBe(id2)
    })

    it('callers at the same moment on a fresh device all get one id', async () => {
      await db.syncMeta.delete('deviceId')
      const ids = await Promise.all([ensureDeviceId(), ensureDeviceId(), ensureDeviceId()])
      expect(new Set(ids).size).toBe(1)
      expect((await db.syncMeta.get('deviceId')).value).toBe(ids[0])
    })

    it('a second tab asking at the same moment gets the same id', async () => {
      await db.syncMeta.delete('deviceId')
      const otherTab = new Dexie(db.name)
      otherTab.version(db.verno).stores({ syncMeta: 'key' })
      const otherTabId = otherTab.transaction('rw', 'syncMeta', async () => {
        const table = otherTab.table('syncMeta')
        const entry = await table.get('deviceId')
        if (entry) return entry.value
        await table.put({ key: 'deviceId', value: 'other-tab-id' })
        return 'other-tab-id'
      })
      const [ours, theirs] = await Promise.all([ensureDeviceId(), otherTabId])
      otherTab.close()
      expect(ours).toBe(theirs)
    })
  })
})

// ═══════════════════════════════════════════════════════════════
// PHASE 2: Push / Pull / Sync
// ═══════════════════════════════════════════════════════════════

describe('syncManager — pushChanges', () => {
  it('sends one change per record per push; the next goes on the version the server saved', async () => {
    await enqueue('milkRecords', 'create', 'm-1', { id: 'm-1', litres: 12 }, { sent: true })
    await enqueue('milkRecords', 'update', 'm-1', { litres: 14 })
    api.post.mockResolvedValueOnce({
      data: {
        results: [
          {
            id: 'm-1',
            entityType: 'milkRecords',
            status: 'applied',
            serverData: { id: 'm-1', litres: 12, updated_at: 'S1' },
          },
        ],
      },
    })
    api.post.mockResolvedValueOnce({
      data: { results: [{ id: 'm-1', entityType: 'milkRecords', status: 'applied' }] },
    })

    await pushChanges() // two rounds: the update goes after the create's answer

    expect(api.post).toHaveBeenCalledTimes(2)
    const first = api.post.mock.calls[0][1].changes
    const second = api.post.mock.calls[1][1].changes
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({ action: 'create', data: { litres: 12 } })
    expect(second).toEqual([expect.objectContaining({ action: 'update', baseUpdatedAt: 'S1' })])
    expect(await getPendingCount()).toBe(0)
  })

  it('keeps queue order: a retyped milking never reaches the server before the delete of the old one', async () => {
    // A late save (sent, may be on the server), cleared (delete), typed again (new id)
    await enqueue('milkRecords', 'create', 'm-old', { id: 'm-old', litres: 12 }, { sent: true })
    await enqueue('milkRecords', 'delete', 'm-old', { id: 'm-old' })
    await enqueue('milkRecords', 'create', 'm-new', { id: 'm-new', litres: 14 })
    api.post.mockImplementation(async (_url, body) => ({
      data: {
        results: body.changes.map((c) => ({
          id: c.id,
          entityType: c.entityType,
          status: 'applied',
        })),
      },
    }))

    await pushChanges()

    const rounds = api.post.mock.calls.map((call) =>
      call[1].changes.map((c) => `${c.action}:${c.id}`)
    )
    expect(rounds).toEqual([['create:m-old'], ['delete:m-old', 'create:m-new']])
    expect(await getPendingCount()).toBe(0)
  })

  it('stops after a push without an answer: no second round', async () => {
    await enqueue('milkRecords', 'create', 'm-1', { id: 'm-1' }, { sent: true })
    await enqueue('milkRecords', 'update', 'm-1', { litres: 3 })
    api.post.mockRejectedValue(Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }))

    await pushChanges()

    expect(api.post).toHaveBeenCalledTimes(1)
    expect(await db.syncQueue.count()).toBe(2)
  })

  it('a refused change is not re-sent in the same sync', async () => {
    await enqueue('milkRecords', 'create', 'm-1', { id: 'm-1' }, { sent: true })
    await enqueue('milkRecords', 'update', 'm-1', { litres: 3 })
    api.post.mockResolvedValue({
      data: {
        results: [{ id: 'm-1', entityType: 'milkRecords', status: 'error', error: 'busy' }],
      },
    })

    await pushChanges()

    expect(api.post).toHaveBeenCalledTimes(1)
  })

  it('a refused change holds back only its own record: the rest of the queue goes on', async () => {
    await enqueue('milkRecords', 'create', 'm-x', { id: 'm-x' }, { sent: true })
    await enqueue('milkRecords', 'update', 'm-x', { litres: 3 })
    await enqueue('milkRecords', 'create', 'm-2', { id: 'm-2' })
    await enqueue('milkRecords', 'create', 'm-3', { id: 'm-3' })
    api.post.mockImplementation(async (_url, body) => ({
      data: {
        results: body.changes.map((c) =>
          c.id === 'm-x'
            ? { id: c.id, entityType: c.entityType, status: 'error', error: 'NOT_FOUND' }
            : { id: c.id, entityType: c.entityType, status: 'applied' }
        ),
      },
    }))

    await pushChanges()

    const rounds = api.post.mock.calls.map((call) => call[1].changes.map((c) => c.id))
    expect(rounds).toEqual([['m-x'], ['m-2', 'm-3']])
    const left = (await db.syncQueue.toArray()).map((e) => `${e.action}:${e.id}`)
    expect(left).toEqual(['create:m-x', 'update:m-x'])
  })

  it('pushes in the order changes were saved, whatever the phone clock says', async () => {
    await enqueue('milkRecords', 'create', 'm-a', { id: 'm-a' })
    await enqueue('milkRecords', 'delete', 'm-a', { id: 'm-a' }) // folds away: never sent
    await enqueue('milkRecords', 'create', 'm-a', { id: 'm-a' }, { sent: true })
    await enqueue('milkRecords', 'delete', 'm-a', { id: 'm-a' })
    // The clock went back between the two saves
    const [first, second] = await db.syncQueue.orderBy('autoId').toArray()
    await db.syncQueue.update(second.autoId, { createdAt: '2000-01-01T00:00:00.000Z' })
    api.post.mockImplementation(async (_url, body) => ({
      data: {
        results: body.changes.map((c) => ({
          id: c.id,
          entityType: c.entityType,
          status: 'applied',
        })),
      },
    }))

    await pushChanges()

    expect(first.action).toBe('create')
    const rounds = api.post.mock.calls.map((call) => call[1].changes.map((c) => c.action))
    expect(rounds).toEqual([['create'], ['delete']])
  })

  it('a push without an answer marks its entries as sent and keeps them', async () => {
    await enqueue('milkRecords', 'create', 'm-1', { id: 'm-1', litres: 12 })
    api.post.mockRejectedValue(Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }))

    await pushChanges().catch(() => {})

    const [entry] = await db.syncQueue.toArray()
    expect(entry).toMatchObject({ sent: true, attempts: 0 })
    expect(entry.pushingSince).toBeUndefined()
  })

  describe('a later change of the record is still queued when the server answers', () => {
    const serverRow = (extra = {}) => ({
      id: 'm-1',
      animal_id: 'c1',
      litres: 10,
      server_only: 'x',
      updated_at: '2026-12-18T06:00:00.000Z',
      ...extra,
    })

    /** Round 1 answers the sent create; round 2 shows what the phone holds by then. */
    async function pushTwoRounds(first: object) {
      let rowBetweenRounds: any = null
      api.post.mockImplementation(async (_url, body) => {
        if (api.post.mock.calls.length === 1) return { data: { results: [first] } }
        rowBetweenRounds = await db.milkRecords.get('m-1')
        return {
          data: {
            results: body.changes.map((c) => ({
              id: c.id,
              entityType: c.entityType,
              status: 'applied',
            })),
          },
        }
      })
      await pushChanges()
      return rowBetweenRounds
    }

    it("the phone's newer value stays on top of the server's older row (server updated_at kept)", async () => {
      await db.milkRecords.put({ id: 'm-1', animal_id: 'c1', litres: 12, display: 'kept' })
      await enqueue('milkRecords', 'create', 'm-1', { id: 'm-1', litres: 10 }, { sent: true })
      await enqueue('milkRecords', 'update', 'm-1', { litres: 12 }, { baseUpdatedAt: 'old' })

      const row = await pushTwoRounds({
        id: 'm-1',
        entityType: 'milkRecords',
        status: 'applied',
        serverData: serverRow(),
      })

      expect(row).toMatchObject({
        litres: 12,
        server_only: 'x',
        display: 'kept',
        updated_at: '2026-12-18T06:00:00.000Z',
      })
    })

    it('a delete queued after it keeps the row gone', async () => {
      await enqueue('milkRecords', 'create', 'm-1', { id: 'm-1', litres: 10 }, { sent: true })
      await enqueue('milkRecords', 'delete', 'm-1', { id: 'm-1' })

      const row = await pushTwoRounds({
        id: 'm-1',
        entityType: 'milkRecords',
        status: 'applied',
        serverData: serverRow(),
      })

      expect(row).toBeUndefined()
    })

    it("the conflict branch also keeps the phone's later change on top", async () => {
      await db.milkRecords.put({ id: 'm-1', animal_id: 'c1', litres: 12 })
      await enqueue('milkRecords', 'create', 'm-1', { id: 'm-1', litres: 11 }, { sent: true })
      await enqueue('milkRecords', 'update', 'm-1', { litres: 12 }, { baseUpdatedAt: 'old' })

      const row = await pushTwoRounds({
        id: 'm-1',
        entityType: 'milkRecords',
        status: 'conflict',
        serverData: serverRow({ id: 'm-1', litres: 10 }),
      })

      expect(row).toMatchObject({
        litres: 12,
        server_only: 'x',
        updated_at: '2026-12-18T06:00:00.000Z',
      })
    })

    it("a clash that returns another worker's record stores that record as it is (I5)", async () => {
      await db.milkRecords.put({ id: 'm-1', animal_id: 'c1', litres: 13 })
      await enqueue('milkRecords', 'create', 'm-1', { id: 'm-1', litres: 12 }, { sent: true })
      await enqueue('milkRecords', 'update', 'm-1', { litres: 13 }, { baseUpdatedAt: 'old' })
      api.post.mockImplementation(async (_url, body) => ({
        data: {
          results: body.changes.map((c) =>
            c.action === 'create'
              ? {
                  id: c.id,
                  entityType: c.entityType,
                  status: 'conflict',
                  serverData: serverRow({ id: 'm-other', litres: 10 }),
                }
              : { id: c.id, entityType: c.entityType, status: 'error', code: 'NOT_FOUND' }
          ),
        },
      }))

      await pushChanges()

      expect(await db.milkRecords.get('m-other')).toMatchObject({
        litres: 10,
        updated_at: '2026-12-18T06:00:00.000Z',
      })
      expect(await db.milkRecords.get('m-1')).toBeUndefined()
    })

    it("a delete queued for my own record does not stop the other worker's record being stored (I5)", async () => {
      await enqueue('milkRecords', 'create', 'm-1', { id: 'm-1', litres: 12 }, { sent: true })
      await enqueue('milkRecords', 'delete', 'm-1', { id: 'm-1' })
      api.post.mockImplementation(async (_url, body) => ({
        data: {
          results: body.changes.map((c) => ({
            id: c.id,
            entityType: c.entityType,
            ...(c.action === 'create'
              ? { status: 'conflict', serverData: serverRow({ id: 'm-other', litres: 10 }) }
              : { status: 'applied' }),
          })),
        },
      }))

      await pushChanges()

      expect(await db.milkRecords.get('m-other')).toMatchObject({ litres: 10 })
    })

    it('with nothing queued behind it the server row is stored as before', async () => {
      await enqueue('milkRecords', 'create', 'm-1', { id: 'm-1', litres: 10 })
      api.post.mockResolvedValue({
        data: {
          results: [
            { id: 'm-1', entityType: 'milkRecords', status: 'applied', serverData: serverRow() },
          ],
        },
      })

      await pushChanges()

      expect(await db.milkRecords.get('m-1')).toMatchObject({ litres: 10, server_only: 'x' })
    })

    it('rowAfterPush lays the later patches on the server row in queue order', () => {
      const row = rowAfterPush(
        { id: 'a', local_only: 1, litres: 1 },
        { id: 'a', litres: 2, updated_at: 'S' },
        [{ data: { litres: 3, note: 'n' } }, { data: { litres: 4 } }]
      )
      expect(row).toEqual({ id: 'a', local_only: 1, litres: 4, note: 'n', updated_at: 'S' })
    })
  })

  it('sends pending items to POST /sync/push with correct payload', async () => {
    await enqueue('animals', 'create', 'cow-1', { id: 'cow-1', name: 'A' })
    await enqueue('animals', 'update', 'cow-2', { name: 'B' }, { baseUpdatedAt: 'T1' })

    api.post.mockResolvedValue({
      data: {
        results: [
          { id: 'cow-1', entityType: 'animals', status: 'applied' },
          { id: 'cow-2', entityType: 'animals', status: 'applied' },
        ],
      },
    })

    await pushChanges()

    expect(api.post).toHaveBeenCalledWith(
      '/sync/push',
      {
        deviceId: expect.any(String),
        changes: [
          {
            id: 'cow-1',
            entityType: 'animals',
            action: 'create',
            data: { id: 'cow-1', name: 'A' },
            baseUpdatedAt: null,
          },
          {
            id: 'cow-2',
            entityType: 'animals',
            action: 'update',
            data: { name: 'B' },
            baseUpdatedAt: 'T1',
          },
        ],
      },
      { timeout: 60_000 }
    )
    expect(await getPendingCount()).toBe(0)
    // In-flight marks are cleared afterwards
    expect((await db.syncQueue.toArray()).every((e) => !e.pushingSince)).toBe(true)
  })

  it('re-sends abandoned entries, and stops at one another push is sending (nothing overtakes it)', async () => {
    await enqueue('animals', 'create', 'cow-stale', { id: 'cow-stale' })
    await enqueue('animals', 'create', 'cow-busy', { id: 'cow-busy' })
    await enqueue('animals', 'create', 'cow-after', { id: 'cow-after' })
    const [stale, busy] = await db.syncQueue.orderBy('autoId').toArray()
    await db.syncQueue.update(busy.autoId, { pushingSince: new Date().toISOString() })
    await db.syncQueue.update(stale.autoId, {
      pushingSince: new Date(Date.now() - 10 * 60_000).toISOString(),
    })
    api.post.mockResolvedValue({
      data: { results: [{ id: 'cow-stale', entityType: 'animals', status: 'applied' }] },
    })

    await pushChanges()

    const sent = api.post.mock.calls[0][1].changes.map((c) => c.id)
    expect(sent).toEqual(['cow-stale'])
    expect(api.post).toHaveBeenCalledTimes(1)
    const remaining = await db.syncQueue.orderBy('autoId').toArray()
    expect(remaining.map((e) => e.id)).toEqual(['cow-busy', 'cow-after'])
    expect(remaining[0].pushingSince).toBeTruthy()
  })

  it('removes the local row of a create that clashed with an existing record', async () => {
    // Offline milk for a cow/session/day another phone already recorded
    await db.milkRecords.put({ id: 'local-a', animal_id: 'cow-1', litres: 12 })
    await enqueue('milkRecords', 'create', 'local-a', { id: 'local-a', litres: 12 })
    api.post.mockResolvedValue({
      data: {
        results: [
          {
            id: 'local-a',
            entityType: 'milkRecords',
            status: 'conflict',
            code: 'DUPLICATE',
            serverData: { id: 'server-b', animal_id: 'cow-1', litres: 9 },
          },
        ],
      },
    })

    await pushChanges()

    expect(await db.milkRecords.get('local-a')).toBeUndefined()
    expect((await db.milkRecords.get('server-b')).litres).toBe(9)
    expect(conflicts.value[0]).toMatchObject({ code: 'DUPLICATE' })
  })

  it('merges the server row over the local one (keeps offline display fields)', async () => {
    await db.treatments.put({ id: 't-1', medication_name: 'Penicillin', tag_number: 'T1' })
    await enqueue('treatments', 'create', 't-1', { id: 't-1' })
    api.post.mockResolvedValue({
      data: {
        results: [
          {
            id: 't-1',
            entityType: 'treatments',
            status: 'applied',
            serverData: { id: 't-1', withdrawal_end_milk: 'W', updated_at: 'S1' },
          },
        ],
      },
    })

    await pushChanges()

    expect(await db.treatments.get('t-1')).toMatchObject({
      medication_name: 'Penicillin',
      tag_number: 'T1',
      withdrawal_end_milk: 'W',
    })
  })

  it('rebases an edit made during the push onto the version just saved', async () => {
    await enqueue('animals', 'update', 'cow-1', { name: 'B' }, { baseUpdatedAt: 'T1' })
    // The farmer edits again while the first update is on its way
    api.post.mockImplementation(async () => {
      await enqueue('animals', 'update', 'cow-1', { name: 'C' }, { baseUpdatedAt: 'T1' })
      return {
        data: {
          results: [
            {
              id: 'cow-1',
              entityType: 'animals',
              status: 'applied',
              serverData: { id: 'cow-1', name: 'B', updated_at: 'T2' },
            },
          ],
        },
      }
    })

    await pushChanges()

    const [next] = await db.syncQueue.toArray()
    expect(next).toMatchObject({ data: { name: 'C' }, baseUpdatedAt: 'T2' })
  })

  it.each([401, 429, 503])(
    'keeps entries untouched when the push fails with %s',
    async (status) => {
      await enqueue('animals', 'create', 'cow-1', { id: 'cow-1' })
      const err = Object.assign(new Error('nope'), { response: { status, data: {} } })
      api.post.mockRejectedValue(err)
      vi.spyOn(console, 'warn').mockImplementation(() => {})

      await pushChanges()

      const [entry] = await db.syncQueue.toArray()
      expect(entry.attempts).toBe(0)
      expect(entry.pushingSince).toBeUndefined()
    }
  )

  it('does not call API when queue is empty', async () => {
    await pushChanges()
    expect(api.post).not.toHaveBeenCalled()
  })

  it('dequeues entries with "applied" status', async () => {
    await enqueue('animals', 'create', 'cow-1', { id: 'cow-1' })

    api.post.mockResolvedValue({
      data: { results: [{ id: 'cow-1', entityType: 'animals', status: 'applied' }] },
    })

    await pushChanges()

    expect(await getPendingCount()).toBe(0)
    expect(pendingCount.value).toBe(0)
  })

  it('dequeues entries with "conflict" status and writes serverData to IndexedDB', async () => {
    await enqueue('animals', 'update', 'cow-1', { id: 'cow-1', name: 'Local' })
    const serverCow = { id: 'cow-1', name: 'Server Version', updated_at: '2026-01-02T00:00:00Z' }

    api.post.mockResolvedValue({
      data: {
        results: [
          {
            id: 'cow-1',
            entityType: 'animals',
            status: 'conflict',
            serverData: serverCow,
          },
        ],
      },
    })

    await pushChanges()

    // Queue should be empty
    expect(await getPendingCount()).toBe(0)
    // IndexedDB should have the server version
    const animal = await db.animals.get('cow-1')
    expect(animal.name).toBe('Server Version')
    // …and the farmer can see their change was not kept
    expect(conflicts.value).toHaveLength(1)
    expect(conflicts.value[0]).toMatchObject({
      entityType: 'animals',
      entityId: 'cow-1',
      data: { id: 'cow-1', name: 'Local' },
    })
    await dismissConflict(conflicts.value[0].autoId)
    expect(conflicts.value).toHaveLength(0)
  })

  it('does not record a conflict when the server already holds the same values', async () => {
    // e.g. a create whose first request timed out but did reach the server
    await enqueue('animals', 'create', 'cow-1', { id: 'cow-1', name: 'Same' })
    api.post.mockResolvedValue({
      data: {
        results: [
          {
            id: 'cow-1',
            entityType: 'animals',
            status: 'conflict',
            serverData: { id: 'cow-1', name: 'Same', updated_at: 'T9' },
          },
        ],
      },
    })

    await pushChanges()

    expect(await getPendingCount()).toBe(0)
    expect(await db.syncConflicts.count()).toBe(0)
  })

  it('stores serverData of applied changes (server-computed fields reach the phone)', async () => {
    await enqueue('treatments', 'create', 't-1', { id: 't-1', animal_id: 'cow-1' })
    api.post.mockResolvedValue({
      data: {
        results: [
          {
            id: 't-1',
            entityType: 'treatments',
            status: 'applied',
            serverData: { id: 't-1', animal_id: 'cow-1', withdrawal_end_milk: 'W' },
          },
        ],
      },
    })

    await pushChanges()

    expect((await db.treatments.get('t-1')).withdrawal_end_milk).toBe('W')
  })

  it('moves a non-retryable error straight to failed items', async () => {
    await enqueue('animals', 'create', 'cow-1', { id: 'cow-1' })
    api.post.mockResolvedValue({
      data: {
        results: [
          {
            id: 'cow-1',
            entityType: 'animals',
            status: 'error',
            error: 'Admin access required',
            retryable: false,
          },
        ],
      },
    })

    await pushChanges()

    const [entry] = await db.syncQueue.toArray()
    expect(entry.attempts).toBe(MAX_ATTEMPTS)
    expect(failedItems.value).toHaveLength(1)
    expect(failedItems.value[0].lastError).toBe('Admin access required')
  })

  it('increments attempts on per-item error', async () => {
    await enqueue('animals', 'create', 'cow-1', { id: 'cow-1' })

    api.post.mockResolvedValue({
      data: {
        results: [
          {
            id: 'cow-1',
            entityType: 'animals',
            status: 'error',
            error: 'Validation failed',
          },
        ],
      },
    })

    await pushChanges()

    const entries = await db.syncQueue.toArray()
    expect(entries).toHaveLength(1)
    expect(entries[0].attempts).toBe(1)
    expect(entries[0].lastError).toBe('Validation failed')
  })

  it('skips items with attempts >= 5', async () => {
    // Manually add a failed item
    await db.syncQueue.add({
      id: 'cow-fail',
      entityType: 'animals',
      action: 'create',
      data: { id: 'cow-fail' },
      createdAt: '2026-01-01T00:00:00Z',
      attempts: 5,
      lastError: 'Gave up',
    })
    // Add a fresh item
    await enqueue('animals', 'create', 'cow-fresh', { id: 'cow-fresh' })

    api.post.mockResolvedValue({
      data: { results: [{ id: 'cow-fresh', entityType: 'animals', status: 'applied' }] },
    })

    await pushChanges()

    // Only cow-fresh should have been sent
    const sentChanges = api.post.mock.calls[0][1].changes
    expect(sentChanges).toHaveLength(1)
    expect(sentChanges[0].id).toBe('cow-fresh')

    // cow-fail should still be in queue
    const remaining = await db.syncQueue.toArray()
    expect(remaining).toHaveLength(1)
    expect(remaining[0].id).toBe('cow-fail')
  })

  it('increments attempts on network error and sets isOnline = false', async () => {
    await enqueue('animals', 'create', 'cow-1', { id: 'cow-1' })

    _onLine = false
    api.post.mockRejectedValue(new Error('Network Error'))

    await pushChanges()

    expect(isOnline.value).toBe(false)
  })

  it('increments attempts when the server rejects the push as malformed (400)', async () => {
    await enqueue('animals', 'create', 'cow-1', { id: 'cow-1' })

    const err = new Error('Bad push')
    ;(err as any).response = { status: 400, data: {} }
    api.post.mockRejectedValue(err)

    await pushChanges()

    const entries = await db.syncQueue.toArray()
    expect(entries[0].attempts).toBe(1)
    expect(entries[0].lastError).toBe('Bad push')
  })
})

describe('syncManager — shared phone (entries belong to the worker who made them)', () => {
  const loginAs = (id, full_name) =>
    db.auth.put({ key: 'session', token: 't', user: { id, full_name } })

  it('sends only the logged-in worker’s entries and lists the rest as waiting', async () => {
    await loginAs('user-a', 'Anna')
    await enqueue('milkRecords', 'create', 'm-a', { id: 'm-a', litres: 12 })
    await loginAs('user-b', 'Ben')
    await enqueue('milkRecords', 'create', 'm-b', { id: 'm-b', litres: 9 })
    api.post.mockResolvedValue({
      data: { results: [{ id: 'm-b', entityType: 'milkRecords', status: 'applied' }] },
    })

    await pushChanges()

    expect(api.post.mock.calls[0][1].changes.map((c) => c.id)).toEqual(['m-b'])
    const [left] = await db.syncQueue.toArray()
    expect(left).toMatchObject({ id: 'm-a', userId: 'user-a', userName: 'Anna' })
    expect(waitingItems.value.map((e) => e.id)).toEqual(['m-a'])
  })

  it('does not fold an edit into another worker’s waiting change', async () => {
    await loginAs('user-a', 'Anna')
    await enqueue('milkRecords', 'create', 'm-1', { id: 'm-1', litres: 12 })
    await loginAs('user-b', 'Ben')
    await enqueue('milkRecords', 'update', 'm-1', { litres: 15 })

    const entries = await db.syncQueue.orderBy('autoId').toArray()
    expect(entries.map((e) => [e.action, e.userId, e.data.litres])).toEqual([
      ['create', 'user-a', 12],
      ['update', 'user-b', 15],
    ])
  })

  it('sends entries queued before users were recorded under the current login', async () => {
    await db.syncQueue.add({
      id: 'old-1',
      entityType: 'animals',
      action: 'create',
      data: { id: 'old-1' },
      createdAt: '2026-01-01T00:00:00Z',
      attempts: 0,
      lastError: null,
    })
    await loginAs('user-b', 'Ben')
    api.post.mockResolvedValue({
      data: { results: [{ id: 'old-1', entityType: 'animals', status: 'applied' }] },
    })

    await pushChanges()

    expect(await getPendingCount()).toBe(0)
  })
})

describe('syncManager — pullChanges', () => {
  it('writes a large pull in chunks, one short transaction each', async () => {
    const rows = Array.from({ length: 5000 }, (_, i) => ({
      id: `milk-${i}`,
      animal_id: 'cow-1',
      session: 'morning',
      recording_date: '2026-01-01',
    }))
    api.get.mockResolvedValue({ data: { milkRecords: rows, syncedAt: '2026-01-01T12:00:00Z' } })
    // Spy on the shared Table prototype: db.table(name) may hand out a different instance
    const spy = vi.spyOn(Object.getPrototypeOf(db.milkRecords), 'bulkPut')

    await pullChanges(true)

    const contexts = spy.mock.contexts as Array<{ name?: string }>
    const milkCalls = spy.mock.calls.filter((_, i) => contexts[i]?.name === 'milkRecords')
    expect(milkCalls.length).toBeGreaterThan(1)
    for (const [batch] of milkCalls) {
      expect((batch as unknown[]).length).toBeLessThanOrEqual(PULL_CHUNK_SIZE)
    }
    expect(await db.milkRecords.count()).toBe(5000)
    spy.mockRestore()
  })

  it('calls GET /sync/pull?full=1 when no lastPullTimestamp', async () => {
    api.get.mockResolvedValue({ data: { syncedAt: '2026-01-01T12:00:00Z' } })

    await pullChanges()

    expect(api.get).toHaveBeenCalledWith(
      '/sync/pull',
      expect.objectContaining({
        params: { windowed: 1, full: 1, deviceId: expect.any(String) },
        timeout: 0,
      })
    )
  })

  it('calls GET /sync/pull?since=<timestamp> when lastPullTimestamp exists', async () => {
    await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-01-01T00:00:00Z' })

    api.get.mockResolvedValue({ data: { syncedAt: '2026-01-01T12:00:00Z' } })

    await pullChanges()

    expect(api.get).toHaveBeenCalledWith(
      '/sync/pull',
      expect.objectContaining({
        params: { windowed: 1, since: '2026-01-01T00:00:00Z', deviceId: expect.any(String) },
        timeout: 0,
      })
    )
  })

  it('uses full=1 when fullPull=true even if timestamp exists', async () => {
    await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-01-01T00:00:00Z' })

    api.get.mockResolvedValue({ data: { syncedAt: '2026-01-01T12:00:00Z' } })

    await pullChanges(true)

    expect(api.get).toHaveBeenCalledWith(
      '/sync/pull',
      expect.objectContaining({
        params: { windowed: 1, full: 1, deviceId: expect.any(String) },
        timeout: 0,
      })
    )
  })

  // Phase 35: the server logs the pull against this device, not "unknown"
  it('sends this device id with the pull', async () => {
    const deviceId = await ensureDeviceId()
    api.get.mockResolvedValue({ data: { syncedAt: '2026-01-01T12:00:00Z' } })

    await pullChanges()

    expect(api.get.mock.calls[0][1].params.deviceId).toBe(deviceId)
  })

  // Phase 35 safety rule 2: an unreadable device id never stops a pull
  it('pulls and saves without deviceId when it cannot be read', async () => {
    const table = Object.getPrototypeOf(db.syncMeta)
    const realGet = table.get
    const spy = vi.spyOn(table, 'get').mockImplementation(function (this: unknown, key: unknown) {
      if (key === 'deviceId') return Promise.reject(new Error('IndexedDB broke'))
      return realGet.call(this, key)
    })
    api.get.mockResolvedValue({
      data: { animals: [{ id: 'cow-1', name: 'Bessie' }], syncedAt: '2026-01-01T12:00:00Z' },
    })

    try {
      await pullChanges()
    } finally {
      spy.mockRestore()
    }

    expect(api.get).toHaveBeenCalledTimes(1)
    expect(api.get.mock.calls[0][1].params).not.toHaveProperty('deviceId')
    expect(await db.animals.get('cow-1')).toMatchObject({ name: 'Bessie' })
  })

  it('bulk-upserts records into IndexedDB tables', async () => {
    api.get.mockResolvedValue({
      data: {
        animals: [{ id: 'cow-1', name: 'Bessie' }],
        medications: [{ id: 'med-1', name: 'Amoxicillin' }],
        treatments: [],
        healthIssues: [],
        milkRecords: [],
        breedingEvents: [],
        breedTypes: [{ id: 'bt-1', code: 'jersey', name: 'Jersey' }],
        issueTypes: [],
        syncedAt: '2026-01-01T12:00:00Z',
      },
    })

    await pullChanges()

    expect(await db.animals.get('cow-1')).toMatchObject({ name: 'Bessie' })
    expect(await db.medications.get('med-1')).toMatchObject({ name: 'Amoxicillin' })
    expect(await db.breedTypes.get('bt-1')).toMatchObject({ code: 'jersey' })
  })

  it('processes deleted records — removes from local tables', async () => {
    // Pre-populate an animal
    await db.animals.put({ id: 'cow-del', name: 'About to be deleted' })

    api.get.mockResolvedValue({
      data: {
        animals: [],
        medications: [],
        treatments: [],
        healthIssues: [],
        milkRecords: [],
        breedingEvents: [],
        breedTypes: [],
        issueTypes: [],
        deleted: [{ entityType: 'animals', id: 'cow-del' }],
        syncedAt: '2026-01-01T12:00:00Z',
      },
    })

    await pullChanges()

    expect(await db.animals.get('cow-del')).toBeUndefined()
  })

  it('full pull removes local rows the server no longer has, except unsent ones', async () => {
    await db.animals.bulkPut([
      { id: 'cow-keep', name: 'Keep' },
      { id: 'cow-gone', name: 'Deleted elsewhere' },
      { id: 'cow-new', name: 'Created offline' },
    ])
    await enqueue('animals', 'create', 'cow-new', { id: 'cow-new', name: 'Created offline' })
    api.get.mockResolvedValue({
      data: { animals: [{ id: 'cow-keep', name: 'Keep' }], syncedAt: '2026-01-01T12:00:00Z' },
    })

    await pullChanges(true)

    expect(await db.animals.get('cow-keep')).toBeTruthy()
    expect(await db.animals.get('cow-gone')).toBeUndefined()
    expect(await db.animals.get('cow-new')).toBeTruthy()
  })

  it('full pull with a milk window prunes older local rows, except unsent ones', async () => {
    const old = { animal_id: 'cow-1', session: 'morning', recording_date: '2025-06-01' }
    await db.milkRecords.bulkPut([
      { id: 'milk-old', ...old },
      { id: 'milk-old-unsent', ...old },
      { id: 'milk-old-new', ...old, updated_at: '2026-01-01T12:00:30Z' },
      { id: 'milk-recent', ...old, recording_date: '2025-12-20' },
    ])
    await enqueue('milkRecords', 'update', 'milk-old-unsent', { litres: 9 })
    api.get.mockResolvedValue({
      data: {
        milkRecords: [{ id: 'milk-recent', ...old, recording_date: '2025-12-20' }],
        windows: { milkRecords: { column: 'recording_date', from: '2025-10-03' } },
        syncedAt: '2026-01-01T12:00:00Z',
      },
    })

    await pullChanges(true)

    expect(await db.milkRecords.get('milk-old')).toBeUndefined()
    expect(await db.milkRecords.get('milk-old-new')).toBeUndefined()
    expect(await db.milkRecords.get('milk-old-unsent')).toBeTruthy()
    expect(await db.milkRecords.get('milk-recent')).toBeTruthy()
  })

  it('full pull without a windows field (older server) keeps rows the server sent', async () => {
    const row = {
      id: 'milk-old',
      animal_id: 'cow-1',
      session: 'morning',
      recording_date: '2020-01-01',
    }
    await db.milkRecords.put(row)
    api.get.mockResolvedValue({ data: { milkRecords: [row], syncedAt: '2026-01-01T12:00:00Z' } })

    await pullChanges(true)

    expect(await db.milkRecords.get('milk-old')).toBeTruthy()
  })

  it('incremental pull with a window prunes old milk rows too (except unsent)', async () => {
    await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-01-01T00:00:00Z' })
    await db.milkRecords.bulkPut([
      { id: 'milk-old', recording_date: '2020-01-01' },
      { id: 'milk-old-unsent', recording_date: '2020-01-01' },
      { id: 'milk-recent', recording_date: '2025-12-20' },
    ])
    await enqueue('milkRecords', 'update', 'milk-old-unsent', { litres: 9 })
    api.get.mockResolvedValue({
      data: {
        milkRecords: [],
        windows: { milkRecords: { column: 'recording_date', from: '2025-10-03' } },
        syncedAt: '2026-01-01T12:00:00Z',
      },
    })

    await pullChanges()

    expect(await db.milkRecords.get('milk-old')).toBeUndefined()
    expect(await db.milkRecords.get('milk-old-unsent')).toBeTruthy()
    expect(await db.milkRecords.get('milk-recent')).toBeTruthy()
  })

  it('remembers the reported window for screens', async () => {
    api.get.mockResolvedValue({
      data: {
        milkRecords: [],
        windows: { milkRecords: { column: 'recording_date', from: '2025-10-03' } },
        syncedAt: '2026-01-01T12:00:00Z',
      },
    })

    await pullChanges(true)

    expect(await offlineWindowFrom('milkRecords')).toBe('2025-10-03')
    expect(await offlineWindowFrom('animals')).toBeNull()
  })

  it('cacheServerRows never replaces a row with unsent changes', async () => {
    await db.milkRecords.put({ id: 'milk-edited', litres: 15 })
    await enqueue('milkRecords', 'update', 'milk-edited', { litres: 15 })

    await cacheServerRows('milkRecords', [
      { id: 'milk-edited', litres: 10 },
      { id: 'milk-new', litres: 7 },
    ])

    expect(await db.milkRecords.get('milk-edited')).toMatchObject({ litres: 15 })
    expect(await db.milkRecords.get('milk-new')).toMatchObject({ litres: 7 })
  })

  it('saves the window before pruning, so a pull failing midway still records it', async () => {
    await db.milkRecords.put({ id: 'milk-old', recording_date: '2020-01-01' })
    api.get.mockResolvedValue({
      data: {
        milkRecords: [{ id: 'milk-new', recording_date: '2025-12-01' }],
        windows: { milkRecords: { column: 'recording_date', from: '2025-10-03' } },
        syncedAt: '2026-01-01T12:00:00Z',
      },
    })
    const proto = Object.getPrototypeOf(db.milkRecords)
    const spy = vi.spyOn(proto, 'bulkPut').mockRejectedValueOnce(new Error('quota'))

    await expect(pullChanges(true)).rejects.toThrow('quota')
    spy.mockRestore()

    expect(await db.milkRecords.get('milk-old')).toBeUndefined()
    expect(await offlineWindowFrom('milkRecords')).toBe('2025-10-03')
  })

  it('a pull without milk records keeps the stored milk window', async () => {
    await db.syncMeta.put({
      key: 'pullWindows',
      value: { milkRecords: { column: 'recording_date', from: '2025-10-03' } },
    })
    // e.g. a worker without milk permission syncing on the same phone
    api.get.mockResolvedValue({
      data: { animals: [], windows: {}, syncedAt: '2026-01-01T12:00:00Z' },
    })

    await pullChanges(true)

    expect(await offlineWindowFrom('milkRecords')).toBe('2025-10-03')
  })

  it('a milk pull without a window (older server) clears the milk window', async () => {
    await db.syncMeta.put({
      key: 'pullWindows',
      value: { milkRecords: { column: 'recording_date', from: '2025-10-03' } },
    })
    api.get.mockResolvedValue({ data: { milkRecords: [], syncedAt: '2026-01-01T12:00:00Z' } })

    await pullChanges(true)

    expect(await offlineWindowFrom('milkRecords')).toBeNull()
  })

  it('ignores a window on a column the phone has no index for', async () => {
    await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-01-01T00:00:00Z' })
    await db.milkRecords.put({
      id: 'milk-old',
      recording_date: '2020-01-01',
      session_time: '05:00',
    })
    api.get.mockResolvedValue({
      data: {
        milkRecords: [],
        windows: { milkRecords: { column: 'session_time', from: '06:00' } },
        syncedAt: '2026-01-01T12:00:00Z',
      },
    })

    await pullChanges()

    expect(await db.milkRecords.get('milk-old')).toBeTruthy()
    expect((await db.syncMeta.get('lastPullTimestamp'))?.value).toBe('2026-01-01T12:00:00Z')
  })

  it('a failed tombstone delete fails the pull so it is retried', async () => {
    await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-01-01T00:00:00Z' })
    api.get.mockResolvedValue({
      data: {
        deleted: [
          { entityType: 'animals', id: 'cow-1' },
          { entityType: 'notATable', id: 'x-1' },
        ],
        syncedAt: '2026-01-01T12:00:00Z',
      },
    })
    const proto = Object.getPrototypeOf(db.animals)
    const spy = vi.spyOn(proto, 'bulkDelete').mockRejectedValueOnce(new Error('IDB write failed'))

    await expect(pullChanges()).rejects.toThrow('IDB write failed')
    spy.mockRestore()

    expect((await db.syncMeta.get('lastPullTimestamp'))?.value).toBe('2026-01-01T00:00:00Z')
  })

  it('skips tombstones for entity types with no local table', async () => {
    await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-01-01T00:00:00Z' })
    api.get.mockResolvedValue({
      data: { deleted: [{ entityType: 'notATable', id: 'x-1' }], syncedAt: '2026-01-01T12:00:00Z' },
    })

    await pullChanges()

    expect((await db.syncMeta.get('lastPullTimestamp'))?.value).toBe('2026-01-01T12:00:00Z')
  })

  it('incremental pull without a window never prunes', async () => {
    await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-01-01T00:00:00Z' })
    await db.milkRecords.put({ id: 'milk-old', recording_date: '2020-01-01' })
    api.get.mockResolvedValue({
      data: { milkRecords: [], windows: {}, syncedAt: '2026-01-01T12:00:00Z' },
    })

    await pullChanges()

    expect(await db.milkRecords.get('milk-old')).toBeTruthy()
  })

  it('full pull keeps a stale row saved online while the table was being scanned', async () => {
    await db.animals.put({ id: 'cow-gone', name: 'Old', updated_at: '2026-01-01T10:00:00Z' })
    // Saved online after the scan picked the row as stale, before the delete ran
    const proto = Object.getPrototypeOf(db.animals)
    const realBulkGet = proto.bulkGet
    const spy = vi.spyOn(proto, 'bulkGet').mockImplementation(async function (this: any, ...args) {
      if (this.name === 'animals') {
        await this.put({ id: 'cow-gone', name: 'Saved', updated_at: '2026-01-01T12:00:30Z' })
      }
      return realBulkGet.apply(this, args)
    })
    api.get.mockResolvedValue({ data: { animals: [], syncedAt: '2026-01-01T12:00:00Z' } })

    await pullChanges(true)
    spy.mockRestore()

    expect(await db.animals.get('cow-gone')).toMatchObject({ name: 'Saved' })
  })

  it('a change queued after the pull started is not overwritten by a later chunk', async () => {
    const rows = Array.from({ length: PULL_CHUNK_SIZE + 10 }, (_, i) => ({
      id: `milk-${i}`,
      recording_date: '2026-01-01',
      litres: 1,
    }))
    const lateId = `milk-${PULL_CHUNK_SIZE + 5}` // lands in the second chunk
    await db.milkRecords.put({ id: lateId, recording_date: '2026-01-01', litres: 42 })
    api.get.mockResolvedValue({ data: { milkRecords: rows, syncedAt: '2026-01-01T12:00:00Z' } })
    // Worker edits the record while the first chunk is being written: the edit's
    // queue transaction starts outside the chunk's and runs before the second chunk
    const proto = Object.getPrototypeOf(db.milkRecords)
    const realBulkPut = proto.bulkPut
    let edit: Promise<unknown> | null = null
    const spy = vi.spyOn(proto, 'bulkPut').mockImplementation(function (this: any, ...args) {
      if (!edit && this.name === 'milkRecords') {
        edit = Dexie.ignoreTransaction(() =>
          enqueue('milkRecords', 'update', lateId, { litres: 42 })
        )
      }
      return realBulkPut.apply(this, args)
    })

    await pullChanges(true)
    await edit
    spy.mockRestore()

    expect(await db.syncQueue.where('id').equals(lateId).count()).toBe(1)
    expect(await db.milkRecords.get(lateId)).toMatchObject({ litres: 42 })
  })

  it('full pull keeps rows saved after the server snapshot', async () => {
    await db.animals.put({
      id: 'cow-new',
      name: 'Saved online just now',
      updated_at: '2026-01-01T12:00:30Z',
    })
    api.get.mockResolvedValue({ data: { animals: [], syncedAt: '2026-01-01T12:00:00Z' } })

    await pullChanges(true)

    expect(await db.animals.get('cow-new')).toBeTruthy()
  })

  it('reconciles when the server answers an old incremental pull with fullPull', async () => {
    await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2020-01-01T00:00:00Z' })
    await db.animals.put({ id: 'cow-gone', name: 'Deleted long ago' })
    api.get.mockResolvedValue({
      data: { animals: [], fullPull: true, syncedAt: '2026-01-01T12:00:00Z' },
    })

    await pullChanges()

    expect(await db.animals.get('cow-gone')).toBeUndefined()
  })

  it('does not overwrite a record that has unsent local changes', async () => {
    await db.animals.put({ id: 'cow-1', name: 'Local edit' })
    await enqueue('animals', 'update', 'cow-1', { name: 'Local edit' }, { baseUpdatedAt: 'T1' })
    api.get.mockResolvedValue({
      data: {
        animals: [{ id: 'cow-1', name: 'Old server copy' }],
        syncedAt: '2026-01-01T12:00:00Z',
      },
    })

    await pullChanges()

    expect((await db.animals.get('cow-1')).name).toBe('Local edit')
  })

  it('leaves tables alone when the entity is omitted (no permission)', async () => {
    await db.milkRecords.put({ id: 'm-1', litres: 10 })
    api.get.mockResolvedValue({ data: { animals: [], syncedAt: '2026-01-01T12:00:00Z' } })

    await pullChanges(true)

    expect(await db.milkRecords.get('m-1')).toBeTruthy()
  })

  it('updates lastPullTimestamp and lastSyncTime', async () => {
    api.get.mockResolvedValue({
      data: {
        animals: [],
        medications: [],
        treatments: [],
        healthIssues: [],
        milkRecords: [],
        breedingEvents: [],
        breedTypes: [],
        issueTypes: [],
        syncedAt: '2026-02-01T08:00:00Z',
      },
    })

    await pullChanges()

    const meta = await db.syncMeta.get('lastPullTimestamp')
    expect(meta.value).toBe('2026-02-01T08:00:00Z')
    expect(lastSyncTime.value).toBe('2026-02-01T08:00:00Z')
  })

  it('sets isOnline = false on network error and throws', async () => {
    _onLine = false
    api.get.mockRejectedValue(new Error('Offline'))

    await expect(pullChanges()).rejects.toThrow()
    expect(isOnline.value).toBe(false)
  })
})

describe('syncManager — sync()', () => {
  it('sets isSyncing during execution', async () => {
    let syncingDuringPush = false
    api.post.mockImplementation(async () => {
      syncingDuringPush = isSyncing.value
      return { data: { results: [] } }
    })
    api.get.mockResolvedValue({
      data: {
        animals: [],
        medications: [],
        treatments: [],
        healthIssues: [],
        milkRecords: [],
        breedingEvents: [],
        breedTypes: [],
        issueTypes: [],
        syncedAt: '2026-01-01T00:00:00Z',
      },
    })

    // Enqueue something so pushChanges actually calls the API
    await enqueue('animals', 'create', 'cow-1', { id: 'cow-1' })
    await sync()

    expect(syncingDuringPush).toBe(true)
    expect(isSyncing.value).toBe(false)
  })

  it('guards against re-entrancy', async () => {
    let resolveFirst
    api.post.mockReturnValue(
      new Promise((resolve) => {
        resolveFirst = () => resolve({ data: { results: [] } })
      })
    )
    api.get.mockResolvedValue({
      data: {
        animals: [],
        medications: [],
        treatments: [],
        healthIssues: [],
        milkRecords: [],
        breedingEvents: [],
        breedTypes: [],
        issueTypes: [],
        syncedAt: '2026-01-01T00:00:00Z',
      },
    })

    await enqueue('animals', 'create', 'cow-1', { id: 'cow-1' })
    const first = sync()
    const second = sync() // should be no-op

    resolveFirst()
    await first
    await second

    // API should only be called once (from the first sync)
    expect(api.post).toHaveBeenCalledTimes(1)
  })

  it('sets isOnline = true on success', async () => {
    connection.value = 'offline'
    api.get.mockResolvedValue({
      data: {
        animals: [],
        medications: [],
        treatments: [],
        healthIssues: [],
        milkRecords: [],
        breedingEvents: [],
        breedTypes: [],
        issueTypes: [],
        syncedAt: '2026-01-01T00:00:00Z',
      },
    })

    await sync()

    expect(isOnline.value).toBe(true)
  })
})

describe('syncManager — initialSync()', () => {
  it('sets initialSyncProgress through pushing → pulling → null', async () => {
    const progressSteps = []
    api.post.mockImplementation(async () => {
      progressSteps.push(initialSyncProgress.value)
      return { data: { results: [] } }
    })
    api.get.mockImplementation(async () => {
      progressSteps.push(initialSyncProgress.value)
      return {
        data: {
          animals: [],
          medications: [],
          treatments: [],
          healthIssues: [],
          milkRecords: [],
          breedingEvents: [],
          breedTypes: [],
          issueTypes: [],
          syncedAt: '2026-01-01T00:00:00Z',
        },
      }
    })

    await enqueue('animals', 'create', 'cow-1', { id: 'cow-1' })
    await initialSync()

    expect(progressSteps).toContain('pushing')
    expect(progressSteps).toContain('pulling')
    expect(initialSyncProgress.value).toBeNull()
  })

  it('swallows errors when offline', async () => {
    _onLine = false
    api.get.mockRejectedValue(new Error('Offline'))

    await expect(initialSync()).resolves.not.toThrow()
    expect(initialSyncProgress.value).toBeNull()
  })

  it('uses fullPull when forceFull=true', async () => {
    await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-01-01T00:00:00Z' })

    api.get.mockResolvedValue({
      data: {
        animals: [],
        medications: [],
        treatments: [],
        healthIssues: [],
        milkRecords: [],
        breedingEvents: [],
        breedTypes: [],
        issueTypes: [],
        syncedAt: '2026-01-02T00:00:00Z',
      },
    })

    await initialSync(true)

    expect(api.get).toHaveBeenCalledWith(
      '/sync/pull',
      expect.objectContaining({
        params: { windowed: 1, full: 1, deviceId: expect.any(String) },
        timeout: 0,
      })
    )
  })
})

describe('syncManager — visibility change', () => {
  const emptyPullResponse = {
    data: {
      animals: [],
      medications: [],
      treatments: [],
      healthIssues: [],
      milkRecords: [],
      breedingEvents: [],
      breedTypes: [],
      issueTypes: [],
      syncedAt: '2026-01-01T00:00:00Z',
    },
  }

  it('syncs when page becomes visible after debounce window', async () => {
    api.get.mockResolvedValue(emptyPullResponse)
    pendingCount.value = 0

    await init()
    api.get.mockClear()

    // Mock Date.now to be 31s after init (past 30s debounce)
    const originalNow = Date.now
    Date.now = () => originalNow() + 31_000
    try {
      Object.defineProperty(document, 'visibilityState', {
        value: 'visible',
        writable: true,
        configurable: true,
      })
      document.dispatchEvent(new Event('visibilitychange'))

      await vi.waitFor(() => {
        expect(api.get).toHaveBeenCalledWith('/sync/pull', expect.any(Object))
      })
    } finally {
      Date.now = originalNow
    }
  })

  it('does not sync when page becomes hidden', async () => {
    api.get.mockResolvedValue(emptyPullResponse)

    await init()
    api.get.mockClear()

    Object.defineProperty(document, 'visibilityState', {
      value: 'hidden',
      writable: true,
      configurable: true,
    })
    document.dispatchEvent(new Event('visibilitychange'))

    await new Promise((r) => setTimeout(r, 50))
    expect(api.get).not.toHaveBeenCalled()
  })

  it('skips sync when visibility change fires within debounce window', async () => {
    api.get.mockResolvedValue(emptyPullResponse)
    pendingCount.value = 0

    await init()
    api.get.mockClear()

    // Don't advance time — lastPullMs was just set by startPolling() inside init()
    Object.defineProperty(document, 'visibilityState', {
      value: 'visible',
      writable: true,
      configurable: true,
    })
    document.dispatchEvent(new Event('visibilitychange'))

    await new Promise((r) => setTimeout(r, 50))
    expect(api.get).not.toHaveBeenCalled()
  })
})

describe('syncManager — periodic pull', () => {
  const emptyPullResponse = {
    data: {
      animals: [],
      medications: [],
      treatments: [],
      healthIssues: [],
      milkRecords: [],
      breedingEvents: [],
      breedTypes: [],
      issueTypes: [],
      syncedAt: '2026-01-01T00:00:00Z',
    },
  }

  it('exports PULL_INTERVAL_MS as 5 minutes', () => {
    expect(PULL_INTERVAL_MS).toBe(5 * 60_000)
  })

  it('triggers a pull after PULL_INTERVAL_MS elapses via polling', async () => {
    api.get.mockResolvedValue(emptyPullResponse)

    await init()
    api.get.mockClear()

    // Mock Date.now to be past the 5-minute threshold
    const originalNow = Date.now
    Date.now = () => originalNow() + PULL_INTERVAL_MS + 1000
    try {
      await sync()
      expect(api.get).toHaveBeenCalledWith('/sync/pull', expect.any(Object))
    } finally {
      Date.now = originalNow
    }
  })

  it('does not pull before PULL_INTERVAL_MS elapses via visibility change', async () => {
    api.get.mockResolvedValue(emptyPullResponse)

    await init()
    api.get.mockClear()

    // lastPullMs was just set by startPolling() — within debounce window
    Object.defineProperty(document, 'visibilityState', {
      value: 'visible',
      writable: true,
      configurable: true,
    })
    document.dispatchEvent(new Event('visibilitychange'))

    await new Promise((r) => setTimeout(r, 50))
    expect(api.get).not.toHaveBeenCalled()
  })
})

describe('syncManager — init()', () => {
  it('loads lastPullTimestamp from syncMeta into lastSyncTime', async () => {
    await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-02-15T10:00:00Z' })

    await init()

    expect(lastSyncTime.value).toBe('2026-02-15T10:00:00Z')
  })

  it('refreshes pendingCount from queue', async () => {
    await db.syncQueue.add({
      id: 'cow-1',
      entityType: 'animals',
      action: 'create',
      data: {},
      createdAt: '2026-01-01T00:00:00Z',
      attempts: 0,
    })

    pendingCount.value = 0 // reset
    await init()

    expect(pendingCount.value).toBe(1)
  })
})

describe('syncManager — enqueueMany', () => {
  it('queues every item in one go and refreshes the count once', async () => {
    await enqueueMany('treatments', 'create', [
      { id: 't-1', data: { id: 't-1' } },
      { id: 't-2', data: { id: 't-2' } },
    ])
    expect(await db.syncQueue.count()).toBe(2)
    expect(pendingCount.value).toBe(2)
  })

  it('folds deletes into queued creates like enqueue()', async () => {
    await enqueueMany('treatments', 'create', [
      { id: 't-1', data: { id: 't-1' } },
      { id: 't-2', data: { id: 't-2' } },
    ])
    await enqueueMany('treatments', 'delete', [
      { id: 't-1', data: { id: 't-1' } },
      { id: 't-3', data: { id: 't-3' } },
    ])
    const entries = await db.syncQueue.toArray()
    expect(entries.map((e) => `${e.action}:${e.id}`).sort()).toEqual(['create:t-2', 'delete:t-3'])
  })

  it('is all or nothing: one bad item queues none', async () => {
    await expect(
      enqueueMany('treatments', 'create', [
        { id: 't-1', data: { id: 't-1' } },
        { id: 't-2', data: { id: 't-2', bad: BigInt(1) as any } },
      ])
    ).rejects.toThrow()
    expect(await db.syncQueue.count()).toBe(0)
  })
})

describe('syncManager — create refused as DELETED', () => {
  it('is dropped quietly when this phone queued its own delete for it', async () => {
    await enqueue('treatments', 'create', 't-1', { id: 't-1' })
    // The create is being sent when the undo queues a separate delete
    await db.syncQueue.where({ id: 't-1' }).modify({ pushingSince: new Date().toISOString() })
    await enqueue('treatments', 'delete', 't-1', { id: 't-1' })
    await db.syncQueue.where({ id: 't-1' }).modify((e) => {
      delete e.pushingSince
    })
    await db.treatments.put({ id: 't-1' })
    api.post.mockImplementation(async (_url, body: any) => ({
      data: {
        results: body.changes.map((c: any) =>
          c.action === 'create'
            ? {
                id: c.id,
                entityType: c.entityType,
                status: 'error',
                code: 'DELETED',
                retryable: false,
                error: 'This record was deleted',
              }
            : { id: c.id, entityType: c.entityType, status: 'applied' }
        ),
      },
    }))

    // One change per record per push: the create, then the delete
    await pushChanges()
    await pushChanges()

    expect(await db.syncQueue.count()).toBe(0)
    expect(failedItems.value).toHaveLength(0)
    expect(await db.treatments.get('t-1')).toBeUndefined()
  })

  it('still fails visibly when no own delete is queued', async () => {
    await enqueue('treatments', 'create', 't-2', { id: 't-2' })
    api.post.mockResolvedValue({
      data: {
        results: [
          {
            id: 't-2',
            entityType: 'treatments',
            status: 'error',
            code: 'DELETED',
            retryable: false,
            error: 'This record was deleted',
          },
        ],
      },
    })

    await pushChanges()

    const [entry] = await db.syncQueue.toArray()
    expect(entry.attempts).toBe(MAX_ATTEMPTS)
  })
})

// Phase 23: screens holding the herd (milk recording) reload it only when a pull
// actually changed animals — not on every 30-second pull
describe('syncManager — animalsVersion', () => {
  const OLD = '2026-01-01T00:00:00.000Z'
  const SYNCED = '2026-06-01T12:00:00.000Z'

  beforeEach(async () => {
    await db.syncMeta.put({ key: 'lastPullTimestamp', value: OLD })
  })

  it('goes up after a pull that brought animal rows', async () => {
    const before = animalsVersion.value
    api.get.mockResolvedValue({ data: { animals: [{ id: 'a1' }], syncedAt: SYNCED } })
    await pullChanges()
    expect(animalsVersion.value).toBe(before + 1)
  })

  it('stays put after a pull without animal changes', async () => {
    const before = animalsVersion.value
    api.get.mockResolvedValue({
      data: {
        animals: [],
        milkRecords: [{ id: 'm1', recording_date: '2026-06-01' }],
        syncedAt: SYNCED,
      },
    })
    await pullChanges()
    expect(animalsVersion.value).toBe(before)
  })

  it('goes up after a pull that deleted an animal', async () => {
    await db.animals.put({ id: 'a1' })
    const before = animalsVersion.value
    api.get.mockResolvedValue({
      data: { animals: [], deleted: [{ entityType: 'animals', id: 'a1' }], syncedAt: SYNCED },
    })
    await pullChanges()
    expect(animalsVersion.value).toBe(before + 1)
  })

  it('goes up once after a full pull that removed an animal the server no longer has', async () => {
    await db.animals.put({ id: 'gone', updated_at: OLD })
    const before = animalsVersion.value
    api.get.mockResolvedValue({ data: { animals: [], syncedAt: SYNCED } })
    await pullChanges(true)
    expect(animalsVersion.value).toBe(before + 1)
    expect(await db.animals.get('gone')).toBeUndefined()
  })
})

// Phase 26.2: the milk screen re-reads the phone after a sync that touched milk records
describe('syncManager — milkVersion', () => {
  const OLD = '2026-01-01T00:00:00.000Z'
  const SYNCED = '2026-06-01T12:00:00.000Z'

  beforeEach(async () => {
    await db.syncMeta.put({ key: 'lastPullTimestamp', value: OLD })
  })

  it('goes up once after a push that applied a milk change', async () => {
    await enqueue('milkRecords', 'create', 'm-1', { id: 'm-1', animal_id: 'c1', litres: 10 })
    api.post.mockResolvedValue({
      data: {
        results: [
          {
            id: 'm-1',
            entityType: 'milkRecords',
            status: 'applied',
            serverData: { id: 'm-1', litres: 10, updated_at: SYNCED },
          },
        ],
      },
    })
    api.get.mockResolvedValue({ data: { syncedAt: SYNCED } })
    const before = milkVersion.value

    await sync()

    expect(milkVersion.value).toBe(before + 1)
  })

  it('goes up after a pull that brought milk rows', async () => {
    const before = milkVersion.value
    api.get.mockResolvedValue({
      data: { milkRecords: [{ id: 'm1', recording_date: '2026-06-01' }], syncedAt: SYNCED },
    })
    await pullChanges()
    expect(milkVersion.value).toBe(before + 1)
  })

  it('goes up after a pull that deleted a milk record', async () => {
    const before = milkVersion.value
    api.get.mockResolvedValue({
      data: { deleted: [{ entityType: 'milkRecords', id: 'm1' }], syncedAt: SYNCED },
    })
    await pullChanges()
    expect(milkVersion.value).toBe(before + 1)
  })

  it('goes up after a push that applied a treatment (its withdrawal flags cows)', async () => {
    await enqueue('treatments', 'create', 't-1', { id: 't-1', animal_id: 'c1' })
    api.post.mockResolvedValue({
      data: { results: [{ id: 't-1', entityType: 'treatments', status: 'applied' }] },
    })
    api.get.mockResolvedValue({ data: { syncedAt: SYNCED } })
    const before = milkVersion.value

    await sync()

    expect(milkVersion.value).toBe(before + 1)
  })

  it('stays put after an idle sync and after a push of something else', async () => {
    const before = milkVersion.value
    api.get.mockResolvedValue({ data: { milkRecords: [], animals: [], syncedAt: SYNCED } })
    await sync()
    await enqueue('animals', 'update', 'a1', { name: 'x' })
    api.post.mockResolvedValue({
      data: { results: [{ id: 'a1', entityType: 'animals', status: 'applied' }] },
    })
    await sync()
    expect(milkVersion.value).toBe(before)
  })
})

// Phase 23: a failed entry must say which cow it was for, even after the cow is gone
describe('syncManager — queue entry labels and rejection codes', () => {
  it('labels a milk create with the cow tag and keeps the server code of a rejection', async () => {
    await db.animals.put({ id: 'cow-a', tag_number: '1627' })
    await enqueue('milkRecords', 'create', 'm-1', { id: 'm-1', animal_id: 'cow-a', litres: 7 })
    expect((await db.syncQueue.toArray())[0].label).toBe('1627')

    // The cow was deleted elsewhere: the label survives, the code is stored
    await db.animals.delete('cow-a')
    api.post.mockResolvedValue({
      data: {
        results: [
          {
            id: 'm-1',
            entityType: 'milkRecords',
            status: 'error',
            error: 'Animal not found',
            code: 'NOT_FOUND',
            retryable: false,
          },
        ],
      },
    })
    await pushChanges()

    const [entry] = await db.syncQueue.toArray()
    expect(entry).toMatchObject({ attempts: MAX_ATTEMPTS, lastCode: 'NOT_FOUND', label: '1627' })
  })

  it('finds the cow through the local row when an update has no animal_id', async () => {
    await db.animals.put({ id: 'cow-a', tag_number: '2036' })
    await db.milkRecords.put({ id: 'm-1', animal_id: 'cow-a', litres: 9 })
    await enqueue('milkRecords', 'update', 'm-1', { litres: 10 })
    expect((await db.syncQueue.toArray())[0].label).toBe('2036')
  })

  it('labels an animal change with its own tag, and is null when nothing is known', async () => {
    await enqueue('animals', 'create', 'cow-1', { id: 'cow-1', tag_number: 'NEW-1' })
    await enqueue('milkRecords', 'create', 'm-9', { id: 'm-9', animal_id: 'unknown' })
    const entries = await db.syncQueue.toArray()
    expect(entries.find((e) => e.id === 'cow-1').label).toBe('NEW-1')
    expect(entries.find((e) => e.id === 'm-9').label).toBeNull()
  })

  it('an update folded into a queued create keeps the create label', async () => {
    await db.animals.put({ id: 'cow-a', tag_number: '1627' })
    await enqueue('milkRecords', 'create', 'm-1', { id: 'm-1', animal_id: 'cow-a', litres: 7 })
    await db.animals.delete('cow-a')
    await enqueue('milkRecords', 'update', 'm-1', { litres: 8 })
    const entries = await db.syncQueue.toArray()
    expect(entries).toHaveLength(1)
    expect(entries[0].label).toBe('1627')
  })

  it('enqueueMany reads the herd once for all items', async () => {
    await db.animals.bulkPut([
      { id: 'a1', tag_number: 'T1' },
      { id: 'a2', tag_number: 'T2' },
    ])
    const spy = vi.spyOn(Object.getPrototypeOf(db.animals), 'bulkGet')
    await enqueueMany('treatments', 'create', [
      { id: 't1', data: { id: 't1', animal_id: 'a1' } },
      { id: 't2', data: { id: 't2', animal_id: 'a2' } },
      { id: 't3', data: { id: 't3', animal_id: 'a1' } },
    ])
    const animalReads = spy.mock.contexts.filter((c: any) => c?.name === 'animals')
    expect(animalReads).toHaveLength(1)
    const labels = Object.fromEntries((await db.syncQueue.toArray()).map((e) => [e.id, e.label]))
    expect(labels).toEqual({ t1: 'T1', t2: 'T2', t3: 'T1' })
    spy.mockRestore()
  })
})

// Phase 23 review: a full pull clears only the request it served
describe('syncManager — requested full pull', () => {
  it('a request made while a full pull runs survives it, so the next pull is full again', async () => {
    await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-01-01T00:00:00Z' })
    await requestFullPull()
    api.get.mockImplementationOnce(async () => {
      // Clear Failed asks again while this full pull is in flight
      await requestFullPull()
      return { data: { syncedAt: '2026-01-02T00:00:00Z' } }
    })
    await pullChanges()
    expect(api.get.mock.calls.at(-1)[1].params.full).toBe(1)

    api.get.mockResolvedValueOnce({ data: { syncedAt: '2026-01-03T00:00:00Z' } })
    await pullChanges()
    expect(api.get.mock.calls.at(-1)[1].params.full).toBe(1)

    // That one served the latest request: back to incremental
    api.get.mockResolvedValueOnce({ data: { syncedAt: '2026-01-04T00:00:00Z' } })
    await pullChanges()
    expect(api.get.mock.calls.at(-1)[1].params.full).toBeUndefined()
  })
})

// Phase 29 B: a table an app update added is asked for whole once, without a full download
describe('syncManager — fresh tables after an app update', () => {
  it('asks once for the new table whole, keeps the pull incremental, and keeps the mark on failure', async () => {
    await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-01-01T00:00:00Z' })
    await db.syncMeta.put({ key: 'freshTables', value: ['milkTakenOut'] })

    api.get.mockRejectedValueOnce(new Error('Network Error'))
    await pullChanges().catch(() => {})
    expect(api.get.mock.calls.at(-1)[1].params).toMatchObject({
      since: '2026-01-01T00:00:00Z',
      fresh: 'milkTakenOut',
    })
    expect((await db.syncMeta.get('freshTables'))?.value).toEqual(['milkTakenOut'])

    api.get.mockResolvedValueOnce({
      data: {
        syncedAt: '2026-01-02T00:00:00Z',
        milkTakenOut: [{ id: 't1', recording_date: '2025-12-30', session: 'morning' }],
      },
    })
    await pullChanges()
    const params = api.get.mock.calls.at(-1)[1].params
    expect(params.full).toBeUndefined()
    expect(params.fresh).toBe('milkTakenOut')
    expect(await db.milkTakenOut.get('t1')).toBeTruthy()
    expect(await db.syncMeta.get('freshTables')).toBeUndefined()

    api.get.mockResolvedValueOnce({ data: { syncedAt: '2026-01-03T00:00:00Z' } })
    await pullChanges()
    expect(api.get.mock.calls.at(-1)[1].params.fresh).toBeUndefined()
  })
})

describe('syncManager — too old to sync (Phase 35 slice 4)', () => {
  const tooOld = () =>
    Object.assign(new Error('Request failed with status code 429'), {
      response: {
        status: 429,
        data: { code: 'APP_UPDATE_REQUIRED', min_version: '2026-12-29.1442' },
      },
    })
  const emptyPull = {
    data: { animals: [], milkRecords: [], syncedAt: '2026-01-01T00:00:00Z' },
  }

  it('a refused push leaves every entry exactly as it was and sets the flag', async () => {
    await enqueue('animals', 'create', 'cow-1', { id: 'cow-1' })
    await enqueue('animals', 'create', 'cow-2', { id: 'cow-2' })
    const before = await db.syncQueue.toArray()
    api.post.mockRejectedValue(tooOld())

    await pushChanges()

    expect(await db.syncQueue.toArray()).toEqual(before)
    expect(updateRequired.value).toBe(true)
  })

  it('a refused pull keeps local data, sets the flag and counts as online', async () => {
    await db.animals.put({ id: 'cow-1', tag_number: '1' })
    connection.value = 'weak'
    api.get.mockRejectedValue(tooOld())
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    await sync()

    expect(await db.animals.get('cow-1')).toBeDefined()
    expect(updateRequired.value).toBe(true)
    expect(connection.value).toBe('online')
    // Not an unexpected failure
    expect(error).not.toHaveBeenCalledWith('[sync] unexpected failure:', expect.anything())
  })

  it('the flag clears after a sync that gets through', async () => {
    updateRequired.value = true
    api.get.mockResolvedValue(emptyPull)

    await sync()

    expect(updateRequired.value).toBe(false)
  })

  it("the rate limiter's plain 429 does not set the flag", async () => {
    await enqueue('animals', 'create', 'cow-1', { id: 'cow-1' })
    api.post.mockRejectedValue(
      Object.assign(new Error('429'), { response: { status: 429, data: { error: 'Too many' } } })
    )
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    await pushChanges()

    expect(updateRequired.value).toBe(false)
    expect((await db.syncQueue.toArray())[0].attempts).toBe(0)
  })

  it('initialSync refused: flag set, no crash, the app carries on', async () => {
    api.get.mockRejectedValue(tooOld())

    await initialSync()

    expect(updateRequired.value).toBe(true)
    expect(initialSyncProgress.value).toBeNull()
    expect(isSyncing.value).toBe(false)
  })
})
