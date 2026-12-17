// Treat-a-group through the REAL offline queue (fake IndexedDB): create and undo a whole
// batch while offline, and the push path (100 changes per cycle) that sends it later.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('../services/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    head: vi.fn(),
  },
}))

let online = true
Object.defineProperty(navigator, 'onLine', { get: () => online, configurable: true })
if (!('serviceWorker' in navigator)) {
  Object.defineProperty(navigator, 'serviceWorker', { value: undefined, configurable: true })
}

import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db from '../db/indexedDB'
import { useTreatmentsStore } from '../stores/treatments'
import {
  connection,
  getPending,
  pendingCount,
  pushChanges,
  destroyListeners,
} from '../services/syncManager'

/** Saves get the 8 s write limit (and a cancel signal) from writeThrough. */
const WRITE_CONFIG = expect.objectContaining({ timeout: 8000 })

const api = _api as unknown as MockedApi

const NETWORK_ERROR = new Error('Network Error')

async function seedHerd(n: number) {
  await db.medications.put({
    id: 'med-1',
    name: 'Penicillin',
    withdrawal_milk_hours: 72,
    withdrawal_meat_days: 14,
    is_active: true,
  })
  const animals = Array.from({ length: n }, (_, i) => ({
    id: `cow-${i}`,
    tag_number: `T${i}`,
    sex: 'female',
    status: 'active',
    life_phase_override: 'cow',
  }))
  await db.animals.bulkPut(animals)
  return animals.map((a) => a.id)
}

const baseInput = (ids: string[], total: number | null = 100) => ({
  animal_ids: ids,
  medications: [{ medication_id: 'med-1', dosage: '5' }],
  treatment_date: new Date().toISOString(),
  total_cost: total,
})

/** The push endpoint says every change was applied. */
function mockPushApplied() {
  api.post.mockImplementation(async (url: string, body: any) => {
    if (url === '/sync/push') {
      return {
        data: {
          results: body.changes.map((c: any) => ({
            id: c.id,
            entityType: c.entityType,
            status: 'applied',
          })),
        },
      }
    }
    throw new Error(`unexpected POST ${url}`)
  })
}

beforeEach(async () => {
  vi.clearAllMocks()
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
  pendingCount.value = 0
  online = true
  connection.value = 'online'
})

afterEach(() => destroyListeners())

describe('treat a group — offline', () => {
  beforeEach(() => {
    online = false
  })

  it('queues one create per animal, all with the batch_id and the split cost', async () => {
    const ids = await seedHerd(50)
    api.post.mockRejectedValue(NETWORK_ERROR)
    const store = useTreatmentsStore()

    const { batchId, count, queued } = await store.createBatch(baseInput(ids, 100))

    expect(queued).toBe(true)
    expect(count).toBe(50)
    const queue = await getPending()
    expect(queue).toHaveLength(50)
    expect(queue.every((q: any) => q.entityType === 'treatments' && q.action === 'create')).toBe(
      true
    )
    expect(queue.every((q: any) => q.data.batch_id === batchId)).toBe(true)
    // R100 over 50 animals = R2.00 each; ids are the client ids the queue will send
    expect(queue.every((q: any) => q.data.cost === 2)).toBe(true)
    expect(new Set(queue.map((q: any) => q.id)).size).toBe(50)
    const local = await db.treatments.where('batch_id').equals(batchId).toArray()
    expect(local).toHaveLength(50)
    // Local rows carry withdrawal like a single offline treatment (cows: milk + meat)
    expect(local[0].withdrawal_end_milk).toBeTruthy()
    expect(local[0].withdrawal_end_meat).toBeTruthy()
  })

  it('puts the odd cent on the first animal', async () => {
    const ids = await seedHerd(3)
    api.post.mockRejectedValue(NETWORK_ERROR)
    await useTreatmentsStore().createBatch(baseInput(ids, 100))
    const queue = await getPending()
    expect(queue.map((q: any) => q.data.cost)).toEqual([33.34, 33.33, 33.33])
  })

  it('undo before sync empties the queue; nothing is ever sent', async () => {
    const ids = await seedHerd(50)
    api.post.mockRejectedValue(NETWORK_ERROR)
    const store = useTreatmentsStore()
    const { batchId } = await store.createBatch(baseInput(ids))

    await store.removeBatch(batchId)

    expect(await getPending()).toHaveLength(0)
    expect(await db.treatments.where('batch_id').equals(batchId).count()).toBe(0)
    expect(store.treatments.filter((t: any) => t.batch_id === batchId)).toHaveLength(0)
    expect(api.delete).not.toHaveBeenCalled()
  })

  it('undo after a sync push got no answer: the server may have the rows, so it is asked to delete them', async () => {
    const ids = await seedHerd(3)
    api.post.mockRejectedValue(NETWORK_ERROR)
    const store = useTreatmentsStore()
    const { batchId } = await store.createBatch(baseInput(ids))
    // The sync push went out but no answer came back: entries now marked sent
    await pushChanges().catch(() => {})
    expect((await getPending()).every((q: any) => q.sent)).toBe(true)
    connection.value = 'online'
    api.delete.mockResolvedValue({ data: { count: 3 } })

    await store.removeBatch(batchId)

    expect(api.delete).toHaveBeenCalledWith(`/treatments/batch/${batchId}`, WRITE_CONFIG)
    expect(await getPending()).toHaveLength(0)
  })

  it('150 animals sync in one go as two pushes (100 + 50) and the queue empties', async () => {
    const ids = await seedHerd(150)
    api.post.mockRejectedValue(NETWORK_ERROR)
    await useTreatmentsStore().createBatch(baseInput(ids, 150))
    expect(await getPending()).toHaveLength(150)

    mockPushApplied()
    api.post.mockClear()
    await pushChanges()
    const pushes = api.post.mock.calls.filter((c: any) => c[0] === '/sync/push')
    expect(pushes.map((c: any) => c[1].changes.length)).toEqual([100, 50])
    expect(await getPending()).toHaveLength(0)
    // Every pushed create is a plain treatment create the server's createSchema accepts
    const first = api.post.mock.calls.find((c: any) => c[0] === '/sync/push')![1].changes[0]
    expect(first).toMatchObject({ entityType: 'treatments', action: 'create' })
    expect(first.data.batch_id).toBeTruthy()
  })

  it('undo after the rows synced queues a delete per row, then pushes them', async () => {
    const ids = await seedHerd(5)
    const store = useTreatmentsStore()
    // Saved online first: the server answered, nothing queued
    online = true
    api.post.mockImplementation(async (url: string, body: any) => ({
      data: {
        batch_id: body.batch_id,
        count: body.treatments.length,
        treatments: body.treatments.map((t: any) => ({
          id: t.id,
          animal_id: t.animal_id,
          batch_id: body.batch_id,
        })),
      },
    }))
    const { batchId, queued } = await store.createBatch(baseInput(ids))
    expect(queued).toBe(false)
    expect(await getPending()).toHaveLength(0)

    // Now the phone is offline: the single batch DELETE fails
    online = false
    api.delete.mockRejectedValue(NETWORK_ERROR)
    await store.removeBatch(batchId)

    expect(api.delete).toHaveBeenCalledTimes(1) // one attempt, not one per row
    // One queued delete naming the batch: the server undoes the whole batch
    const queue = await getPending()
    expect(queue).toHaveLength(1)
    expect(queue[0]).toMatchObject({ entityType: 'treatments', action: 'delete', id: batchId })
    expect(await db.treatments.where('batch_id').equals(batchId).count()).toBe(0)

    online = true
    mockPushApplied()
    await pushChanges()
    expect(await getPending()).toHaveLength(0)
  })
})

describe('treat a group — save timed out (the server may have it)', () => {
  const TIMEOUT = Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' })

  it('undo online also deletes the batch on the server, and the queue empties', async () => {
    const ids = await seedHerd(4)
    api.post.mockRejectedValue(TIMEOUT)
    const store = useTreatmentsStore()
    const { batchId, queued } = await store.createBatch(baseInput(ids))
    expect(queued).toBe(true)
    expect(await getPending()).toHaveLength(4)
    api.delete.mockResolvedValue({ data: { count: 4 } })
    connection.value = 'online' // the timed-out save left it weak; the signal is back

    await store.removeBatch(batchId)

    expect(api.delete).toHaveBeenCalledWith(`/treatments/batch/${batchId}`, WRITE_CONFIG)
    expect(await getPending()).toHaveLength(0)
    expect(await db.treatments.where('batch_id').equals(batchId).count()).toBe(0)
  })

  it('signal lost mid-save (offline by the time the error arrives): undo still deletes on the server', async () => {
    const ids = await seedHerd(3)
    api.post.mockImplementation(async () => {
      online = false // coverage drops after the request left the phone
      throw NETWORK_ERROR
    })
    const store = useTreatmentsStore()
    const { batchId, queued } = await store.createBatch(baseInput(ids))
    expect(queued).toBe(true)
    online = true
    connection.value = 'online' // signal back
    api.delete.mockResolvedValue({ data: {} })

    await store.removeBatch(batchId)

    expect(api.delete).toHaveBeenCalledWith(`/treatments/batch/${batchId}`, WRITE_CONFIG)
    expect(await getPending()).toHaveLength(0)
  })

  it('the detail count includes rows of the batch still waiting on this phone', async () => {
    const ids = await seedHerd(3)
    api.post.mockRejectedValue(TIMEOUT)
    const store = useTreatmentsStore()
    const { batchId } = await store.createBatch(baseInput(ids))
    const first = (await db.treatments.where('batch_id').equals(batchId).first())!
    // The server knows only one of them so far
    api.get.mockResolvedValue({ data: { ...first, batch_size: 1 } })

    const shown = await store.fetchOne(first.id)

    expect(shown.batch_size).toBe(3)
  })

  it('undo online when the save never arrived (404) is fine', async () => {
    const ids = await seedHerd(2)
    api.post.mockRejectedValue(TIMEOUT)
    const store = useTreatmentsStore()
    const { batchId } = await store.createBatch(baseInput(ids))
    api.delete.mockRejectedValue(Object.assign(new Error('nf'), { response: { status: 404 } }))
    connection.value = 'online' // signal back

    await store.removeBatch(batchId)

    expect(await getPending()).toHaveLength(0)
  })

  it('undo offline drops the creates and queues one batch delete for the server', async () => {
    const ids = await seedHerd(3)
    api.post.mockRejectedValue(TIMEOUT)
    const store = useTreatmentsStore()
    const { batchId } = await store.createBatch(baseInput(ids))
    online = false
    api.delete.mockRejectedValue(NETWORK_ERROR)

    await store.removeBatch(batchId)

    const queue = await getPending()
    expect(queue).toHaveLength(1)
    expect(queue[0]).toMatchObject({ action: 'delete', id: batchId })
    // Not online: the delete is queued without waiting on the link
    expect(api.delete).not.toHaveBeenCalled()
  })
})

describe('treat a group — online', () => {
  it('one request carries the whole batch; undo is one request too', async () => {
    const ids = await seedHerd(50)
    api.post.mockImplementation(async (url: string, body: any) => ({
      data: {
        batch_id: body.batch_id,
        count: body.treatments.length,
        treatments: body.treatments.map((t: any) => ({
          id: t.id,
          animal_id: t.animal_id,
          batch_id: body.batch_id,
        })),
      },
    }))
    api.delete.mockResolvedValue({ data: {} })
    const store = useTreatmentsStore()

    const { batchId, count, queued } = await store.createBatch(baseInput(ids, 100))

    expect(queued).toBe(false)
    expect(count).toBe(50)
    expect(api.post).toHaveBeenCalledTimes(1)
    const [url, body] = api.post.mock.calls[0]
    expect(url).toBe('/treatments/batch')
    expect(body.treatments).toHaveLength(50)
    expect(body.total_cost).toBe(100)
    expect(await getPending()).toHaveLength(0)

    await store.removeBatch(batchId)
    expect(api.delete).toHaveBeenCalledTimes(1)
    expect(api.delete).toHaveBeenCalledWith(`/treatments/batch/${batchId}`, WRITE_CONFIG)
    expect(await db.treatments.where('batch_id').equals(batchId).count()).toBe(0)
  })

  it('a server error (not offline) is thrown and nothing is queued', async () => {
    const ids = await seedHerd(3)
    api.post.mockRejectedValue(Object.assign(new Error('Bad'), { response: { status: 400 } }))
    await expect(useTreatmentsStore().createBatch(baseInput(ids))).rejects.toThrow('Bad')
    expect(await getPending()).toHaveLength(0)
  })

  it('undo with a mix: unsent rows leave the queue, the rest go in one DELETE', async () => {
    const ids = await seedHerd(3)
    const store = useTreatmentsStore()
    api.post.mockImplementation(async (url: string, body: any) => ({
      data: {
        treatments: body.treatments.map((t: any) => ({
          id: t.id,
          animal_id: t.animal_id,
          batch_id: body.batch_id,
        })),
      },
    }))
    const { batchId } = await store.createBatch(baseInput(ids))
    // One more row of the same batch that is still waiting in the queue
    const { enqueue } = await import('../services/syncManager')
    await db.treatments.put({ id: 'unsent-1', animal_id: 'cow-0', batch_id: batchId })
    await enqueue('treatments', 'create', 'unsent-1', {
      id: 'unsent-1',
      animal_id: 'cow-0',
      batch_id: batchId,
    })
    api.delete.mockResolvedValue({ data: {} })

    await store.removeBatch(batchId)

    expect(api.delete).toHaveBeenCalledTimes(1)
    expect(await getPending()).toHaveLength(0) // the unsent create is gone, no delete queued
    expect(await db.treatments.where('batch_id').equals(batchId).count()).toBe(0)
  })

  it('a failed undo with unsent rows changes nothing: their creates stay queued', async () => {
    const ids = await seedHerd(2)
    const store = useTreatmentsStore()
    api.post.mockImplementation(async (url: string, body: any) => ({
      data: {
        treatments: body.treatments.map((t: any) => ({
          id: t.id,
          animal_id: t.animal_id,
          batch_id: body.batch_id,
        })),
      },
    }))
    const { batchId } = await store.createBatch(baseInput(ids))
    const { enqueue } = await import('../services/syncManager')
    await db.treatments.put({ id: 'unsent-2', animal_id: 'cow-0', batch_id: batchId })
    await enqueue('treatments', 'create', 'unsent-2', { id: 'unsent-2', batch_id: batchId })
    api.delete.mockRejectedValue(Object.assign(new Error('Server'), { response: { status: 500 } }))

    await expect(store.removeBatch(batchId)).rejects.toThrow('Server')

    const queue = await getPending()
    expect(queue).toHaveLength(1)
    expect(queue[0]).toMatchObject({ id: 'unsent-2', action: 'create' })
    expect(await db.treatments.where('batch_id').equals(batchId).count()).toBe(3)
  })

  it('treats an already-gone batch (404) as undone', async () => {
    const ids = await seedHerd(2)
    api.post.mockImplementation(async (url: string, body: any) => ({
      data: {
        treatments: body.treatments.map((t: any) => ({
          id: t.id,
          animal_id: t.animal_id,
          batch_id: body.batch_id,
        })),
      },
    }))
    const store = useTreatmentsStore()
    const { batchId } = await store.createBatch(baseInput(ids))
    api.delete.mockRejectedValue(Object.assign(new Error('nf'), { response: { status: 404 } }))

    await store.removeBatch(batchId)

    expect(await db.treatments.where('batch_id').equals(batchId).count()).toBe(0)
  })

  it('puts the rows back when undo fails for a real reason', async () => {
    const ids = await seedHerd(2)
    api.post.mockImplementation(async (url: string, body: any) => ({
      data: {
        treatments: body.treatments.map((t: any) => ({
          id: t.id,
          animal_id: t.animal_id,
          batch_id: body.batch_id,
        })),
      },
    }))
    const store = useTreatmentsStore()
    const { batchId } = await store.createBatch(baseInput(ids))
    api.delete.mockRejectedValue(
      Object.assign(new Error('Forbidden'), { response: { status: 403 } })
    )

    await expect(store.removeBatch(batchId)).rejects.toThrow('Forbidden')

    expect(store.treatments.filter((t: any) => t.batch_id === batchId)).toHaveLength(2)
    expect(await db.treatments.where('batch_id').equals(batchId).count()).toBe(2)
  })
})
