import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useMilkRecordsStore } from '../stores/milkRecords'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'

const api = _api as unknown as MockedApi

vi.mock('../services/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
  },
}))

vi.mock('../db/indexedDB', () => ({
  default: {
    milkRecords: {
      bulkPut: vi.fn().mockResolvedValue(undefined),
      get: vi.fn().mockResolvedValue(undefined),
      put: vi.fn().mockResolvedValue(undefined),
      where: vi.fn(() => ({
        equals: vi.fn(() => ({
          and: vi.fn(() => ({ toArray: vi.fn().mockResolvedValue([]) })),
        })),
        toArray: vi.fn().mockResolvedValue([]),
      })),
    },
  },
}))

vi.mock('../services/syncManager', async () => ({
  isOnline: (await import('vue')).ref(true),
  enqueue: vi.fn().mockResolvedValue(undefined),
  hasPending: vi.fn().mockResolvedValue(false),
  isOfflineError: vi.fn().mockReturnValue(false),
  markCached: (rows: object[]) => rows.map((r) => ({ ...r, _cachedAt: 'marked' })),
  cacheServerRows: vi.fn().mockResolvedValue(undefined),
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

      store.autoSave('cow-1', 12.5, 'morning', '2026-02-22')
      expect(store.getStatus('cow-1')).toBe('saving')
    })

    it('POSTs a new record after debounce when no existing record', async () => {
      api.get.mockResolvedValue({ data: [] })
      api.post.mockResolvedValue({ data: RECORD })

      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      store.autoSave('cow-1', 12.5, 'morning', '2026-02-22')
      await vi.runAllTimersAsync()

      expect(api.post).toHaveBeenCalledWith(
        '/milk-records',
        expect.objectContaining({
          animal_id: 'cow-1',
          session: 'morning',
          recording_date: '2026-02-22',
          litres: 12.5,
        })
      )
      expect(store.getRecord('cow-1')).toEqual(RECORD)
      expect(store.getStatus('cow-1')).toBe('saved')
    })

    it('PUTs an existing record after debounce', async () => {
      api.get.mockResolvedValue({ data: [RECORD] })
      api.put.mockResolvedValue({ data: { ...RECORD, litres: 15 } })

      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      store.autoSave('cow-1', 15, 'morning', '2026-02-22')
      await vi.runAllTimersAsync()

      expect(api.put).toHaveBeenCalledWith(
        '/milk-records/rec-1',
        expect.objectContaining({ litres: 15 })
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

      store.autoSave('cow-1', 15, 'morning', '2026-02-22')
      await vi.runAllTimersAsync()

      expect(enqueue).toHaveBeenCalledWith(
        'milkRecords',
        'update',
        'rec-1',
        expect.objectContaining({ litres: 15 }),
        { baseUpdatedAt: '2026-02-22T06:00:00.000Z' }
      )
      expect(db.milkRecords.put).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: 'rec-1', tag_number: 'T-001', litres: 15 })
      )
    })

    it('a saved record is stored marked as cached by this screen', async () => {
      const db = (await import('../db/indexedDB')).default
      api.get.mockResolvedValue({ data: [RECORD] })
      api.put.mockResolvedValue({ data: { ...RECORD, litres: 15 } })

      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')
      store.autoSave('cow-1', 15, 'morning', '2026-02-22')
      await vi.runAllTimersAsync()

      expect(db.milkRecords.put).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: 'rec-1', litres: 15, _cachedAt: 'marked' })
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
      store.autoSave('cow-1', 12, 'morning', '2025-08-01')
      await vi.runAllTimersAsync()
      expect(store.getStatus('cow-1')).toBe('error')
      expect(api.post).not.toHaveBeenCalled()
    })

    it('a server error (not offline) on an old session does not make it read-only', async () => {
      const { offlineWindowFrom } = await import('../services/syncManager')
      vi.mocked(offlineWindowFrom).mockResolvedValue('2025-11-24')
      api.get.mockRejectedValue(Object.assign(new Error('Server'), { response: { status: 500 } }))

      const store = useMilkRecordsStore()
      await store.fetchSession('2025-08-01', 'morning')

      expect(store.offlineUnavailable).toBe(false)
      vi.mocked(offlineWindowFrom).mockResolvedValue(null)
    })

    it('reloads a read-only session from the server once back online', async () => {
      const sm = await import('../services/syncManager')
      vi.mocked(sm.offlineWindowFrom).mockResolvedValueOnce('2025-11-24')
      vi.mocked(sm.isOfflineError).mockReturnValue(true)
      api.get.mockRejectedValueOnce(new Error('Network Error'))
      ;(sm.isOnline as any).value = false

      const store = useMilkRecordsStore()
      await store.fetchSession('2025-08-01', 'morning')
      expect(store.offlineUnavailable).toBe(true)

      // Persistent: stores left by earlier tests also refetch on the same online flag
      api.get.mockResolvedValue({ data: [{ ...RECORD, recording_date: '2025-08-01' }] })
      ;(sm.isOnline as any).value = true
      await vi.runAllTimersAsync()

      expect(store.offlineUnavailable).toBe(false)
      expect(store.getRecord('cow-1')).toMatchObject({ id: 'rec-1' })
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

      store.autoSave('cow-1', 1, 'morning', '2026-02-22')
      store.autoSave('cow-1', 2, 'morning', '2026-02-22')
      store.autoSave('cow-1', 3, 'morning', '2026-02-22')
      await vi.runAllTimersAsync()

      expect(api.post).toHaveBeenCalledTimes(1)
      expect(api.post).toHaveBeenCalledWith('/milk-records', expect.objectContaining({ litres: 3 }))
    })

    it('sets error status on 409 conflict', async () => {
      api.get.mockResolvedValue({ data: [] })
      const conflictError = Object.assign(new Error('Conflict'), {
        response: { status: 409, data: { recorded_by_name: 'Sipho' } },
      })
      api.post.mockRejectedValue(conflictError)

      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      store.autoSave('cow-1', 12.5, 'morning', '2026-02-22')
      await vi.runAllTimersAsync()

      expect(store.getStatus('cow-1')).toBe('error')
    })

    it('sets syncStatus to error on unrecoverable failure', async () => {
      api.get.mockResolvedValue({ data: [] })
      api.post.mockRejectedValue(new Error('Server error'))

      const store = useMilkRecordsStore()
      await store.fetchSession('2026-02-22', 'morning')

      store.autoSave('cow-1', 12.5, 'morning', '2026-02-22')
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
      store.autoSave('cow-1', 12.5, 'morning', '2026-02-22')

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
        })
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

  describe('getStatus', () => {
    it('returns idle for an untouched cow', () => {
      const store = useMilkRecordsStore()
      expect(store.getStatus('cow-1')).toBe('idle')
    })

    it('reflects syncStatus after autoSave is called', () => {
      const store = useMilkRecordsStore()
      store.currentSession = 'morning'
      store.currentDate = '2026-02-22'

      store.autoSave('cow-1', 5, 'morning', '2026-02-22')
      expect(store.getStatus('cow-1')).toBe('saving')
    })
  })

  // ─── fetchCowHistory ──────────────────────────────────────────────────────

  describe('fetchCowHistory', () => {
    it('fetches all records for a cow', async () => {
      api.get.mockResolvedValue({ data: [RECORD] })

      const store = useMilkRecordsStore()
      const result = await store.fetchCowHistory('cow-1')

      expect(api.get).toHaveBeenCalledWith('/milk-records', { params: { animal_id: 'cow-1' } })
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
