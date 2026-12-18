// Phase 26.2 review fixes for the milk session (reviewer round 1: I1, I2, I3, I6, M2, M6 and
// the calm note without waiting for hanging saves). Real IndexedDB and sync queue, only the
// API is mocked.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useMilkRecordsStore } from '../stores/milkRecords'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db, { initDb } from '../db/indexedDB'
import {
  cacheServerRows,
  queuedChanges,
  connection,
  enqueue,
  destroyListeners,
} from '../services/syncManager'

const api = _api as unknown as MockedApi

// The real syncManager, with cacheServerRows wrapped so one test can hold a cache write
vi.mock('../services/syncManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../services/syncManager')>()
  return {
    ...real,
    cacheServerRows: vi.fn(real.cacheServerRows),
    queuedChanges: vi.fn(real.queuedChanges),
  }
})

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

const DATE = '2026-12-18'
const OLD = '2026-12-18T05:00:00.000Z'
const NEWER = '2026-12-18T06:30:00.000Z'

const row = (cow: string, litres: number, extra: Record<string, unknown> = {}) => ({
  id: `rec-${cow}`,
  animal_id: cow,
  session: 'morning',
  recording_date: DATE,
  litres,
  milk_discarded: false,
  discard_reason: null,
  sample_number: null,
  updated_at: OLD,
  ...extra,
})

function defer<T = any>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const ctx = (extra: Record<string, unknown> = {}) => ({ session: 'morning', date: DATE, ...extra })

async function markPulled() {
  await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-12-18T04:00:00Z' })
}

let store: ReturnType<typeof useMilkRecordsStore>

beforeEach(async () => {
  vi.clearAllMocks()
  api.get.mockReset()
  api.get.mockImplementation(() => new Promise(() => {}))
  api.post.mockReset()
  api.put.mockReset()
  api.delete.mockReset()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  connection.value = 'online'
  setActivePinia(createPinia())
  store = useMilkRecordsStore()
  await initDb(null)
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
})

afterEach(() => {
  vi.useRealTimers()
  destroyListeners()
})

describe('I1: a removed milking does not come back through a sample number', () => {
  it('removed while the read was out, cow has a sample number', async () => {
    await markPulled()
    await db.milkRecords.put(row('c1', 10, { sample_number: 'S1' }))
    const answer = defer()
    api.get.mockImplementation(() => answer.promise)
    const done = store.fetchSession(DATE, 'morning')
    await vi.waitFor(() => expect(store.getRecord('c1')?.litres).toBe(10))
    await vi.advanceTimersByTimeAsync(10)

    api.delete.mockResolvedValue({ data: {} })
    await store.removeRecord('c1')
    answer.resolve({ data: [row('c1', 10, { sample_number: 'S1' })] }) // read before the delete
    await done
    await vi.advanceTimersByTimeAsync(2000)

    expect(store.getRecord('c1')?.litres ?? null).toBeNull()
    expect(store.getRecord('c1')?.sample_number).toBe('S1')
    expect(await db.milkRecords.get('rec-c1')).toBeUndefined()
    expect(api.put).not.toHaveBeenCalled()
  })

  it('removed offline (delete still queued), then the server still lists it', async () => {
    await markPulled()
    await db.milkRecords.put(row('c1', 10, { sample_number: 'S1' }))
    connection.value = 'weak'
    await store.fetchSession(DATE, 'morning')
    await store.removeRecord('c1')
    expect(await db.syncQueue.count()).toBe(1)
    expect(store.getRecord('c1')?.litres ?? null).toBeNull()

    connection.value = 'online'
    api.get.mockResolvedValue({ data: [row('c1', 10, { sample_number: 'S1' })] })
    await store.fetchSession(DATE, 'morning')
    await vi.advanceTimersByTimeAsync(2000)

    expect(store.getRecord('c1')?.litres ?? null).toBeNull()
    expect(await db.milkRecords.get('rec-c1')).toBeUndefined()
    // Nothing queued behind the delete
    expect(await db.syncQueue.count()).toBe(1)
  })
})

describe('I2: coming back to the session reads the phone again', () => {
  it('shows what a pull brought meanwhile, also with no answer from the server', async () => {
    await markPulled()
    api.get.mockResolvedValue({ data: [] })
    await store.fetchSession(DATE, 'morning') // empty, answered by the phone alone
    expect(store.getRecord('c1')).toBeNull()

    await db.milkRecords.put(row('c1', 10)) // a pull brought a partner's record
    connection.value = 'weak'
    await store.fetchSession(DATE, 'morning')

    expect(store.getRecord('c1')?.litres).toBe(10)
  })

  it("another farm's session starts clean, the old farm's rows are gone", async () => {
    await initDb('f1')
    for (const t of db.tables) await t.clear()
    await markPulled()
    await db.milkRecords.put(row('c1', 10))
    api.get.mockResolvedValue({ data: [row('c1', 10)] })
    await store.fetchSession(DATE, 'morning')
    expect(store.getRecord('c1')?.litres).toBe(10)

    await initDb('f2')
    for (const t of db.tables) await t.clear()
    await markPulled()
    await db.milkRecords.put(row('c9', 7))
    connection.value = 'weak'
    await store.fetchSession(DATE, 'morning')

    expect(store.getRecord('c1')).toBeNull()
    expect(store.getRecord('c9')?.litres).toBe(7)
    await initDb(null)
  })
})

describe('I3: after a sync the screen follows the phone', () => {
  it('a clash: the screen moves to the surviving record, so the next edit goes to it', async () => {
    await markPulled()
    await db.milkRecords.put(row('c1', 12, { id: 'rec-X' }))
    api.get.mockResolvedValue({ data: [row('c1', 12, { id: 'rec-X' })] })
    await store.fetchSession(DATE, 'morning')
    expect(store.getRecord('c1')?.id).toBe('rec-X')

    // The push answered a conflict: the phone keeps the other worker's record Y
    await db.milkRecords.delete('rec-X')
    await db.milkRecords.put(row('c1', 10, { id: 'rec-Y', updated_at: NEWER }))
    await store.refreshFromPhone()

    expect(store.getRecord('c1')?.id).toBe('rec-Y')
    expect(store.getRecord('c1')?.litres).toBe(10)
    api.put.mockResolvedValue({ data: row('c1', 11, { id: 'rec-Y' }) })
    store.autoSave('c1', { litres: 11 }, ctx())
    await vi.advanceTimersByTimeAsync(1600)
    expect(api.put).toHaveBeenCalledWith(
      '/milk-records/rec-Y',
      expect.anything(),
      expect.anything()
    )
  })

  it('a withdrawal the server set is shown', async () => {
    await markPulled()
    await db.milkRecords.put(row('c1', 12))
    api.get.mockResolvedValue({ data: [row('c1', 12)] })
    await store.fetchSession(DATE, 'morning')
    expect(store.getRecord('c1')?.milk_discarded).toBe(false)

    await db.milkRecords.put(row('c1', 12, { milk_discarded: true, updated_at: NEWER }))
    await store.refreshFromPhone()

    expect(store.getRecord('c1')?.milk_discarded).toBe(true)
  })

  it('never touches a value being typed or a change still queued', async () => {
    await markPulled()
    await db.milkRecords.bulkPut([row('c1', 10), row('c2', 8)])
    api.get.mockResolvedValue({ data: [row('c1', 10), row('c2', 8)] })
    await store.fetchSession(DATE, 'morning')
    store.autoSave('c1', { litres: 14 }, ctx()) // typed, debounce still running
    await db.milkRecords.put(row('c2', 9, { updated_at: NEWER }))
    await enqueue('milkRecords', 'update', 'rec-c2', { litres: 9 })
    await db.milkRecords.put(row('c2', 8, { updated_at: OLD })) // the older copy is shown
    await store.refreshFromPhone()

    expect(store.getRecord('c1')?.litres).toBe(14)
    expect(store.getRecord('c2')?.litres).toBe(8)
  })
})

describe('I6: a value whose save was refused stays until saved, retyped or cleared', () => {
  it('a failed edit survives a reload of the same session', async () => {
    await markPulled()
    await db.milkRecords.put(row('c1', 10))
    api.get.mockResolvedValue({ data: [row('c1', 10)] })
    await store.fetchSession(DATE, 'morning')
    api.put.mockRejectedValue({ response: { status: 503, data: { error: 'busy' } } })
    store.autoSave('c1', { litres: 12 }, ctx())
    await vi.advanceTimersByTimeAsync(1600)
    await vi.waitFor(() => expect(store.getStatus('c1')).toBe('error'))

    api.get.mockResolvedValue({ data: [row('c1', 10)] })
    await store.fetchSession(DATE, 'morning')

    expect(store.getRecord('c1')?.litres).toBe(12)
    expect(store.getStatus('c1')).toBe('error')
  })

  it('a refused new milking is not removed by the next load', async () => {
    await markPulled()
    api.get.mockResolvedValue({ data: [] })
    await store.fetchSession(DATE, 'morning')
    api.post.mockRejectedValue({ response: { status: 500, data: { error: 'boom' } } })
    store.autoSave('c2', { litres: 9 }, ctx())
    await vi.advanceTimersByTimeAsync(1600)
    await vi.waitFor(() => expect(store.getStatus('c2')).toBe('error'))

    api.get.mockResolvedValue({ data: [] })
    await store.fetchSession(DATE, 'morning')

    expect(store.getRecord('c2')?.litres).toBe(9)
  })
})

describe('M2: an unreadable history window does not freeze the session', () => {
  it('ends loading and shows the phone', async () => {
    await markPulled()
    await db.milkRecords.put(row('c1', 10))
    const original = db.syncMeta.get.bind(db.syncMeta)
    const spy = vi
      .spyOn(db.syncMeta, 'get')
      .mockImplementation(((key: string) =>
        key === 'pullWindows' ? Promise.reject(new Error('unreadable')) : original(key)) as any)
    api.get.mockResolvedValue({ data: [row('c1', 10)] })

    await store.fetchSession(DATE, 'morning')
    spy.mockRestore()

    expect(store.loading).toBe(false)
    expect(store.getRecord('c1')?.litres).toBe(10)
  })
})

describe('M6: a late history answer after a farm switch is not written into the other farm', () => {
  it('drops it', async () => {
    await initDb('f1')
    for (const t of db.tables) await t.clear()
    const answer = defer()
    api.get.mockImplementation(() => answer.promise)
    const history = store.fetchCowHistory('c1')
    await vi.advanceTimersByTimeAsync(10)

    await initDb('f2')
    for (const t of db.tables) await t.clear()
    answer.resolve({ data: [row('c1', 10)] })
    await history

    expect(await db.milkRecords.count()).toBe(0)
    await initDb(null)
  })
})

describe('the calm note does not wait for hanging saves', () => {
  it('shows as soon as the connection is not online and the phone is on screen', async () => {
    await markPulled()
    await db.milkRecords.bulkPut([row('c1', 10), row('c2', 8)])
    api.get.mockResolvedValue({ data: [row('c1', 10), row('c2', 8)] })
    await store.fetchSession(DATE, 'morning')
    // A save that never answers keeps the next load waiting in its chain
    api.put.mockImplementation(() => new Promise(() => {}))
    store.autoSave('c1', { litres: 12 }, ctx())
    await vi.advanceTimersByTimeAsync(1600)

    void store.fetchSession('2026-12-17', 'morning')
    await vi.waitFor(() => expect(store.loading).toBe(false)) // the phone's session is on screen
    expect(store.offlineLocal).toBe(false)
    connection.value = 'weak'

    await vi.waitFor(() => expect(store.offlineLocal).toBe(true))
  })
})

describe('round 2', () => {
  it('I7: an older session answer does not remove a record a refresh just brought', async () => {
    await markPulled()
    api.get.mockResolvedValue({ data: [] })
    await store.fetchSession(DATE, 'morning')
    const answer = defer()
    api.get.mockImplementation(() => answer.promise)
    const reloading = store.fetchSession(DATE, 'morning')
    await vi.advanceTimersByTimeAsync(10)
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(2))

    await db.milkRecords.put(row('c20', 6)) // a pull brought a partner's record
    await store.refreshFromPhone()
    expect(store.getRecord('c20')?.litres).toBe(6)
    answer.resolve({ data: [] }) // read before it
    await reloading

    expect(store.getRecord('c20')?.litres).toBe(6)
    expect(await db.milkRecords.get('rec-c20')).toBeDefined()
  })

  it('I7: the next server answer still updates a row a refresh took', async () => {
    await markPulled()
    api.get.mockResolvedValue({ data: [] })
    await store.fetchSession(DATE, 'morning')
    await db.milkRecords.put(row('c20', 6))
    await store.refreshFromPhone()

    api.get.mockResolvedValue({ data: [row('c20', 7, { updated_at: NEWER })] })
    await store.fetchSession(DATE, 'morning')

    expect(store.getRecord('c20')?.litres).toBe(7)
  })

  it('M10: a record deleted elsewhere and pulled leaves the screen on refresh', async () => {
    await markPulled()
    await db.milkRecords.bulkPut([row('c1', 10), row('c2', 8)])
    api.get.mockResolvedValue({ data: [row('c1', 10), row('c2', 8)] })
    await store.fetchSession(DATE, 'morning')
    store.autoSave('c2', { litres: 9 }, ctx()) // typed: protected

    await db.milkRecords.delete('rec-c1')
    await db.milkRecords.delete('rec-c2')
    await store.refreshFromPhone()

    expect(store.getRecord('c1')).toBeNull()
    expect(store.getRecord('c2')?.litres).toBe(9)
  })

  it('I8: after a clash whose record cannot be loaded, the next load shows the real values and the message stays', async () => {
    await markPulled()
    api.get.mockResolvedValue({ data: [] })
    await store.fetchSession(DATE, 'morning')
    api.post.mockRejectedValue({
      response: {
        status: 409,
        data: { error: 'exists', id: 'rec-other', recorded_by_name: 'Sipho' },
      },
    })
    api.get.mockRejectedValue(new Error('Network Error'))
    store.autoSave('c1', { litres: 12 }, ctx())
    await vi.advanceTimersByTimeAsync(1600)
    await vi.waitFor(() => expect(store.getStatus('c1')).toBe('error'))

    api.get.mockResolvedValue({ data: [row('c1', 10, { id: 'rec-other' })] })
    await store.fetchSession(DATE, 'morning')

    expect(store.getRecord('c1')?.litres).toBe(10)
    expect(store.error).toContain('Sipho')
  })

  it('M11: a session left during the cache write is not recorded as the one on screen', async () => {
    await markPulled()
    await db.milkRecords.put(row('cB', 5, { id: 'rec-cB', recording_date: '2026-12-17' }))
    const gate = defer()
    const real = vi.mocked(cacheServerRows).getMockImplementation()!
    const spy = vi.mocked(cacheServerRows).mockImplementationOnce(async (...args) => {
      await gate.promise
      return real(...args)
    })
    api.get.mockResolvedValue({ data: [row('c1', 10)] })
    const first = store.fetchSession(DATE, 'morning')
    await vi.waitFor(() => expect(spy).toHaveBeenCalled())

    connection.value = 'weak'
    await store.fetchSession('2026-12-17', 'morning')
    gate.resolve(undefined)
    await first
    spy.mockRestore()

    // Another session than the one shown: the screen is cleared at once, not treated as a reload
    const reopening = store.fetchSession(DATE, 'morning')
    expect(store.getRecord('cB')).toBeNull()
    await reopening
  })

  it('N1: a refresh already reading does not take away a row the server answer adds meanwhile', async () => {
    await markPulled()
    api.get.mockResolvedValue({ data: [] })
    await store.fetchSession(DATE, 'morning')
    const answer = defer()
    api.get.mockImplementation(() => answer.promise)
    const reloading = store.fetchSession(DATE, 'morning') // its request is out
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(2))
    const realQueued = vi.mocked(queuedChanges).getMockImplementation()!
    const gate = defer()
    let calls = 0
    vi.mocked(queuedChanges).mockImplementation(async (table) => {
      if (++calls === 2) await gate.promise // the refresh has read the phone and waits
      return realQueued(table)
    })
    const refreshing = store.refreshFromPhone()
    await vi.waitFor(() => expect(calls).toBe(2))

    answer.resolve({ data: [row('c20', 6)] })
    await reloading
    expect(store.getRecord('c20')?.litres).toBe(6)
    gate.resolve(undefined)
    await refreshing
    vi.mocked(queuedChanges).mockImplementation(realQueued)

    expect(store.getRecord('c20')?.litres).toBe(6)
  })

  it('N2: a save refused after the box was cleared leaves nothing protected', async () => {
    await markPulled()
    api.get.mockResolvedValue({ data: [] })
    await store.fetchSession(DATE, 'morning')
    const create = defer()
    api.post.mockImplementation(() => create.promise)
    store.autoSave('c1', { litres: 12 }, ctx())
    await vi.advanceTimersByTimeAsync(1600)
    const removing = store.removeRecord('c1')
    create.reject({ response: { status: 503, data: { error: 'busy' } } })
    await removing

    api.get.mockResolvedValue({ data: [row('c1', 10, { id: 'rec-other' })] })
    await store.fetchSession(DATE, 'morning')

    expect(store.getRecord('c1')?.litres).toBe(10)
  })

  it('N3: rows the phone could not store are not removed by a refresh', async () => {
    await markPulled()
    vi.mocked(cacheServerRows).mockImplementationOnce(async () => {
      throw new Error('storage full')
    })
    api.get.mockResolvedValue({ data: [row('c1', 10)] })
    await store.fetchSession(DATE, 'morning')
    expect(store.getRecord('c1')?.litres).toBe(10)

    await store.refreshFromPhone()

    expect(store.getRecord('c1')?.litres).toBe(10)
  })
})
