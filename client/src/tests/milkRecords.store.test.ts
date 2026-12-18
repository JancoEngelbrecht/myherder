import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useMilkRecordsStore } from '../stores/milkRecords'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'

/** Saves get the 8 s write limit (and a cancel signal) from writeThrough. */
const WRITE_CONFIG = expect.objectContaining({ timeout: 8000 })

const api = _api as unknown as MockedApi

vi.mock('../services/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  },
}))

vi.mock('../db/indexedDB', () => ({
  default: {
    // Pulled once: an empty session on this phone is a valid answer
    syncMeta: { get: vi.fn().mockResolvedValue(undefined) },
    syncQueue: {
      where: vi.fn(() => ({ equals: vi.fn(() => ({ count: vi.fn().mockResolvedValue(0) })) })),
    },
    transaction: vi.fn(async (_mode: string, ..._rest: any[]) => {
      const fn = _rest[_rest.length - 1]
      return fn()
    }),
    milkRecords: {
      bulkPut: vi.fn().mockResolvedValue(undefined),
      get: vi.fn().mockResolvedValue(undefined),
      put: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
      where: vi.fn(() => ({
        equals: vi.fn(() => ({
          and: vi.fn(() => ({ toArray: vi.fn().mockResolvedValue([]) })),
        })),
        toArray: vi.fn().mockResolvedValue([]),
      })),
    },
  },
}))

vi.mock('../services/syncManager', () => ({
  connection: { value: 'online' },
  WRITE_TIMEOUT_MS: 8000,
  noteUnreachable: vi.fn(),
  enqueue: vi.fn().mockResolvedValue(undefined),
  hasPending: vi.fn().mockResolvedValue(false),
  isOfflineError: vi.fn().mockReturnValue(false),
  cacheServerRows: vi.fn().mockResolvedValue(undefined),
  queuedChanges: vi.fn().mockResolvedValue({ ids: new Set(), deleted: new Set() }),
  offlineWindowFrom: vi.fn().mockResolvedValue(null),
}))

const RECORD = {
  id: 'rec-1',
  animal_id: 'cow-1',
  session: 'morning',
  recording_date: '2026-02-22',
  litres: 12.5,
  milk_discarded: false,
  discard_reason: null,
  tag_number: 'T-001',
  animal_name: 'Bessie',
}

describe('useMilkRecordsStore', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
  })

  afterEach(async () => {
    vi.useRealTimers()
    api.get.mockReset()
    const { isOfflineError } = await import('../services/syncManager')
    vi.mocked(isOfflineError).mockReturnValue(false)
  })

  // ─── fetchSession ─────────────────────────────────────────────────────────

  describe('fetchSession', () => {
    it('fetches records for a session and populates the records map', async () => {
      api.get.mockResolvedValue({ data: [RECORD] })

      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      expect(api.get).toHaveBeenCalledWith('/milk-records', {
        params: { date: '2026-02-22', session: 'morning' },
        timeout: 8000,
      })
      expect(store.getRecord('cow-1')).toEqual(RECORD)
      expect(store.currentDate).toBe('2026-02-22')
      expect(store.currentSession).toBe('morning')
    })

    it('clears stale records before loading new session', async () => {
      api.get.mockResolvedValueOnce({ data: [RECORD] })
      api.get.mockResolvedValueOnce({ data: [] })

      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')
      expect(store.getRecord('cow-1')).not.toBeNull()

      await store.fetchSession('2026-02-22', 'afternoon')
      expect(store.getRecord('cow-1')).toBeNull()
    })

    it('falls back to IndexedDB on network error and sets error', async () => {
      const localRecord = { ...RECORD, id: 'local-1' }
      api.get.mockRejectedValue(new Error('Network error'))

      const { default: db } = await import('../db/indexedDB')
      ;(db.milkRecords.where as any).mockReturnValue({
        equals: vi.fn(() => ({
          and: vi.fn(() => ({ toArray: vi.fn().mockResolvedValue([localRecord]) })),
        })),
      })

      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      expect(store.getRecord('cow-1')).toEqual(localRecord)
      expect(store.error).not.toBeNull()
    })

    it('sets loading true during fetch, false after', async () => {
      let resolve
      api.get.mockReturnValue(
        new Promise((r) => {
          resolve = () => r({ data: [] })
        })
      )

      const store = useMilkRecordsStore()
      const p = store.fetchSession('2026-02-22', 'morning')
      expect(store.loading).toBe(true)

      resolve()
      await p
      expect(store.loading).toBe(false)
    })
  })

  // ─── autoSave / _persist ──────────────────────────────────────────────────

  describe('autoSave', () => {
    it('sets syncStatus to saving immediately', () => {
      api.post.mockResolvedValue({ data: RECORD })

      const store = useMilkRecordsStore()
      store.currentSession = 'morning'
      store.currentDate = '2026-02-22'

      store.autoSave('cow-1', { litres: 12.5 }, { session: 'morning', date: '2026-02-22' })
      expect(store.getStatus('cow-1')).toBe('saving')
    })

    it('POSTs a new record after debounce when no existing record', async () => {
      api.get.mockResolvedValue({ data: [] })
      api.post.mockResolvedValue({ data: RECORD })

      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      store.autoSave('cow-1', { litres: 12.5 }, { session: 'morning', date: '2026-02-22' })
      await vi.runAllTimersAsync()

      expect(api.post).toHaveBeenCalledWith(
        '/milk-records',
        expect.objectContaining({
          animal_id: 'cow-1',
          session: 'morning',
          recording_date: '2026-02-22',
          litres: 12.5,
        }),
        WRITE_CONFIG
      )
      expect(store.getRecord('cow-1')).toEqual(RECORD)
      expect(store.getStatus('cow-1')).toBe('saved')
    })

    it('PUTs an existing record after debounce', async () => {
      api.get.mockResolvedValue({ data: [RECORD] })
      api.put.mockResolvedValue({ data: { ...RECORD, litres: 15 } })

      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      store.autoSave('cow-1', { litres: 15 }, { session: 'morning', date: '2026-02-22' })
      await vi.runAllTimersAsync()

      expect(api.put).toHaveBeenCalledWith(
        '/milk-records/rec-1',
        expect.objectContaining({ litres: 15 }),
        WRITE_CONFIG
      )
      expect(store.getRecord('cow-1').litres).toBe(15)
      expect(store.getStatus('cow-1')).toBe('saved')
    })

    it('offline edit of a record pruned from IndexedDB keeps its clash base', async () => {
      const { enqueue, isOfflineError } = await import('../services/syncManager')
      const db = (await import('../db/indexedDB')).default
      const loaded = { ...RECORD, updated_at: '2026-02-22T06:00:00.000Z' }
      api.get.mockResolvedValue({ data: [loaded] })
      // Local copy pruned (older than the sync window); the network is down
      api.put.mockRejectedValue(new Error('Network Error'))
      vi.mocked(isOfflineError).mockReturnValue(true)

      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      store.autoSave('cow-1', { litres: 15 }, { session: 'morning', date: '2026-02-22' })
      await vi.runAllTimersAsync()

      expect(enqueue).toHaveBeenCalledWith(
        'milkRecords',
        'update',
        'rec-1',
        expect.objectContaining({ litres: 15 }),
        // The request was sent and got no answer: the server may have it
        { baseUpdatedAt: '2026-02-22T06:00:00.000Z', sent: true }
      )
      expect(db.milkRecords.put).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: 'rec-1', tag_number: 'T-001', litres: 15 })
      )
    })

    it('offline, a session older than the kept history refuses entries', async () => {
      const { offlineWindowFrom, isOfflineError } = await import('../services/syncManager')
      const db = (await import('../db/indexedDB')).default
      // Nothing for this date on the phone (pruned)
      // One cow's row is on the phone (cached from its history) — still read-only
      vi.mocked(db.milkRecords.where).mockReturnValueOnce({
        equals: () => ({
          and: () => ({ toArray: async () => [{ ...RECORD, recording_date: '2025-08-01' }] }),
        }),
      } as any)
      vi.mocked(offlineWindowFrom).mockResolvedValueOnce('2025-11-24')
      vi.mocked(isOfflineError).mockReturnValue(true)
      api.get.mockRejectedValue(new Error('Network Error'))

      const store = useMilkRecordsStore()
      await store.fetchSession('2025-08-01', 'morning')

      expect(store.offlineUnavailable).toBe(true)
      expect(store.error).toBe('errors.milkOfflineTooOld')
      store.autoSave('cow-1', { litres: 12 }, { session: 'morning', date: '2025-08-01' })
      await vi.runAllTimersAsync()
      expect(store.getStatus('cow-1')).toBe('error')
      expect(api.post).not.toHaveBeenCalled()
    })

    it('any failed server read makes an old session read-only (e.g. a 503)', async () => {
      const { offlineWindowFrom } = await import('../services/syncManager')
      vi.mocked(offlineWindowFrom).mockResolvedValueOnce('2025-11-24')
      api.get.mockRejectedValue(
        Object.assign(new Error('Unavailable'), { response: { status: 503 } })
      )

      const store = useMilkRecordsStore()
      await store.fetchSession('2025-08-01', 'morning')

      expect(store.offlineUnavailable).toBe(true)
    })

    it('a failed read of a session the user already left does not lock the current one', async () => {
      const { offlineWindowFrom } = await import('../services/syncManager')
      let releaseWindow: (v: string) => void = () => {}
      vi.mocked(offlineWindowFrom).mockReturnValueOnce(
        new Promise((resolve) => (releaseWindow = resolve))
      )
      // Only the old session's read fails
      api.get.mockImplementation(async (_url: string, config: any) => {
        if (config?.params?.date === '2025-08-01') throw new Error('Network Error')
        return { data: [] }
      })

      const store = useMilkRecordsStore()
      const oldFetch = store.fetchSession('2025-08-01', 'morning')
      await vi.advanceTimersByTimeAsync(0)
      await store.fetchSession('2026-02-22', 'morning')
      releaseWindow('2025-11-24')
      await oldFetch

      expect(store.offlineUnavailable).toBe(false)
      expect(store.error).toBeNull()
      expect(store.loading).toBe(false)
    })

    it('an old fetch answering while the next one is still flushing saves is ignored', async () => {
      const store = useMilkRecordsStore()
      // Session A loads slowly
      let answerA: (v: unknown) => void = () => {}
      const slowA = new Promise((resolve) => (answerA = resolve))
      api.get.mockImplementation((_url: string, config: any) =>
        config?.params?.date === '2026-02-21' ? slowA : Promise.resolve({ data: [] })
      )
      const fetchA = store.fetchSession('2026-02-21', 'morning')
      await vi.advanceTimersByTimeAsync(0)
      // A pending save keeps B in flushPending
      let finishSave: (v: unknown) => void = () => {}
      api.post.mockReturnValueOnce(new Promise((resolve) => (finishSave = resolve)))
      store.autoSave('cow-9', { litres: 5 }, { session: 'morning', date: '2026-02-21' })
      const fetchB = store.fetchSession('2026-02-22', 'morning')
      await vi.advanceTimersByTimeAsync(0)

      answerA({ data: [{ ...RECORD, recording_date: '2026-02-21' }] })
      await vi.advanceTimersByTimeAsync(0)
      expect(store.loading).toBe(true)

      finishSave({ data: { ...RECORD, id: 'saved-9', animal_id: 'cow-9' } })
      await Promise.all([fetchA, fetchB])
      expect(store.getRecord('cow-1')).toBeNull()
      expect(store.loading).toBe(false)
    })

    // Phase 23: offline inside the kept history is normal work, not an error
    it('offline inside the kept history shows the local records with a calm notice, no error', async () => {
      const { isOfflineError } = await import('../services/syncManager')
      const db = (await import('../db/indexedDB')).default
      vi.mocked(db.milkRecords.where).mockReturnValueOnce({
        equals: () => ({ and: () => ({ toArray: async () => [RECORD] }) }),
      } as any)
      vi.mocked(isOfflineError).mockReturnValue(true)
      api.get.mockRejectedValue(new Error('Network Error'))

      const store = useMilkRecordsStore()
      await store.fetchSession(RECORD.recording_date, RECORD.session)

      expect(store.error).toBeNull()
      expect(store.offlineLocal).toBe(true)
      expect(store.getRecord(RECORD.animal_id)).toMatchObject({ id: RECORD.id })
    })

    it('a server error (not offline) still shows the error, not the offline notice', async () => {
      api.get.mockRejectedValue(
        Object.assign(new Error('Server'), { response: { status: 500, data: {} } })
      )

      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      expect(store.error).toBe('errors.server')
      expect(store.offlineLocal).toBe(false)
    })

    it('a successful read clears the offline notice', async () => {
      const { isOfflineError } = await import('../services/syncManager')
      vi.mocked(isOfflineError).mockReturnValue(true)
      api.get.mockRejectedValueOnce(new Error('Network Error'))
      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')
      expect(store.offlineLocal).toBe(true)

      api.get.mockResolvedValueOnce({ data: [] })
      await store.fetchSession('2026-02-22', 'morning')
      expect(store.offlineLocal).toBe(false)
    })

    it('offline, a session inside the kept history still records', async () => {
      const { offlineWindowFrom } = await import('../services/syncManager')
      vi.mocked(offlineWindowFrom).mockResolvedValueOnce('2025-11-24')
      api.get.mockRejectedValue(new Error('Network Error'))

      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      expect(store.offlineUnavailable).toBe(false)
    })

    it('debounces — only one API call when typed rapidly', async () => {
      api.get.mockResolvedValue({ data: [] })
      api.post.mockResolvedValue({ data: RECORD })

      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      store.autoSave('cow-1', { litres: 1 }, { session: 'morning', date: '2026-02-22' })
      store.autoSave('cow-1', { litres: 2 }, { session: 'morning', date: '2026-02-22' })
      store.autoSave('cow-1', { litres: 3 }, { session: 'morning', date: '2026-02-22' })
      await vi.runAllTimersAsync()

      expect(api.post).toHaveBeenCalledTimes(1)
      expect(api.post).toHaveBeenCalledWith(
        '/milk-records',
        expect.objectContaining({ litres: 3 }),
        WRITE_CONFIG
      )
    })

    it('sets error status on 409 conflict', async () => {
      api.get.mockResolvedValue({ data: [] })
      const conflictError = Object.assign(new Error('Conflict'), {
        response: { status: 409, data: { recorded_by_name: 'Sipho' } },
      })
      api.post.mockRejectedValue(conflictError)

      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      store.autoSave('cow-1', { litres: 12.5 }, { session: 'morning', date: '2026-02-22' })
      await vi.runAllTimersAsync()

      expect(store.getStatus('cow-1')).toBe('error')
    })

    it('after a 409, edits go to the existing record instead of re-creating', async () => {
      const serverRow = { ...RECORD, id: 'server-rec', litres: 9, recorded_by: 'u-2' }
      api.get.mockImplementation(async (url: string) =>
        url === '/milk-records/server-rec' ? { data: serverRow } : { data: [] }
      )
      api.post.mockRejectedValue(
        Object.assign(new Error('Conflict'), {
          response: { status: 409, data: { id: 'server-rec', recorded_by_name: 'Sipho' } },
        })
      )
      api.put.mockResolvedValue({ data: { ...serverRow, litres: 11 } })

      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      store.autoSave('cow-1', { litres: 12.5 }, { session: 'morning', date: '2026-02-22' })
      await vi.runAllTimersAsync()

      expect(store.getStatus('cow-1')).toBe('error')
      expect(store.getRecord('cow-1')).toMatchObject({ id: 'server-rec', litres: 9 })

      store.autoSave('cow-1', { sampleNumber: 'b7' }, { session: 'morning', date: '2026-02-22' })
      await vi.runAllTimersAsync()

      expect(api.post).toHaveBeenCalledTimes(1)
      expect(api.put).toHaveBeenCalledWith(
        '/milk-records/server-rec',
        { sample_number: 'B7' },
        WRITE_CONFIG
      )
      expect(store.getStatus('cow-1')).toBe('saved')
    })

    it('after a 409, a save typed during the failed create is dropped, not re-sent', async () => {
      api.get.mockImplementation(async (url: string) =>
        url === '/milk-records/server-rec'
          ? { data: { ...RECORD, id: 'server-rec', litres: 9 } }
          : { data: [] }
      )
      let rejectPost!: (e: unknown) => void
      api.post.mockReturnValue(new Promise((_, reject) => (rejectPost = reject)))

      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      store.autoSave('cow-1', { litres: 12 }, { session: 'morning', date: '2026-02-22' })
      await vi.advanceTimersByTimeAsync(1500) // create in flight
      store.autoSave('cow-1', { litres: 13 }, { session: 'morning', date: '2026-02-22' })
      await vi.advanceTimersByTimeAsync(1500) // second save waits behind the create

      rejectPost(
        Object.assign(new Error('Conflict'), {
          response: { status: 409, data: { id: 'server-rec' } },
        })
      )
      await vi.runAllTimersAsync()

      expect(api.post).toHaveBeenCalledTimes(1)
      expect(api.put).not.toHaveBeenCalled()
      expect(store.getRecord('cow-1')).toMatchObject({ id: 'server-rec', litres: 9 })
    })

    it('hasUnsaved: from typing until stored, and while a refusal shows; wouldLose: only lost values', async () => {
      const ctx = { session: 'morning', date: '2026-02-22' }
      api.get.mockResolvedValue({ data: [] })
      api.post.mockResolvedValueOnce({ data: RECORD })
      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')
      expect(store.hasUnsaved()).toBe(false)

      store.autoSave('cow-1', { litres: 12 }, ctx)
      expect(store.hasUnsaved()).toBe(true)
      await vi.runAllTimersAsync()
      expect(store.hasUnsaved()).toBe(false)

      // Another worker's record won: nothing to lose, but the worker must see it
      api.post.mockRejectedValueOnce(
        Object.assign(new Error('Conflict'), { response: { status: 409, data: {} } })
      )
      store.autoSave('cow-2', { litres: 9 }, ctx)
      await vi.runAllTimersAsync()
      expect(store.hasUnsaved()).toBe(true)
      expect(store.wouldLose()).toBe(false)

      api.post.mockRejectedValueOnce(
        Object.assign(new Error('Bad'), { response: { status: 400, data: { error: 'no' } } })
      )
      store.autoSave('cow-3', { litres: 7 }, ctx)
      await vi.runAllTimersAsync()
      expect(store.wouldLose()).toBe(true)
    })

    it('hasUnsaved: a sample number still without litres', async () => {
      api.get.mockResolvedValue({ data: [] })
      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')
      store.autoSave('cow-1', { sampleNumber: 'B7' }, { session: 'morning', date: '2026-02-22' })
      expect(store.hasUnsaved()).toBe(true)
      expect(store.wouldLose()).toBe(true)
    })

    it('a queued update without a cached copy does not invent the milking time', async () => {
      const { isOfflineError } = await import('../services/syncManager')
      api.get.mockResolvedValue({ data: [{ ...RECORD, session_time: '05:30' }] })
      api.put.mockRejectedValue(new Error('Network Error'))

      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')
      vi.mocked(isOfflineError).mockReturnValue(true)

      store.autoSave('cow-1', { litres: 14 }, { session: 'morning', date: '2026-02-22' })
      // Neither the phone's cache (db.get → undefined) nor the screen still has the row
      delete store.records['cow-1']
      await vi.runAllTimersAsync()

      const db = (await import('../db/indexedDB')).default
      const stored = vi.mocked(db.milkRecords.put).mock.calls.at(-1)?.[0] as Record<string, any>
      expect(stored).toMatchObject({
        id: 'rec-1',
        animal_id: 'cow-1',
        session: 'morning',
        recording_date: '2026-02-22',
        litres: 14,
      })
      expect(stored).not.toHaveProperty('session_time')
      expect(stored).not.toHaveProperty('captured_at')
    })

    it('sets syncStatus to error on unrecoverable failure', async () => {
      api.get.mockResolvedValue({ data: [] })
      api.post.mockRejectedValue(new Error('Server error'))

      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      store.autoSave('cow-1', { litres: 12.5 }, { session: 'morning', date: '2026-02-22' })
      await vi.runAllTimersAsync()

      expect(store.getStatus('cow-1')).toBe('error')
    })
  })

  // ─── Race condition guard ─────────────────────────────────────────────────

  describe('race condition guard', () => {
    it('flushes pending write before switching session, then debounce is a no-op', async () => {
      api.get.mockResolvedValue({ data: [] })
      api.post.mockResolvedValue({ data: RECORD })

      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      // User types in morning session
      store.autoSave('cow-1', { litres: 12.5 }, { session: 'morning', date: '2026-02-22' })

      // User switches to afternoon BEFORE debounce fires —
      // fetchSession calls flushPending() which persists the morning data immediately
      await store.fetchSession('2026-02-22', 'afternoon')

      // POST was called once by flushPending (morning data saved, not lost)
      expect(api.post).toHaveBeenCalledTimes(1)
      expect(api.post).toHaveBeenCalledWith(
        '/milk-records',
        expect.objectContaining({
          animal_id: 'cow-1',
          session: 'morning',
          recording_date: '2026-02-22',
        }),
        WRITE_CONFIG
      )

      // Debounce timer should have been cleared — no additional calls
      api.post.mockClear()
      await vi.runAllTimersAsync()
      expect(api.post).not.toHaveBeenCalled()

      // Current session is afternoon, so morning record is not in reactive state
      expect(store.getRecord('cow-1')).toBeNull()
    })
  })

  // ─── getRecord / getStatus ────────────────────────────────────────────────

  describe('getRecord', () => {
    it('returns null when no record exists for a cow', () => {
      const store = useMilkRecordsStore()
      expect(store.getRecord('unknown-cow')).toBeNull()
    })

    it('returns the record when it exists', async () => {
      api.get.mockResolvedValue({ data: [RECORD] })
      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')
      expect(store.getRecord('cow-1')).toEqual(RECORD)
    })
  })

  // ─── sample number (Phase 20F) ────────────────────────────────────────────

  describe('autoSave sample number', () => {
    const ctx = { session: 'morning', date: '2026-02-22' }

    it('litres then sample within the debounce → one create with both', async () => {
      api.get.mockResolvedValue({ data: [] })
      api.post.mockImplementation(async (_url, body) => ({ data: body }))
      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      store.autoSave('cow-1', { litres: 12 }, ctx)
      store.autoSave('cow-1', { sampleNumber: ' a-1 ' }, ctx)
      await vi.runAllTimersAsync()

      expect(api.post).toHaveBeenCalledTimes(1)
      expect(api.post).toHaveBeenCalledWith(
        '/milk-records',
        expect.objectContaining({ litres: 12, sample_number: 'A-1' }),
        WRITE_CONFIG
      )
      expect(api.put).not.toHaveBeenCalled()
    })

    it('sample then litres → one create with both', async () => {
      api.get.mockResolvedValue({ data: [] })
      api.post.mockImplementation(async (_url, body) => ({ data: body }))
      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      store.autoSave('cow-1', { sampleNumber: 'B7' }, ctx)
      await vi.runAllTimersAsync()
      store.autoSave('cow-1', { litres: 9 }, ctx)
      await vi.runAllTimersAsync()

      expect(api.post).toHaveBeenCalledTimes(1)
      expect(api.post).toHaveBeenCalledWith(
        '/milk-records',
        expect.objectContaining({ litres: 9, sample_number: 'B7' }),
        WRITE_CONFIG
      )
    })

    it('saves the sample number in capitals, like the screen shows it', async () => {
      api.get.mockResolvedValue({ data: [RECORD] })
      api.put.mockResolvedValue({ data: { ...RECORD, sample_number: 'X-9B' } })
      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      store.autoSave('cow-1', { sampleNumber: 'x-9b' }, ctx)
      expect(store.getRecord('cow-1').sample_number).toBe('X-9B')
      await vi.runAllTimersAsync()

      expect(api.put).toHaveBeenCalledWith(
        '/milk-records/rec-1',
        { sample_number: 'X-9B' },
        WRITE_CONFIG
      )
    })

    it('sample alone on a new record → kept on screen, no write', async () => {
      api.get.mockResolvedValue({ data: [] })
      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      store.autoSave('cow-1', { sampleNumber: 'B7' }, ctx)
      await vi.runAllTimersAsync()

      expect(api.post).not.toHaveBeenCalled()
      expect(api.put).not.toHaveBeenCalled()
      expect(store.getStatus('cow-1')).toBe('idle')
      expect(store.getRecord('cow-1').sample_number).toBe('B7')
      expect(store.getRecord('cow-1').litres).toBeUndefined()
    })

    it('sample change on an existing record → patch with only sample_number', async () => {
      api.get.mockResolvedValue({ data: [RECORD] })
      api.put.mockResolvedValue({ data: { ...RECORD, sample_number: 'C3' } })
      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      store.autoSave('cow-1', { sampleNumber: 'C3' }, ctx)
      await vi.runAllTimersAsync()

      expect(api.put).toHaveBeenCalledWith(
        '/milk-records/rec-1',
        { sample_number: 'C3' },
        WRITE_CONFIG
      )
      expect(store.getRecord('cow-1').sample_number).toBe('C3')
    })

    it('blank sample on an existing record → patch clears it to null', async () => {
      api.get.mockResolvedValue({ data: [{ ...RECORD, sample_number: 'C3' }] })
      api.put.mockResolvedValue({ data: { ...RECORD, sample_number: null } })
      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      store.autoSave('cow-1', { sampleNumber: '   ' }, ctx)
      await vi.runAllTimersAsync()

      expect(api.put).toHaveBeenCalledWith(
        '/milk-records/rec-1',
        { sample_number: null },
        WRITE_CONFIG
      )
    })

    it('litres and sample edited together on an existing record → one patch with both', async () => {
      api.get.mockResolvedValue({ data: [RECORD] })
      api.put.mockImplementation(async (_url, body) => ({ data: { ...RECORD, ...body } }))
      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      store.autoSave('cow-1', { sampleNumber: 'D4' }, ctx)
      store.autoSave('cow-1', { litres: 14 }, ctx)
      await vi.runAllTimersAsync()

      expect(api.put).toHaveBeenCalledTimes(1)
      expect(api.put).toHaveBeenCalledWith(
        '/milk-records/rec-1',
        expect.objectContaining({ litres: 14, sample_number: 'D4' }),
        WRITE_CONFIG
      )
    })

    it('navigating away mid-debounce still saves litres and sample', async () => {
      api.get.mockResolvedValue({ data: [] })
      api.post.mockImplementation(async (_url, body) => ({ data: body }))
      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      store.autoSave('cow-1', { litres: 8 }, ctx)
      store.autoSave('cow-1', { sampleNumber: 'E5' }, ctx)
      await store.fetchSession('2026-02-22', 'afternoon')

      expect(api.post).toHaveBeenCalledWith(
        '/milk-records',
        expect.objectContaining({ litres: 8, sample_number: 'E5', session: 'morning' }),
        WRITE_CONFIG
      )
    })

    it('a write finishing mid-edit never sends its older values back', async () => {
      api.get.mockResolvedValue({ data: [] })
      let finishCreate: (v: any) => void = () => {}
      api.post.mockImplementation(
        (_url, body) => new Promise((resolve) => (finishCreate = () => resolve({ data: body })))
      )
      api.put.mockImplementation(async (_url, body) => ({ data: { ...RECORD, ...body } }))
      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      store.autoSave('cow-1', { litres: 12 }, ctx)
      await vi.advanceTimersByTimeAsync(1500) // create sent, still waiting on the network
      store.autoSave('cow-1', { sampleNumber: 'A7' }, ctx)
      finishCreate(undefined) // server copy has no sample number yet
      await vi.advanceTimersByTimeAsync(0)
      expect(store.getRecord('cow-1').sample_number).toBe('A7')
      expect(store.getStatus('cow-1')).toBe('saving')

      store.autoSave('cow-1', { litres: 12.5 }, ctx)
      await vi.runAllTimersAsync()

      expect(api.put).toHaveBeenCalledTimes(1)
      expect(api.put).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ litres: 12.5, sample_number: 'A7' }),
        WRITE_CONFIG
      )
    })

    it('offline → the queued create carries the sample number', async () => {
      const { enqueue, isOfflineError } = await import('../services/syncManager')
      const db = (await import('../db/indexedDB')).default
      api.get.mockResolvedValue({ data: [] })
      api.post.mockRejectedValue(new Error('Network Error'))
      vi.mocked(isOfflineError).mockReturnValue(true)
      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      store.autoSave('cow-1', { sampleNumber: 'F6' }, ctx)
      store.autoSave('cow-1', { litres: 10 }, ctx)
      await vi.runAllTimersAsync()

      expect(enqueue).toHaveBeenCalledWith(
        'milkRecords',
        'create',
        expect.any(String),
        expect.objectContaining({ litres: 10, sample_number: 'F6' }),
        expect.anything()
      )
      expect(db.milkRecords.put).toHaveBeenLastCalledWith(
        expect.objectContaining({ litres: 10, sample_number: 'F6' })
      )
    })
  })

  // ─── removeRecord / deleteById (Phase 20G) ────────────────────────────────

  describe('removeRecord', () => {
    const ctx = { session: 'morning', date: '2026-02-22' }

    async function loaded(rows: any[] = []) {
      api.get.mockResolvedValue({ data: rows })
      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')
      return store
    }

    it('clear during the debounce of a new record → no write at all', async () => {
      const store = await loaded()
      store.autoSave('cow-1', { litres: 7 }, ctx)
      await store.removeRecord('cow-1')
      await vi.runAllTimersAsync()

      expect(api.post).not.toHaveBeenCalled()
      expect(api.delete).not.toHaveBeenCalled()
      expect(store.getRecord('cow-1')).toBeNull()
    })

    it('clear a saved record → api.delete + Dexie delete; new litres create a new id', async () => {
      const db = (await import('../db/indexedDB')).default
      const store = await loaded([RECORD])
      api.delete.mockResolvedValue({ data: { message: 'ok' } })

      await store.removeRecord('cow-1')

      expect(api.delete).toHaveBeenCalledWith('/milk-records/rec-1', WRITE_CONFIG)
      expect(db.milkRecords.delete).toHaveBeenCalledWith('rec-1')
      expect(store.getRecord('cow-1')).toBeNull()
      expect(store.getStatus('cow-1')).toBe('removed')

      api.post.mockImplementation(async (_url, body) => ({ data: body }))
      store.autoSave('cow-1', { litres: 9 }, ctx)
      await vi.runAllTimersAsync()
      expect(api.post).toHaveBeenCalledTimes(1)
      expect(api.put).not.toHaveBeenCalled()
      const created = api.post.mock.calls[0][1]
      expect(created.id).not.toBe('rec-1')
    })

    it('offline → the delete is queued', async () => {
      const { enqueue, isOfflineError } = await import('../services/syncManager')
      const store = await loaded([RECORD])
      api.delete.mockRejectedValue(new Error('Network Error'))
      vi.mocked(isOfflineError).mockReturnValue(true)

      await store.removeRecord('cow-1')

      expect(enqueue).toHaveBeenCalledWith(
        'milkRecords',
        'delete',
        'rec-1',
        { id: 'rec-1' },
        expect.anything()
      )
      expect(store.getRecord('cow-1')).toBeNull()
    })

    it('create in flight + clear → the delete runs after the create', async () => {
      const store = await loaded()
      const order: string[] = []
      let finishCreate: (v: any) => void = () => {}
      api.post.mockImplementation(
        (_url, body) =>
          new Promise((resolve) => {
            finishCreate = () => {
              order.push('create')
              resolve({ data: body })
            }
          })
      )
      api.delete.mockImplementation(async () => {
        order.push('delete')
        return { data: {} }
      })

      store.autoSave('cow-1', { litres: 4 }, ctx)
      await vi.advanceTimersByTimeAsync(1600) // debounce fires, create in flight
      const id = api.post.mock.calls[0][1].id
      const removing = store.removeRecord('cow-1')
      await vi.advanceTimersByTimeAsync(0)
      expect(api.delete).not.toHaveBeenCalled()

      finishCreate(null)
      await removing

      expect(order).toEqual(['create', 'delete'])
      expect(api.delete).toHaveBeenCalledWith(`/milk-records/${id}`, WRITE_CONFIG)
      expect(store.getRecord('cow-1')).toBeNull()
    })

    it('403 → status error, record kept', async () => {
      const db = (await import('../db/indexedDB')).default
      const store = await loaded([RECORD])
      api.delete.mockRejectedValue({
        response: { status: 403, data: { error: 'Not authorised to delete this record' } },
      })

      await store.removeRecord('cow-1')

      expect(store.getStatus('cow-1')).toBe('error')
      expect(store.getRecord('cow-1')).toEqual(RECORD)
      expect(store.error).toBeTruthy()
      expect(db.milkRecords.delete).not.toHaveBeenCalled()
    })

    it('keeps the sample number as a draft under a new id after clearing', async () => {
      const store = await loaded([{ ...RECORD, sample_number: 'S9' }])
      api.delete.mockResolvedValue({ data: {} })

      await store.removeRecord('cow-1')

      const draft = store.getRecord('cow-1')
      expect(draft.sample_number).toBe('S9')
      expect(draft.litres).toBeUndefined()
      expect(draft.id).not.toBe('rec-1')
      // The draft itself is never written
      await vi.runAllTimersAsync()
      expect(api.post).not.toHaveBeenCalled()
    })

    it('a 404 (already deleted elsewhere) counts as removed', async () => {
      const store = await loaded([RECORD])
      api.delete.mockRejectedValue({ response: { status: 404, data: {} } })
      await store.removeRecord('cow-1')
      expect(store.getStatus('cow-1')).toBe('removed')
      expect(store.getRecord('cow-1')).toBeNull()
    })
  })

  it('a session reload waits for a delete still running (record does not come back)', async () => {
    api.get.mockResolvedValue({ data: [RECORD] })
    const store = useMilkRecordsStore()
    await store.fetchSession('2026-02-22', 'morning')
    let finishDelete: () => void = () => {}
    api.delete.mockImplementation(
      () => new Promise((resolve) => (finishDelete = () => resolve({ data: {} })))
    )
    const removing = store.removeRecord('cow-1')
    await vi.advanceTimersByTimeAsync(0)

    api.get.mockClear()
    const reloading = store.fetchSession('2026-02-22', 'morning')
    await vi.advanceTimersByTimeAsync(0)
    expect(api.get).not.toHaveBeenCalled()

    api.get.mockResolvedValue({ data: [] })
    finishDelete()
    await removing
    await reloading
    expect(api.get).toHaveBeenCalled()
    expect(store.getRecord('cow-1')).toBeNull()
  })

  describe('deleteById', () => {
    it('deletes a history record and drops it from the screen map', async () => {
      const db = (await import('../db/indexedDB')).default
      api.get.mockResolvedValue({ data: [RECORD] })
      api.delete.mockResolvedValue({ data: {} })
      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      await store.deleteById({ id: 'rec-1', animal_id: 'cow-1' })

      expect(api.delete).toHaveBeenCalledWith('/milk-records/rec-1', WRITE_CONFIG)
      expect(db.milkRecords.delete).toHaveBeenCalledWith('rec-1')
      expect(store.getRecord('cow-1')).toBeNull()
    })

    it('throws on a refusal so the screen can say so', async () => {
      api.delete.mockRejectedValue({ response: { status: 403, data: { error: 'no' } } })
      const store = useMilkRecordsStore()
      await expect(store.deleteById({ id: 'rec-9', animal_id: 'cow-9' })).rejects.toBeTruthy()
    })
  })

  describe('getStatus', () => {
    it('returns idle for an untouched cow', () => {
      const store = useMilkRecordsStore()
      expect(store.getStatus('cow-1')).toBe('idle')
    })

    it('reflects syncStatus after autoSave is called', () => {
      const store = useMilkRecordsStore()
      store.currentSession = 'morning'
      store.currentDate = '2026-02-22'

      store.autoSave('cow-1', { litres: 5 }, { session: 'morning', date: '2026-02-22' })
      expect(store.getStatus('cow-1')).toBe('saving')
    })
  })

  // ─── fetchCowHistory ──────────────────────────────────────────────────────

  describe('fetchCowHistory', () => {
    it('fetches all records for a cow', async () => {
      api.get.mockResolvedValue({ data: [RECORD] })

      const store = useMilkRecordsStore()
      const result = await store.fetchCowHistory('cow-1')

      expect(api.get).toHaveBeenCalledWith('/milk-records', {
        params: { animal_id: 'cow-1' },
        timeout: 8000,
      })
      expect(result).toEqual([RECORD])
    })

    it('falls back to IndexedDB on error and sets error', async () => {
      const localRecord = { ...RECORD }
      api.get.mockRejectedValue(new Error('Offline'))

      const { default: db } = await import('../db/indexedDB')
      ;(db.milkRecords.where as any).mockReturnValue({
        equals: vi.fn(() => ({ toArray: vi.fn().mockResolvedValue([localRecord]) })),
        toArray: vi.fn().mockResolvedValue([localRecord]),
      })

      const store = useMilkRecordsStore()
      const result = await store.fetchCowHistory('cow-1')

      expect(store.error).not.toBeNull()
      expect(Array.isArray(result)).toBe(true)
    })
  })
})
