// Phase 26.2: the milk session shows the phone's data at once, and the server's answer
// updates it without ever overwriting what the phone did meanwhile. Real IndexedDB and
// sync queue, only the API is mocked.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useMilkRecordsStore } from '../stores/milkRecords'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db from '../db/indexedDB'
import { connection, enqueue, destroyListeners } from '../services/syncManager'

const api = _api as unknown as MockedApi

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

const DATE = '2026-12-18'
const OTHER = '2026-12-17'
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

const ctx = (extra: Record<string, unknown> = {}) => ({
  session: 'morning',
  date: DATE,
  ...extra,
})

/** The GET of one session answers with what `answers[date]` holds, when released. */
function serverReads(answers: Record<string, ReturnType<typeof defer>>) {
  api.get.mockImplementation((_url: string, config: any) => {
    const wanted = config?.params?.date
    return (answers[wanted] ?? defer()).promise
  })
}

async function markPulled() {
  await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-12-18T04:00:00Z' })
}

let store: ReturnType<typeof useMilkRecordsStore>

beforeEach(async () => {
  vi.clearAllMocks()
  // Reads left over from an earlier test just hang (they must not fail into this one)
  api.get.mockReset()
  api.get.mockImplementation(() => new Promise(() => {}))
  api.post.mockReset()
  api.put.mockReset()
  api.delete.mockReset()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  connection.value = 'online'
  setActivePinia(createPinia())
  store = useMilkRecordsStore()
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
})

afterEach(() => {
  vi.useRealTimers()
  destroyListeners()
})

describe('milk session: the phone first', () => {
  it("shows the phone's records at once while every request hangs", async () => {
    await markPulled()
    await db.milkRecords.bulkPut([row('c1', 10), row('c2', 8)])
    serverReads({}) // never answers

    void store.fetchSession(DATE, 'morning')
    await vi.waitFor(() => expect(store.getRecord('c1')?.litres).toBe(10))

    expect(store.getRecord('c2')?.litres).toBe(8)
    expect(store.loading).toBe(false)
    // Under way, not failed: no "working from this phone" note yet
    expect(store.offlineLocal).toBe(false)
    expect(store.error).toBeNull()
  })

  it('compares dates on the day: a record saved online on SQLite carries a full timestamp', async () => {
    await markPulled()
    await db.milkRecords.put(row('c1', 10, { recording_date: `${DATE}T00:00:00.000Z` }))
    serverReads({})

    void store.fetchSession(DATE, 'morning')
    await vi.waitFor(() => expect(store.getRecord('c1')?.litres).toBe(10))

    api.delete.mockResolvedValue({ data: {} })
    await store.removeRecord('c1')
    expect(store.getStatus('c1')).toBe('removed')
  })

  it('an empty session on a phone that finished a pull is a valid answer: editable at once', async () => {
    await markPulled()
    serverReads({})

    void store.fetchSession(DATE, 'morning')
    await vi.waitFor(() => expect(store.currentDate).toBe(DATE))
    await vi.waitFor(() => expect(store.loading).toBe(false))
    expect(store.getRecord('c1')).toBeNull()
  })

  it('a phone that never finished a pull waits for the server', async () => {
    await db.milkRecords.put(row('c1', 10)) // some rows, but no finished download
    const answer = defer()
    serverReads({ [DATE]: answer })

    const done = store.fetchSession(DATE, 'morning')
    await vi.advanceTimersByTimeAsync(50)
    expect(store.loading).toBe(true)
    expect(store.getRecord('c1')).toBeNull()

    answer.resolve({ data: [row('c1', 11)] })
    await done
    expect(store.loading).toBe(false)
    expect(store.getRecord('c1')?.litres).toBe(11)
  })

  it("not online: no request, the phone's data with the calm note", async () => {
    await markPulled()
    await db.milkRecords.put(row('c1', 10))
    connection.value = 'weak'

    await store.fetchSession(DATE, 'morning')

    expect(api.get).not.toHaveBeenCalled()
    expect(store.getRecord('c1')?.litres).toBe(10)
    expect(store.offlineLocal).toBe(true)
    expect(store.error).toBeNull()
  })

  it('Retry (force) asks the server even on a weak signal', async () => {
    await markPulled()
    connection.value = 'weak'
    api.get.mockResolvedValue({ data: [row('c1', 12)] })

    await store.fetchSession(DATE, 'morning', { force: true })

    expect(api.get).toHaveBeenCalledTimes(1)
    expect(store.getRecord('c1')?.litres).toBe(12)
    expect(store.offlineLocal).toBe(false)
  })

  it("a server error shows the error together with the phone's data", async () => {
    await markPulled()
    await db.milkRecords.put(row('c1', 10))
    api.get.mockRejectedValue(
      Object.assign(new Error('boom'), { response: { status: 500, data: {} } })
    )

    await store.fetchSession(DATE, 'morning')

    expect(store.error).toBe('errors.server')
    expect(store.offlineLocal).toBe(false)
    expect(store.getRecord('c1')?.litres).toBe(10)
  })

  it('a session older than the kept history is read-only until the server answers', async () => {
    await markPulled()
    await db.syncMeta.put({
      key: 'pullWindows',
      value: { milkRecords: { column: 'recording_date', from: '2026-09-01' } },
    })
    await db.milkRecords.put(row('c1', 10, { recording_date: '2026-08-01' }))
    const answer = defer()
    serverReads({ '2026-08-01': answer })

    const done = store.fetchSession('2026-08-01', 'morning')
    await vi.advanceTimersByTimeAsync(50)
    // The phone's rows are not shown (they may be only some of that day's)
    expect(store.loading).toBe(true)
    expect(store.getRecord('c1')).toBeNull()

    answer.resolve({
      data: [
        row('c1', 10, { recording_date: '2026-08-01' }),
        row('c2', 7, { recording_date: '2026-08-01' }),
      ],
    })
    await done
    expect(store.offlineUnavailable).toBe(false)
    expect(store.getRecord('c2')?.litres).toBe(7)
    // Older than the window: not cached, the next pull would prune it
    expect(await db.milkRecords.get('rec-c2')).toBeUndefined()
  })

  it('an old session with no answer stays read-only with the explanation', async () => {
    await markPulled()
    await db.syncMeta.put({
      key: 'pullWindows',
      value: { milkRecords: { column: 'recording_date', from: '2026-09-01' } },
    })
    connection.value = 'offline'

    await store.fetchSession('2026-08-01', 'morning')

    expect(store.offlineUnavailable).toBe(true)
    expect(store.error).toBe('errors.milkOfflineTooOld')
    expect(api.get).not.toHaveBeenCalled()
  })

  it('reloading the session on screen keeps records, drafts and statuses, with no spinner', async () => {
    await markPulled()
    await db.milkRecords.put(row('c1', 10))
    api.get.mockResolvedValue({ data: [row('c1', 10)] })
    await store.fetchSession(DATE, 'morning')
    store.autoSave('c2', { sampleNumber: 'ab1' }, ctx()) // a draft: no litres yet
    expect(store.getStatus('c2')).toBe('idle')

    const answer = defer()
    serverReads({ [DATE]: answer })
    const done = store.fetchSession(DATE, 'morning')
    await vi.advanceTimersByTimeAsync(50)
    expect(store.loading).toBe(false)
    expect(store.getRecord('c1')?.litres).toBe(10)
    expect(store.getRecord('c2')?.sample_number).toBe('AB1')

    answer.resolve({ data: [row('c1', 10)] })
    await done
    expect(store.getRecord('c2')?.sample_number).toBe('AB1')
  })
})

describe('milk session: a late server answer never overwrites the phone', () => {
  it("a value typed before the answer survives it; another phone's cow is added", async () => {
    await markPulled()
    await db.milkRecords.put(row('c1', 10))
    const answer = defer()
    serverReads({ [DATE]: answer })
    const done = store.fetchSession(DATE, 'morning')
    await vi.waitFor(() => expect(store.getRecord('c1')).toBeTruthy())
    await vi.advanceTimersByTimeAsync(10)

    store.autoSave('c1', { litres: 12 }, ctx()) // debounce still waiting
    answer.resolve({ data: [row('c1', 10), row('c2', 8)] })
    await done

    expect(store.getRecord('c1')?.litres).toBe(12)
    expect(store.getRecord('c2')?.litres).toBe(8)
    expect((await db.milkRecords.get('rec-c2'))?.litres).toBe(8)
  })

  it('a change still queued survives the answer (screen and IndexedDB)', async () => {
    await markPulled()
    await db.milkRecords.put(row('c1', 11))
    await enqueue('milkRecords', 'update', 'rec-c1', { litres: 11 })
    api.get.mockResolvedValue({ data: [row('c1', 10)] })

    await store.fetchSession(DATE, 'morning')

    expect(store.getRecord('c1')?.litres).toBe(11)
    expect((await db.milkRecords.get('rec-c1'))?.litres).toBe(11)
  })

  it('a change queued and pushed while the request was out survives the older answer', async () => {
    await markPulled()
    await db.milkRecords.put(row('c1', 11))
    await enqueue('milkRecords', 'update', 'rec-c1', { litres: 11 })
    const answer = defer()
    serverReads({ [DATE]: answer })
    const done = store.fetchSession(DATE, 'morning')
    await vi.waitFor(() => expect(store.getRecord('c1')).toBeTruthy())
    await vi.advanceTimersByTimeAsync(10)

    // The push lands: the entry is gone and the stored row is the server's newer copy
    await db.syncQueue.clear()
    await db.milkRecords.put(row('c1', 11, { updated_at: NEWER }))
    answer.resolve({ data: [row('c1', 10)] }) // read before the push
    await done

    expect(store.getRecord('c1')?.litres).toBe(11)
    expect((await db.milkRecords.get('rec-c1'))?.litres).toBe(11)
  })

  it('a value saved by REST while the request was out survives (screen and IndexedDB)', async () => {
    await markPulled()
    await db.milkRecords.put(row('c1', 10))
    const answer = defer()
    serverReads({ [DATE]: answer })
    const done = store.fetchSession(DATE, 'morning')
    await vi.waitFor(() => expect(store.getRecord('c1')).toBeTruthy())
    await vi.advanceTimersByTimeAsync(10)

    api.put.mockResolvedValue({ data: row('c1', 12, { updated_at: NEWER }) })
    store.autoSave('c1', { litres: 12 }, ctx())
    await vi.advanceTimersByTimeAsync(1600) // the debounce fires, the save completes
    await vi.waitFor(() => expect(store.getStatus('c1')).toBe('saved'))
    answer.resolve({ data: [row('c1', 10)] }) // older than the save
    await done

    expect(store.getRecord('c1')?.litres).toBe(12)
    expect((await db.milkRecords.get('rec-c1'))?.litres).toBe(12)
  })

  it('a record removed while the request was out does not come back', async () => {
    await markPulled()
    await db.milkRecords.put(row('c1', 10))
    const answer = defer()
    serverReads({ [DATE]: answer })
    const done = store.fetchSession(DATE, 'morning')
    await vi.waitFor(() => expect(store.getRecord('c1')).toBeTruthy())
    await vi.advanceTimersByTimeAsync(10)

    api.delete.mockResolvedValue({ data: {} })
    await store.removeRecord('c1')
    answer.resolve({ data: [row('c1', 10)] })
    await done

    expect(store.getRecord('c1')).toBeNull()
    expect(await db.milkRecords.get('rec-c1')).toBeUndefined()
  })

  it('an empty answer never wipes protected rows; a row deleted elsewhere does go', async () => {
    await markPulled()
    await db.milkRecords.bulkPut([row('c1', 10), row('c2', 8)])
    const answer = defer()
    serverReads({ [DATE]: answer })
    const done = store.fetchSession(DATE, 'morning')
    await vi.waitFor(() => expect(store.getRecord('c1')).toBeTruthy())
    await vi.advanceTimersByTimeAsync(10)

    store.autoSave('c1', { litres: 12 }, ctx())
    answer.resolve({ data: [] })
    await done

    expect(store.getRecord('c1')?.litres).toBe(12)
    expect(store.getRecord('c2')).toBeNull() // deleted on another phone
    expect(await db.milkRecords.get('rec-c2')).toBeUndefined()
  })

  it('a typed sample number for a cow the server has a record for becomes an update of it', async () => {
    await markPulled()
    const answer = defer()
    serverReads({ [DATE]: answer })
    const done = store.fetchSession(DATE, 'morning')
    await vi.advanceTimersByTimeAsync(10)

    store.autoSave('c1', { sampleNumber: 'ab1' }, ctx()) // a draft: litres missing
    api.put.mockResolvedValue({ data: row('c1', 9, { sample_number: 'AB1', updated_at: NEWER }) })
    answer.resolve({ data: [row('c1', 9, { id: 'other-phone-id' })] })
    await done

    expect(store.getRecord('c1')).toMatchObject({
      id: 'other-phone-id',
      litres: 9,
      sample_number: 'AB1',
    })
    await vi.advanceTimersByTimeAsync(1600)
    await vi.waitFor(() => expect(api.put).toHaveBeenCalled())
    expect(api.put.mock.calls[0][0]).toBe('/milk-records/other-phone-id')
    expect(api.put.mock.calls[0][1]).toEqual({ sample_number: 'AB1' })
    expect(api.post).not.toHaveBeenCalled()
  })
})

describe('milk session: switching with a save that hangs', () => {
  it('shows the new session at once; A → B → A shows the unsaved record under the same id', async () => {
    await markPulled()
    await db.milkRecords.put(row('c2', 8, { recording_date: OTHER }))
    serverReads({})
    api.post.mockReturnValue(defer().promise) // the save hangs

    void store.fetchSession(DATE, 'morning')
    await vi.advanceTimersByTimeAsync(10)
    store.autoSave('c1', { litres: 5 }, ctx())
    const typedId = store.getRecord('c1').id

    void store.fetchSession(OTHER, 'morning') // flushes the save, does not wait for it
    await vi.waitFor(() => expect(store.getRecord('c2')?.litres).toBe(8))
    expect(store.loading).toBe(false)
    expect(store.getRecord('c1')).toBeNull()

    void store.fetchSession(DATE, 'morning')
    await vi.waitFor(() => expect(store.getRecord('c1')?.litres).toBe(5))
    expect(store.getRecord('c1').id).toBe(typedId)
    expect(api.post.mock.calls[0][1].id).toBe(typedId)
  })

  it('a delete still in flight stays hidden when the session is shown again', async () => {
    await markPulled()
    await db.milkRecords.put(row('c1', 10))
    serverReads({})
    api.delete.mockReturnValue(defer().promise)

    void store.fetchSession(DATE, 'morning')
    await vi.waitFor(() => expect(store.getRecord('c1')).toBeTruthy())
    void store.removeRecord('c1')
    void store.fetchSession(OTHER, 'morning')
    await vi.advanceTimersByTimeAsync(10)
    void store.fetchSession(DATE, 'morning')
    await vi.waitFor(() => expect(store.currentDate).toBe(DATE))
    await vi.advanceTimersByTimeAsync(50)

    expect(store.getRecord('c1')).toBeNull()
  })

  it('a save that fails after the user left does not mark the session shown now', async () => {
    await markPulled()
    await db.milkRecords.put(row('c1', 8, { recording_date: OTHER }))
    serverReads({})
    const post = defer()
    api.post.mockReturnValue(post.promise)

    void store.fetchSession(DATE, 'morning')
    await vi.advanceTimersByTimeAsync(10)
    store.autoSave('c1', { litres: 5 }, ctx())
    void store.fetchSession(OTHER, 'morning')
    await vi.waitFor(() => expect(store.getRecord('c1')?.litres).toBe(8))

    post.reject(Object.assign(new Error('bad'), { response: { status: 500, data: {} } }))
    await vi.advanceTimersByTimeAsync(50)

    expect(store.getStatus('c1')).not.toBe('error')
    expect(store.getRecord('c1')?.litres).toBe(8)
    // The failure is not swallowed: the error is still reported
    expect(store.error).toBe('errors.server')
  })

  it('an answer for a session the user already left is dropped', async () => {
    await markPulled()
    const a = defer()
    const b = defer()
    serverReads({ [DATE]: a, [OTHER]: b })

    const first = store.fetchSession(DATE, 'morning')
    await vi.advanceTimersByTimeAsync(10)
    const second = store.fetchSession(OTHER, 'morning')
    await vi.advanceTimersByTimeAsync(10)

    a.resolve({ data: [row('c1', 10)] })
    await first
    expect(store.getRecord('c1')).toBeNull()

    b.resolve({ data: [row('c2', 7, { recording_date: OTHER })] })
    await second
    expect(store.getRecord('c2')?.litres).toBe(7)
  })
})
