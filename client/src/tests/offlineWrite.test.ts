import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  queueDeletes,
  writeThrough,
  writeThroughBatch,
  writeThroughCreateBatch,
} from '../services/offlineWrite'
import {
  connection,
  enqueue,
  enqueueMany,
  hasPending,
  isOfflineError,
  noteUnreachable,
} from '../services/syncManager'

vi.mock('../services/syncManager', () => ({
  // A plain holder is enough: offlineWrite only reads .value
  connection: { value: 'online' },
  WRITE_TIMEOUT_MS: 8000,
  enqueue: vi.fn().mockResolvedValue(undefined),
  enqueueMany: vi.fn().mockResolvedValue(undefined),
  hasPending: vi.fn().mockResolvedValue(false),
  isOfflineError: vi.fn((err) => !err.response),
  noteUnreachable: vi.fn(),
}))

const mocked = <T>(fn: T) => fn as unknown as ReturnType<typeof vi.fn>

beforeEach(() => {
  connection.value = 'online'
})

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
      // Sent without an answer: the server may have it (later edits queue after it)
      { baseUpdatedAt: 'T1', sent: true }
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
      { baseUpdatedAt: 'T2', sent: true }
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
    expect(enqueueMany).toHaveBeenCalledWith('treatments', 'create', creates, { sent: true })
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

describe('weak signal: saves are kept on the phone at once', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocked(hasPending).mockResolvedValue(false)
    mocked(isOfflineError).mockImplementation((err: any) => !err.response)
  })

  it('weak: a save is queued without an API call', async () => {
    connection.value = 'weak'
    const request = vi.fn()

    const out = await writeThrough({
      entityType: 'milkRecords',
      action: 'create',
      id: 'm-1',
      data: { id: 'm-1', litres: 12 },
      request,
    })

    expect(request).not.toHaveBeenCalled()
    expect(hasPending).not.toHaveBeenCalled()
    expect(out).toEqual({ result: null, queued: true })
    expect(enqueue).toHaveBeenCalledWith(
      'milkRecords',
      'create',
      'm-1',
      { id: 'm-1', litres: 12 },
      { baseUpdatedAt: undefined }
    )
  })

  it('offline: batch updates are queued without an API call', async () => {
    connection.value = 'offline'
    const request = vi.fn()
    const out = await writeThroughBatch({
      entityType: 'breedingEvents',
      changes: [{ id: 'e-1', data: { dismissed_at: 'D' } }],
      request,
    })
    expect(request).not.toHaveBeenCalled()
    expect(out.queued).toBe(true)
    expect(enqueue).toHaveBeenCalledTimes(1)
  })

  it('weak: a create batch is queued without a request, so it is not "maybe on the server"', async () => {
    connection.value = 'weak'
    const request = vi.fn()
    const creates = [{ id: 't-1', data: { id: 't-1' } }]
    const out = await writeThroughCreateBatch({ entityType: 'treatments', creates, request })
    expect(request).not.toHaveBeenCalled()
    expect(out).toEqual({ result: null, queued: true, maybeOnServer: false })
    // Never sent: later edits may fold into these creates
    expect(enqueueMany).toHaveBeenCalledWith('treatments', 'create', creates, {})
  })

  it('online: the request gets the 8 s write timeout', async () => {
    const request = vi.fn().mockResolvedValue({ id: 'r-1' })
    await writeThrough({ entityType: 'animals', action: 'create', id: 'r-1', data: {}, request })
    expect(request).toHaveBeenCalledWith({ timeout: 8000, signal: expect.any(AbortSignal) })
  })

  it('online but no answer within 8 s: queued with the same id, connection marked', async () => {
    vi.useFakeTimers()
    try {
      // Never answers (the callback ignores the timeout it was given)
      const request = vi.fn(() => new Promise(() => {}))
      const pending = writeThrough({
        entityType: 'milkRecords',
        action: 'create',
        id: 'm-7',
        data: { id: 'm-7', litres: 9 },
        request,
      })
      await vi.advanceTimersByTimeAsync(7999)
      expect(enqueue).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)

      expect(await pending).toEqual({ result: null, queued: true })
      expect(enqueue).toHaveBeenCalledWith(
        'milkRecords',
        'create',
        'm-7',
        { id: 'm-7', litres: 9 },
        { baseUpdatedAt: undefined, sent: true }
      )
      expect(noteUnreachable).toHaveBeenCalledTimes(1)
      // The request itself is cancelled, not left running in the background
      expect((request.mock.calls[0] as any)[0].signal.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a server error does not mark the connection', async () => {
    const err = Object.assign(new Error('Bad'), { response: { status: 400 } })
    await expect(
      writeThrough({
        entityType: 'animals',
        action: 'create',
        id: 'r-1',
        data: {},
        request: vi.fn().mockRejectedValue(err),
      })
    ).rejects.toBe(err)
    expect(noteUnreachable).not.toHaveBeenCalled()
  })
})

describe('queueDeletes', () => {
  it('queues a delete per id in one call', async () => {
    vi.clearAllMocks()
    await queueDeletes('treatments', ['a', 'b'])
    expect(enqueueMany).toHaveBeenCalledWith(
      'treatments',
      'delete',
      [
        { id: 'a', data: { id: 'a' } },
        { id: 'b', data: { id: 'b' } },
      ],
      {}
    )
  })

  it('serverHandled: queued changes the server may have are dropped too', async () => {
    vi.clearAllMocks()
    await queueDeletes('treatments', ['a'], { serverHandled: true })
    expect(enqueueMany).toHaveBeenCalledWith(
      'treatments',
      'delete',
      [{ id: 'a', data: { id: 'a' } }],
      { dropSent: true }
    )
  })
})
