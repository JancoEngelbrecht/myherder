import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useSyncStore } from '../stores/sync'
import db from '../db/indexedDB'
import _api from '../services/api'
import {
  connection,
  pendingCount,
  isSyncing,
  lastSyncTime,
  failedItems,
  destroyListeners,
} from '../services/syncManager'

// Mock only the API layer
vi.mock('../services/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    head: vi.fn(),
  },
}))

let _onLine = true
Object.defineProperty(navigator, 'onLine', { get: () => _onLine, configurable: true })

// ── Helpers ─────────────────────────────────────────────────────

async function clearAllTables() {
  for (const t of db.tables.map((t) => t.name)) {
    await db.table(t).clear()
  }
}

beforeEach(async () => {
  vi.clearAllMocks()
  _onLine = true
  connection.value = 'online'
  isSyncing.value = false
  pendingCount.value = 0
  lastSyncTime.value = null
  failedItems.value = []
  if (!db.isOpen()) await db.open()
  await clearAllTables()
})

afterEach(() => {
  destroyListeners()
})

// ═══════════════════════════════════════════════════════════════
// Computed status
// ═══════════════════════════════════════════════════════════════

describe('sync store — isStaleData computed', () => {
  it('returns true when lastSyncTime is over 24h ago', () => {
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
    lastSyncTime.value = old
    const store = useSyncStore()
    expect(store.isStaleData).toBe(true)
  })

  it('returns false when lastSyncTime is recent', () => {
    lastSyncTime.value = new Date().toISOString()
    const store = useSyncStore()
    expect(store.isStaleData).toBe(false)
  })

  it('returns false when lastSyncTime is null (first use)', () => {
    lastSyncTime.value = null
    const store = useSyncStore()
    expect(store.isStaleData).toBe(false)
  })
})

describe('sync store — queueOverflow computed', () => {
  it('returns true when pendingCount > 100', () => {
    pendingCount.value = 101
    const store = useSyncStore()
    expect(store.queueOverflow).toBe(true)
  })

  it('returns false when pendingCount <= 100', () => {
    pendingCount.value = 100
    const store = useSyncStore()
    expect(store.queueOverflow).toBe(false)
  })
})

// ═══════════════════════════════════════════════════════════════
// Actions
// ═══════════════════════════════════════════════════════════════

describe('sync store — retryFailed', () => {
  it('resets attempts to 0 on failed items', async () => {
    // Seed a failed queue entry
    await db.syncQueue.add({
      id: 'cow-1',
      entityType: 'cows',
      action: 'create',
      data: { id: 'cow-1' },
      createdAt: '2026-01-01T00:00:00Z',
      attempts: 5,
      lastError: 'Server error',
    })

    const store = useSyncStore()
    await store.retryFailed()

    const entries = await db.syncQueue.toArray()
    expect(entries).toHaveLength(1)
    expect(entries[0].attempts).toBe(0)
    expect(entries[0].lastError).toBeNull()
  })
})

describe('sync store — clearFailed', () => {
  it('removes items with attempts >= 5', async () => {
    await db.syncQueue.add({
      id: 'cow-fail',
      entityType: 'cows',
      action: 'create',
      data: {},
      createdAt: '2026-01-01T00:00:00Z',
      attempts: 5,
      lastError: 'Gave up',
    })
    await db.syncQueue.add({
      id: 'cow-ok',
      entityType: 'cows',
      action: 'create',
      data: {},
      createdAt: '2026-01-01T00:01:00Z',
      attempts: 2,
      lastError: null,
    })

    const store = useSyncStore()
    await store.clearFailed()

    const remaining = await db.syncQueue.toArray()
    expect(remaining).toHaveLength(1)
    expect(remaining[0].id).toBe('cow-ok')
  })
})

// Phase 23: clearing failed entries leaves the phone showing what the server has
describe('sync store — clearFailed leaves nothing behind', () => {
  const api = _api as any
  const failed = (over: Record<string, unknown>) => ({
    entityType: 'milkRecords',
    data: {},
    createdAt: '2026-01-01T00:00:00Z',
    attempts: 5,
    lastError: 'Animal not found',
    ...over,
  })

  beforeEach(async () => {
    await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-01-01T00:00:00Z' })
    api.post.mockResolvedValue({ data: { results: [] } })
    api.get.mockResolvedValue({ data: { syncedAt: '2026-01-02T00:00:00Z' } })
  })

  const pullParams = () =>
    api.get.mock.calls.filter(([url]) => url === '/sync/pull').map(([, opts]) => opts.params)

  it('removes the local record of a failed create (it never reached the server)', async () => {
    await db.milkRecords.put({ id: 'm-1', animal_id: 'gone', litres: 7 })
    await db.milkRecords.put({ id: 'm-2', animal_id: 'cow', litres: 4 })
    await db.syncQueue.add(failed({ id: 'm-1', action: 'create' }))
    await db.syncQueue.add(failed({ id: 'm-2', action: 'update', attempts: 1 }))

    await useSyncStore().clearFailed()

    expect(await db.milkRecords.get('m-1')).toBeUndefined()
    // Another record's unsent change is untouched
    expect(await db.milkRecords.get('m-2')).toBeTruthy()
    expect((await db.syncQueue.toArray()).map((e) => e.id)).toEqual(['m-2'])
  })

  it('only-create failures do not force a full pull', async () => {
    await db.syncQueue.add(failed({ id: 'm-1', action: 'create' }))

    await useSyncStore().clearFailed()

    expect(pullParams().every((p) => !p.full)).toBe(true)
  })

  it('a failed update or delete makes the next pull a full one, which puts the server copy back', async () => {
    await db.syncQueue.add(failed({ id: 'm-1', action: 'update' }))
    _onLine = false
    connection.value = 'offline'
    api.get.mockRejectedValueOnce(new Error('Network Error'))

    // Offline now: the full pull waits for the first pull after reconnecting
    await useSyncStore().clearFailed()
    _onLine = true
    connection.value = 'online'
    api.get.mockResolvedValue({
      data: { milkRecords: [{ id: 'm-1', litres: 4 }], syncedAt: '2026-01-02T00:00:00Z' },
    })
    await useSyncStore().triggerSync()

    expect(pullParams().at(-1)).toMatchObject({ full: 1 })
    expect(await db.milkRecords.get('m-1')).toMatchObject({ litres: 4 })
    // Done once: the pull after that is incremental again
    await useSyncStore().triggerSync()
    expect(pullParams().at(-1).full).toBeUndefined()
    // The last sync time was never cleared (no "Never synced" after clearing)
    expect((await db.syncMeta.get('lastPullTimestamp')).value).toBe('2026-01-02T00:00:00Z')
  })
})

describe('sync store — getPendingByType', () => {
  it('leaves out failed entries (they are listed as failed, not pending)', async () => {
    await db.syncQueue.add({
      id: 'm-ok',
      entityType: 'milkRecords',
      action: 'create',
      data: {},
      createdAt: '2026-01-01T00:00:00Z',
      attempts: 0,
    })
    await db.syncQueue.add({
      id: 'm-bad',
      entityType: 'milkRecords',
      action: 'create',
      data: {},
      createdAt: '2026-01-01T00:01:00Z',
      attempts: 5,
    })

    expect(await useSyncStore().getPendingByType()).toEqual({ milkRecords: 1 })
  })

  it('groups pending items by entityType', async () => {
    await db.syncQueue.add({
      id: 'cow-1',
      entityType: 'cows',
      action: 'create',
      data: {},
      createdAt: '2026-01-01T00:00:00Z',
      attempts: 0,
    })
    await db.syncQueue.add({
      id: 'cow-2',
      entityType: 'cows',
      action: 'update',
      data: {},
      createdAt: '2026-01-01T00:01:00Z',
      attempts: 0,
    })
    await db.syncQueue.add({
      id: 'treat-1',
      entityType: 'treatments',
      action: 'create',
      data: {},
      createdAt: '2026-01-01T00:02:00Z',
      attempts: 0,
    })

    const store = useSyncStore()
    const grouped = await store.getPendingByType()

    expect(grouped).toEqual({ cows: 2, treatments: 1 })
  })
})
