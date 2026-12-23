// Phase 29: the Calf/Use choice in the milk store (plans/usable-milk.md)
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

const CALF_RECORD = { ...RECORD, milk_use: 'calf', milk_discarded: true }
const ctx = { session: 'morning', date: '2026-02-22' }

describe('milk store: Calf or Use', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
  })

  afterEach(async () => {
    vi.useRealTimers()
    api.get.mockReset()
    api.post.mockReset()
    api.put.mockReset()
    const { isOfflineError } = await import('../services/syncManager')
    vi.mocked(isOfflineError).mockReturnValue(false)
  })

  it('a choice before the litres is a draft: nothing is sent until the litres, then one create', async () => {
    api.get.mockResolvedValue({ data: [] })
    api.post.mockImplementation(async (_url, body) => ({ data: body }))
    const store = useMilkRecordsStore()
    await store.fetchSession('2026-02-22', 'morning')

    store.autoSave('cow-1', { milkUse: 'used' }, { ...ctx, milkUse: 'calf' })
    await vi.runAllTimersAsync()
    expect(api.post).not.toHaveBeenCalled()
    expect(store.getStatus('cow-1')).toBe('idle')
    expect(store.getRecord('cow-1')).toMatchObject({ milk_use: 'used', milk_discarded: false })

    // The screen passes the card's choice with the litres
    store.autoSave('cow-1', { litres: 9 }, { ...ctx, milkUse: 'used' })
    await vi.runAllTimersAsync()
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(api.post).toHaveBeenCalledWith(
      '/milk-records',
      expect.objectContaining({ litres: 9, milk_use: 'used', milk_discarded: false }),
      WRITE_CONFIG
    )
  })

  it('calf milk is sent as discarded with no reason', async () => {
    api.get.mockResolvedValue({ data: [] })
    api.post.mockImplementation(async (_url, body) => ({ data: body }))
    const store = useMilkRecordsStore()
    await store.fetchSession('2026-02-22', 'morning')

    store.autoSave('cow-1', { litres: 7 }, { ...ctx, milkUse: 'calf', discarded: true })
    await vi.runAllTimersAsync()
    expect(api.post).toHaveBeenCalledWith(
      '/milk-records',
      expect.objectContaining({ milk_use: 'calf', milk_discarded: true, discard_reason: null }),
      WRITE_CONFIG
    )
  })

  it('a choice on a saved milking sends only milk_use', async () => {
    api.get.mockResolvedValue({ data: [CALF_RECORD] })
    api.put.mockResolvedValue({ data: { ...CALF_RECORD, milk_use: 'used', milk_discarded: false } })
    const store = useMilkRecordsStore()
    await store.fetchSession('2026-02-22', 'morning')

    store.autoSave('cow-1', { milkUse: 'used' }, { ...ctx, milkUse: 'calf' })
    expect(store.getRecord('cow-1')).toMatchObject({ milk_use: 'used', milk_discarded: false })
    await vi.runAllTimersAsync()
    expect(api.put).toHaveBeenCalledWith('/milk-records/rec-1', { milk_use: 'used' }, WRITE_CONFIG)
    expect(store.getStatus('cow-1')).toBe('saved')
  })

  it('a litres edit keeps the choice of the saved milking', async () => {
    api.get.mockResolvedValue({ data: [{ ...RECORD, milk_use: 'used' }] })
    api.put.mockImplementation(async (_url, body) => ({ data: { ...RECORD, ...body } }))
    const store = useMilkRecordsStore()
    await store.fetchSession('2026-02-22', 'morning')

    store.autoSave('cow-1', { litres: 14 }, { ...ctx, milkUse: 'used' })
    await vi.runAllTimersAsync()
    expect(api.put).toHaveBeenCalledWith(
      '/milk-records/rec-1',
      expect.objectContaining({ litres: 14, milk_use: 'used', milk_discarded: false }),
      WRITE_CONFIG
    )
  })

  it('withdrawal wins over a choice pressed before the litres', async () => {
    api.get.mockResolvedValue({ data: [] })
    api.post.mockImplementation(async (_url, body) => ({ data: body }))
    const store = useMilkRecordsStore()
    await store.fetchSession('2026-02-22', 'morning')

    store.autoSave('cow-1', { milkUse: 'used' }, ctx)
    store.autoSave(
      'cow-1',
      { litres: 5 },
      { ...ctx, milkUse: 'withdrawal', discarded: true, discardReason: 'Withdrawal' }
    )
    await vi.runAllTimersAsync()
    expect(api.post).toHaveBeenCalledWith(
      '/milk-records',
      expect.objectContaining({
        milk_use: 'withdrawal',
        milk_discarded: true,
        discard_reason: 'Withdrawal',
      }),
      WRITE_CONFIG
    )
  })

  it('a choice pressed while the litres wait goes with the same create', async () => {
    api.get.mockResolvedValue({ data: [] })
    api.post.mockImplementation(async (_url, body) => ({ data: body }))
    const store = useMilkRecordsStore()
    await store.fetchSession('2026-02-22', 'morning')

    store.autoSave('cow-1', { litres: 9 }, { ...ctx, milkUse: 'calf', discarded: true })
    store.autoSave('cow-1', { milkUse: 'used' }, { ...ctx, milkUse: 'calf' })
    await vi.runAllTimersAsync()
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(api.put).not.toHaveBeenCalled()
    expect(api.post).toHaveBeenCalledWith(
      '/milk-records',
      expect.objectContaining({ litres: 9, milk_use: 'used', milk_discarded: false }),
      WRITE_CONFIG
    )
  })

  it('offline: the choice is queued and the device copy follows it', async () => {
    const { enqueue, isOfflineError } = await import('../services/syncManager')
    const db = (await import('../db/indexedDB')).default
    api.get.mockResolvedValue({ data: [CALF_RECORD] })
    api.put.mockRejectedValue(new Error('Network Error'))
    vi.mocked(isOfflineError).mockReturnValue(true)
    vi.mocked(db.milkRecords.get).mockResolvedValue({ ...CALF_RECORD })
    const store = useMilkRecordsStore()
    await store.fetchSession('2026-02-22', 'morning')

    store.autoSave('cow-1', { milkUse: 'used' }, { ...ctx, milkUse: 'calf' })
    await vi.runAllTimersAsync()
    expect(enqueue).toHaveBeenCalledWith(
      'milkRecords',
      'update',
      'rec-1',
      { milk_use: 'used' },
      expect.anything()
    )
    expect(db.milkRecords.put).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'rec-1', milk_use: 'used', milk_discarded: false })
    )
    vi.mocked(db.milkRecords.get).mockResolvedValue(undefined)
  })

  it('a reload during a choice not sent yet does not undo it', async () => {
    api.get.mockResolvedValue({ data: [CALF_RECORD] })
    api.put.mockImplementation(async (_url, body) => ({ data: { ...CALF_RECORD, ...body } }))
    const store = useMilkRecordsStore()
    await store.fetchSession('2026-02-22', 'morning')

    store.autoSave('cow-1', { milkUse: 'used' }, { ...ctx, milkUse: 'calf' })
    await store.fetchSession('2026-02-22', 'morning') // same session: the server still says calf
    expect(store.getRecord('cow-1').milk_use).toBe('used')
    await vi.runAllTimersAsync()
    expect(api.put).toHaveBeenCalledWith('/milk-records/rec-1', { milk_use: 'used' }, WRITE_CONFIG)
  })

  it('clearing the litres keeps the choice on the card as a draft', async () => {
    api.get.mockResolvedValue({ data: [{ ...RECORD, milk_use: 'used' }] })
    api.delete.mockResolvedValue({ data: {} })
    const store = useMilkRecordsStore()
    await store.fetchSession('2026-02-22', 'morning')

    await store.removeRecord('cow-1')
    await vi.runAllTimersAsync()
    const draft = store.getRecord('cow-1')
    expect(draft).toMatchObject({ milk_use: 'used' })
    expect(draft.id).not.toBe('rec-1')
    expect(draft.litres).toBeUndefined()
    expect(store.wouldLose()).toBe(false)
  })

  it("after a 409 the other worker's choice shows", async () => {
    const serverRow = { ...CALF_RECORD, id: 'server-rec', recorded_by: 'u-2' }
    api.get.mockImplementation(async (url: string) =>
      url === '/milk-records/server-rec' ? { data: serverRow } : { data: [] }
    )
    api.post.mockRejectedValue(
      Object.assign(new Error('Conflict'), {
        response: { status: 409, data: { id: 'server-rec', recorded_by_name: 'Sipho' } },
      })
    )
    const store = useMilkRecordsStore()
    await store.fetchSession('2026-02-22', 'morning')

    store.autoSave('cow-1', { litres: 12 }, { ...ctx, milkUse: 'used' })
    await vi.runAllTimersAsync()
    expect(store.getRecord('cow-1')).toMatchObject({ id: 'server-rec', milk_use: 'calf' })
  })
})
