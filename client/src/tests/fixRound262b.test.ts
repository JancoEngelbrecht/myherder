// Phase 26.2b: a restarting server is treated like no answer, values typed just before a farm
// switch stay with their farm, and the milk cards don't keep a refused edit, an old clash
// message or a dead correction. Real IndexedDB and sync queue, only the API is mocked.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useMilkRecordsStore } from '../stores/milkRecords'
import { savePendingInput } from '../services/beforeLeaveFarm'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db, { initDb } from '../db/indexedDB'
import {
  connection,
  destroyListeners,
  enqueue,
  isOfflineError,
  pushChanges,
} from '../services/syncManager'

const api = _api as unknown as MockedApi

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

const DATE = '2026-12-18'
const ctx = { session: 'morning', date: DATE }
const HTML = '<html><body>503 Service Unavailable</body></html>'
const row = (cow: string, litres: number, extra: Record<string, unknown> = {}) => ({
  id: `rec-${cow}`,
  animal_id: cow,
  session: 'morning',
  recording_date: DATE,
  litres,
  sample_number: null,
  updated_at: '2026-12-18T05:00:00.000Z',
  ...extra,
})
const refusal = (status: number, data: unknown = { error: 'no' }) => ({
  response: { status, data },
})

let store: ReturnType<typeof useMilkRecordsStore>

beforeEach(async () => {
  for (const fn of [api.get, api.post, api.put, api.delete]) fn.mockReset()
  api.get.mockResolvedValue({ data: [] })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  connection.value = 'online'
  setActivePinia(createPinia())
  store = useMilkRecordsStore()
  await initDb(null)
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
  await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-12-18T04:00:00Z' })
})

afterEach(() => {
  vi.useRealTimers()
  destroyListeners()
})

async function openWith(...rows: any[]) {
  await db.milkRecords.bulkPut(rows)
  api.get.mockResolvedValue({ data: rows })
  await store.fetchSession(DATE, 'morning')
}

describe('a server that is restarting counts as no answer', () => {
  it.each([
    [503, HTML, true],
    [500, HTML, true],
    [502, '', true],
    [504, null, true],
    [503, { error: 'Push notifications are not set up' }, false],
    [500, { error: 'Internal server error' }, false],
    [404, HTML, false],
    [409, { error: 'exists' }, false],
  ])('%s with %j → %s', (status, data, expected) => {
    expect(isOfflineError(refusal(status, data))).toBe(expected)
  })

  it('keeps the milking on the phone and shows it as saved', async () => {
    await openWith()
    api.post.mockRejectedValue(refusal(503, HTML))
    store.autoSave('c1', { litres: 12 }, ctx)
    await vi.advanceTimersByTimeAsync(1600)
    await vi.waitFor(() => expect(store.getStatus('c1')).toBe('saved'))

    expect(store.error).toBeNull()
    expect(connection.value).toBe('weak')
    const [entry] = await db.syncQueue.toArray()
    expect(entry).toMatchObject({ action: 'create', sent: true, attempts: 0 })
    expect(entry.data.litres).toBe(12)
  })

  it('a push it cuts off leaves the entries queued, with no attempt counted', async () => {
    await enqueue('milkRecords', 'create', 'm1', row('c1', 9, { id: 'm1' }))
    api.post.mockRejectedValue(refusal(503, HTML))
    await pushChanges()
    expect(await db.syncQueue.toArray()).toMatchObject([{ sent: true, attempts: 0 }])
  })
})

describe('litres typed just before leaving a farm', () => {
  it('are saved right away, before the save delay ends', async () => {
    await openWith()
    api.post.mockImplementation(async (_url: string, body: any) => ({ data: body }))
    store.autoSave('c1', { litres: 12 }, ctx)
    await savePendingInput()
    expect(api.post).toHaveBeenCalledTimes(1)
    expect((await db.milkRecords.toArray()).map((r: any) => r.litres)).toEqual([12])
  })

  it('are never sent or queued under another farm', async () => {
    await openWith()
    store.autoSave('c1', { litres: 12 }, ctx)
    await initDb('other-farm')
    await vi.advanceTimersByTimeAsync(1600)
    await savePendingInput()
    expect(api.post).not.toHaveBeenCalled()
    expect(await db.syncQueue.count()).toBe(0)
  })
})

describe('an edit that can never be saved', () => {
  it.each([403, 404])('%s: the next load shows the server again, without the mark', async (s) => {
    await openWith(row('c1', 10))
    api.put.mockRejectedValue(refusal(s))
    store.autoSave('c1', { litres: 12 }, ctx)
    await vi.advanceTimersByTimeAsync(1600)
    await vi.waitFor(() => expect(store.getStatus('c1')).toBe('error'))

    await store.fetchSession(DATE, 'morning')
    expect(store.getRecord('c1')?.litres).toBe(10)
    expect(store.getStatus('c1')).toBe('idle')
  })

  it('a refused NEW milking stays: it is stored nowhere else', async () => {
    await openWith()
    api.post.mockRejectedValue(refusal(403))
    store.autoSave('c1', { litres: 12 }, ctx)
    await vi.advanceTimersByTimeAsync(1600)
    await vi.waitFor(() => expect(store.getStatus('c1')).toBe('error'))
    await store.fetchSession(DATE, 'morning')
    expect(store.getRecord('c1')?.litres).toBe(12)
  })
})

describe('the clash message', () => {
  async function clash(cow: string, by: string) {
    api.post.mockRejectedValueOnce(
      refusal(409, { error: 'x', id: `rec-${cow}`, recorded_by_name: by })
    )
    api.get.mockResolvedValue({ data: row(cow, 8) })
    store.autoSave(cow, { litres: 12 }, ctx)
    await vi.advanceTimersByTimeAsync(1600)
    await vi.waitFor(() => expect(store.error).toContain(by))
    await vi.waitFor(() => expect(store.getRecord(cow)?.litres).toBe(8))
  }

  it('goes when that cow is corrected, and another cow keeps hers', async () => {
    await openWith()
    await clash('c1', 'Worker A')
    await clash('c2', 'Worker B')
    api.put.mockImplementation(async () => ({ data: row('c2', 9) }))
    store.autoSave('c2', { litres: 9 }, ctx)
    await vi.advanceTimersByTimeAsync(1600)
    await vi.waitFor(() => expect(store.getStatus('c2')).toBe('saved'))
    expect(store.error).toContain('Worker A')
  })

  it('goes when that cow is cleared', async () => {
    await openWith()
    await clash('c1', 'Worker A')
    api.delete.mockResolvedValue({ data: {} })
    await store.removeRecord('c1')
    expect(store.error).toBeNull()
  })
})

describe('a correction queued behind a milking that clashed', () => {
  it('is dropped, named in the clash, and the screen shows the surviving record', async () => {
    await openWith()
    connection.value = 'weak'
    await enqueue('milkRecords', 'create', 'mine', row('c1', 10, { id: 'mine' }), { sent: true })
    await enqueue('milkRecords', 'update', 'mine', { litres: 14 })
    await db.milkRecords.put(row('c1', 14, { id: 'mine' }))
    await store.refreshFromPhone()
    expect(store.getRecord('c1')?.litres ?? 14).toBe(14)

    api.post.mockResolvedValue({
      data: {
        results: [
          { id: 'mine', entityType: 'milkRecords', status: 'conflict', serverData: row('c1', 8) },
        ],
      },
    })
    await pushChanges()
    await store.refreshFromPhone()

    expect(api.post).toHaveBeenCalledTimes(1)
    expect(await db.syncQueue.count()).toBe(0)
    expect((await db.syncConflicts.toArray())[0].data.litres).toBe(14)
    expect(store.getRecord('c1')).toMatchObject({ id: 'rec-c1', litres: 8 })
  })
})
