import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  queueDeletes,
  writeThrough,
  writeThroughBatch,
  writeThroughCreateBatch,
} from '../services/offlineWrite'
import { enqueue, enqueueMany, hasPending, isOfflineError } from '../services/syncManager'

vi.mock('../services/syncManager', () => ({
  enqueue: vi.fn().mockResolvedValue(undefined),
  enqueueMany: vi.fn().mockResolvedValue(undefined),
  hasPending: vi.fn().mockResolvedValue(false),
  isOfflineError: vi.fn((err) => !err.response),
}))

const mocked = <T>(fn: T) => fn as unknown as ReturnType<typeof vi.fn>

describe('writeThrough', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocked(hasPending).mockResolvedValue(false)
  })

  it('calls the API and does not queue when online', async () => {
    const request = vi.fn().mockResolvedValue({ id: 'r-1', saved: true })

    const out = await writeThrough({
      entityType: 'animals',
      action: 'create',
      id: 'r-1',
      data: { id: 'r-1' },
      request,
    })

    expect(out).toEqual({ result: { id: 'r-1', saved: true }, queued: false })
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('queues the same change (same id) when the request fails offline', async () => {
    const request = vi.fn().mockRejectedValue(new Error('Network Error'))

    const out = await writeThrough({
      entityType: 'animals',
      action: 'update',
      id: 'r-1',
      data: { name: 'B' },
      baseUpdatedAt: 'T1',
      request,
    })

    expect(out).toEqual({ result: null, queued: true })
    expect(enqueue).toHaveBeenCalledWith(
      'animals',
      'update',
      'r-1',
      { name: 'B' },
      { baseUpdatedAt: 'T1' }
    )
  })

  it('throws server errors (validation, permission) instead of queueing them', async () => {
    const err = Object.assign(new Error('Bad'), { response: { status: 400 } })
    const request = vi.fn().mockRejectedValue(err)

    await expect(
      writeThrough({ entityType: 'animals', action: 'create', id: 'r-1', data: {}, request })
    ).rejects.toBe(err)
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('queues without calling the API when the record already has unsent changes', async () => {
    mocked(hasPending).mockResolvedValue(true)
    const request = vi.fn()

    const out = await writeThrough({
      entityType: 'milkRecords',
      action: 'update',
      id: 'm-1',
      data: { litres: 25 },
      request,
    })

    expect(request).not.toHaveBeenCalled()
    expect(out.queued).toBe(true)
    expect(enqueue).toHaveBeenCalledWith(
      'milkRecords',
      'update',
      'm-1',
      { litres: 25 },
      { baseUpdatedAt: undefined }
    )
  })
})

describe('writeThroughBatch', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocked(hasPending).mockResolvedValue(false)
    mocked(isOfflineError).mockImplementation((err: any) => !err.response)
  })

  it('queues each record as its own update when offline', async () => {
    const request = vi.fn().mockRejectedValue(new Error('Network Error'))

    const out = await writeThroughBatch({
      entityType: 'breedingEvents',
      changes: [
        { id: 'e-1', data: { dismissed_at: 'D' }, baseUpdatedAt: 'T1' },
        { id: 'e-2', data: { dismissed_at: 'D' }, baseUpdatedAt: 'T2' },
      ],
      request,
    })

    expect(out.queued).toBe(true)
    expect(enqueue).toHaveBeenCalledTimes(2)
    expect(enqueue).toHaveBeenCalledWith(
      'breedingEvents',
      'update',
      'e-2',
      { dismissed_at: 'D' },
      { baseUpdatedAt: 'T2' }
    )
  })
})

describe('writeThroughCreateBatch', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocked(hasPending).mockResolvedValue(false)
    mocked(isOfflineError).mockImplementation((err: any) => !err.response)
  })

  const creates = [
    { id: 't-1', data: { id: 't-1', batch_id: 'b' } },
    { id: 't-2', data: { id: 't-2', batch_id: 'b' } },
  ]

  it('one request, nothing queued, when online', async () => {
    const request = vi.fn().mockResolvedValue({ ok: true })
    const out = await writeThroughCreateBatch({ entityType: 'treatments', creates, request })
    expect(out).toEqual({ result: { ok: true }, queued: false, maybeOnServer: false })
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('queues each record as its own create with its client id when offline', async () => {
    const request = vi.fn().mockRejectedValue(new Error('Network Error'))
    const out = await writeThroughCreateBatch({ entityType: 'treatments', creates, request })
    expect(out.queued).toBe(true)
    // One call (one transaction) for all of them
    expect(enqueueMany).toHaveBeenCalledTimes(1)
    expect(enqueueMany).toHaveBeenCalledWith('treatments', 'create', creates)
  })

  it('flags maybeOnServer when the request failed while the device was online', async () => {
    const request = vi.fn().mockRejectedValue(new Error('timeout'))
    const out = await writeThroughCreateBatch({ entityType: 'treatments', creates, request })
    expect(out.maybeOnServer).toBe(true)
  })

  it('flags maybeOnServer when the signal is lost mid-request (online at start)', async () => {
    let online = true
    const spy = vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online)
    const request = vi.fn().mockImplementation(async () => {
      online = false // coverage drops before the reply
      throw new Error('Network Error')
    })
    const out = await writeThroughCreateBatch({ entityType: 'treatments', creates, request })
    expect(out.maybeOnServer).toBe(true)
    spy.mockRestore()
  })

  it('does not flag maybeOnServer when the device is offline', async () => {
    const spy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    const request = vi.fn().mockRejectedValue(new Error('Network Error'))
    const out = await writeThroughCreateBatch({ entityType: 'treatments', creates, request })
    expect(out.maybeOnServer).toBe(false)
    spy.mockRestore()
  })

  it('throws server errors instead of queueing', async () => {
    const err = Object.assign(new Error('Bad'), { response: { status: 400 } })
    await expect(
      writeThroughCreateBatch({
        entityType: 'treatments',
        creates,
        request: vi.fn().mockRejectedValue(err),
      })
    ).rejects.toThrow('Bad')
    expect(enqueueMany).not.toHaveBeenCalled()
  })
})

describe('queueDeletes', () => {
  it('queues a delete per id in one call', async () => {
    vi.clearAllMocks()
    await queueDeletes('treatments', ['a', 'b'])
    expect(enqueueMany).toHaveBeenCalledWith('treatments', 'delete', [
      { id: 'a', data: { id: 'a' } },
      { id: 'b', data: { id: 'b' } },
    ])
  })
})
