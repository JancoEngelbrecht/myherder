// Phase 26.2b: a restarting server is treated like no answer, values typed just before a farm
// switch stay with their farm, and the milk cards don't keep a refused edit, an old clash
// message or a dead correction. Real IndexedDB and sync queue, only the API is mocked.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useMilkRecordsStore } from '../stores/milkRecords'
import { isLeavingFarm, leaveFarm } from '../services/beforeLeaveFarm'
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
    await leaveFarm(async () => expect(isLeavingFarm.value).toBe(true))
    expect(isLeavingFarm.value).toBe(false)
    expect(api.post).toHaveBeenCalledTimes(1)
    expect((await db.milkRecords.toArray()).map((r: any) => r.litres)).toEqual([12])
  })

  it('are never sent or queued under another farm', async () => {
    await openWith()
    store.autoSave('c1', { litres: 12 }, ctx)
    await initDb('other-farm')
    await vi.advanceTimersByTimeAsync(1600)
    expect(api.post).not.toHaveBeenCalled()
    expect(await db.syncQueue.count()).toBe(0)
  })
})

describe('litres typed while a farm is being left', () => {
  it('a value typed while the first saves run is saved too, before the step', async () => {
    await openWith()
    api.post.mockImplementationOnce(async (_url: string, body: any) => {
      store.autoSave('c2', { litres: 13 }, ctx)
      return { data: body }
    })
    api.post.mockImplementation(async (_url: string, body: any) => ({ data: body }))
    store.autoSave('c1', { litres: 12 }, ctx)
    await leaveFarm(async () => expect(api.post).toHaveBeenCalledTimes(2))
    expect(await db.milkRecords.count()).toBe(2)
  })

  it('a save that times out after the switch is not queued in the other farm', async () => {
    await openWith()
    api.post.mockImplementation(() => new Promise(() => {}))
    store.autoSave('c1', { litres: 12 }, ctx)
    await vi.advanceTimersByTimeAsync(1600)
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledTimes(1))
    await initDb('other-farm')
    await vi.advanceTimersByTimeAsync(9000)
    expect(await db.syncQueue.count()).toBe(0)
    expect(await db.milkRecords.count()).toBe(0)
  })

  it('a box cleared behind a hanging save deletes nothing in the other farm', async () => {
    await openWith(row('c1', 10))
    api.put.mockImplementation(() => new Promise(() => {}))
    store.autoSave('c1', { litres: 12 }, ctx)
    await vi.advanceTimersByTimeAsync(1600)
    await vi.waitFor(() => expect(api.put).toHaveBeenCalledTimes(1))
    const removed = store.removeRecord('c1')
    await initDb('other-farm')
    await vi.advanceTimersByTimeAsync(9000)
    await removed
    expect(api.delete).not.toHaveBeenCalled()
    expect(await db.syncQueue.count()).toBe(0)
  })
})

describe('a correction of a milking deleted on another phone (404)', () => {
  it('stays on the card through a sync, and typing again saves a new milking', async () => {
    await openWith(row('c1', 10))
    api.put.mockRejectedValue(refusal(404))
    store.autoSave('c1', { litres: 12 }, ctx)
    await vi.advanceTimersByTimeAsync(1600)
    await vi.waitFor(() => expect(store.getStatus('c1')).toBe('error'))
    await vi.waitFor(async () => expect(await db.milkRecords.get('rec-c1')).toBeUndefined())

    await store.refreshFromPhone()
    api.get.mockResolvedValue({ data: [] })
    await store.fetchSession(DATE, 'morning')
    expect(store.getRecord('c1')?.litres).toBe(12)
    expect(store.getStatus('c1')).toBe('error')

    api.post.mockImplementation(async (_url: string, body: any) => ({ data: body }))
    store.autoSave('c1', { litres: 12.5 }, ctx)
    await vi.advanceTimersByTimeAsync(1600)
    await vi.waitFor(() => expect(store.getStatus('c1')).toBe('saved'))
    expect(api.post.mock.calls[0][1]).toMatchObject({ animal_id: 'c1', litres: 12.5 })
    expect(api.post.mock.calls[0][1].id).not.toBe('rec-c1')
  })

  it('a newer value typed while the 404 was on its way is saved as that new milking', async () => {
    await openWith(row('c1', 10))
    let refuse!: (e: unknown) => void
    api.put.mockImplementation(() => new Promise((_, reject) => (refuse = reject)))
    api.post.mockImplementation(async (_url: string, body: any) => ({ data: body }))
    store.autoSave('c1', { litres: 12 }, ctx)
    await vi.advanceTimersByTimeAsync(1600)
    await vi.waitFor(() => expect(api.put).toHaveBeenCalledTimes(1))
    store.autoSave('c1', { litres: 13 }, ctx)
    await vi.advanceTimersByTimeAsync(1600) // its save waits behind the first
    refuse(refusal(404))
    await vi.waitFor(() => expect(store.getStatus('c1')).toBe('saved'))
    expect(api.post.mock.calls[0][1].litres).toBe(13)
    expect(api.post.mock.calls[0][1].id).not.toBe('rec-c1')
  })
})

describe('a milking deleted on another phone never comes back by itself', () => {
  const hangingPut = () => {
    let refuse!: (e: unknown) => void
    api.put.mockImplementationOnce(() => new Promise((_, reject) => (refuse = reject)))
    return () => refuse(refusal(404))
  }
  const type = async (fields: object) => {
    store.autoSave('c1', fields, ctx)
    await vi.advanceTimersByTimeAsync(1600)
  }
  beforeEach(() => {
    api.post.mockImplementation(async (_url: string, body: any) => ({ data: body }))
  })

  it('a box cleared behind two saves ends with no milking', async () => {
    await openWith(row('c1', 10))
    const refuse = hangingPut()
    await type({ litres: 12 })
    await vi.waitFor(() => expect(api.put).toHaveBeenCalledTimes(1))
    await type({ litres: 13 })
    const removed = store.removeRecord('c1')
    api.delete.mockResolvedValue({ data: {} })
    refuse()
    await removed
    expect(store.getStatus('c1')).toBe('removed')
    const created = api.post.mock.calls.map((c) => c[1].id)
    expect(api.delete.mock.calls.map((c) => c[0])).toEqual(
      created.map((id) => `/milk-records/${id}`)
    )
    expect(await db.milkRecords.count()).toBe(0)
  })

  it('sample numbers alone, one waiting behind the other, save nothing', async () => {
    await openWith(row('c1', 10))
    const refuse = hangingPut()
    await type({ sampleNumber: '1' })
    await vi.waitFor(() => expect(api.put).toHaveBeenCalledTimes(1))
    await type({ sampleNumber: '14' })
    refuse()
    await vi.waitFor(() => expect(store.getRecord('c1')?.litres).toBeUndefined())
    await type({ sampleNumber: '15' })
    expect(store.getRecord('c1')?.sample_number).toBe('15')
    expect(api.post).not.toHaveBeenCalled()

    await type({ litres: 9 })
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledTimes(1))
    expect(api.post.mock.calls[0][1]).toMatchObject({ litres: 9, sample_number: '15' })
  })

  it('typed litres that were refused stay typed when a sample number follows', async () => {
    await openWith(row('c1', 10))
    api.put.mockRejectedValue(refusal(404))
    await type({ litres: 12 })
    await vi.waitFor(() => expect(store.getStatus('c1')).toBe('error'))
    await type({ sampleNumber: '14' })
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledTimes(1))
    expect(api.post.mock.calls[0][1]).toMatchObject({ litres: 12, sample_number: '14' })
  })

  it('litres waiting behind a sample number stay on the card when refused too', async () => {
    await openWith(row('c1', 10))
    const refuse = hangingPut()
    api.post.mockRejectedValue(refusal(500))
    await type({ sampleNumber: '1' })
    await vi.waitFor(() => expect(api.put).toHaveBeenCalledTimes(1))
    await type({ litres: 13 })
    refuse()
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(store.getStatus('c1')).toBe('error'))
    expect(store.getRecord('c1')?.litres).toBe(13)
  })

  it('litres refused with 403 do not count as typed once the record is deleted', async () => {
    await openWith(row('c1', 10))
    api.put.mockRejectedValueOnce(refusal(403))
    await type({ litres: 12 })
    await vi.waitFor(() => expect(store.getStatus('c1')).toBe('error'))
    await store.fetchSession(DATE, 'morning')
    api.put.mockRejectedValue(refusal(404))
    await type({ sampleNumber: '14' })
    await vi.waitFor(() => expect(store.getRecord('c1')?.litres).toBeUndefined())
    await type({ sampleNumber: '15' })
    expect(api.post).not.toHaveBeenCalled()
  })

  it('a bare 404 page says nothing about the record: it stays on the phone', async () => {
    await openWith(row('c1', 10))
    api.put.mockRejectedValue(refusal(404, HTML))
    await type({ litres: 12 })
    await vi.waitFor(() => expect(store.getStatus('c1')).toBe('error'))
    expect(await db.milkRecords.get('rec-c1')).toBeDefined()
    expect(store.getRecord('c1')).toMatchObject({ id: 'rec-c1', litres: 12 })
  })
})

describe('an edit that can never be saved', () => {
  it.each([403])('%s: the next load shows the server again, without the mark', async (s) => {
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
