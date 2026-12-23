// Phase 28: editing a treatment, alone or as a group, online and without signal.
// Real IndexedDB and sync queue; only the API is mocked.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useTreatmentsStore } from '../stores/treatments'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db from '../db/indexedDB'
import { connection, destroyListeners } from '../services/syncManager'

const WRITE_CONFIG = expect.objectContaining({ timeout: 8000 })
const api = _api as unknown as MockedApi
const HOUR = 3_600_000

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

const DATE = '2026-11-02T08:00:00.000Z'
const plusHours = (h: number) => new Date(Date.parse(DATE) + h * HOUR).toISOString()

beforeEach(async () => {
  vi.clearAllMocks()
  connection.value = 'online'
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
  await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-01-01T00:00:00.000Z' })
  await db.animals.bulkPut([
    { id: 'cow-1', tag_number: 'C1', sex: 'female', life_phase_override: 'cow', updated_at: 'x' },
    { id: 'cow-2', tag_number: 'C2', sex: 'female', life_phase_override: 'cow', updated_at: 'x' },
    { id: 'cow-3', tag_number: 'C3', sex: 'female', life_phase_override: 'cow', updated_at: 'x' },
    {
      id: 'heifer-1',
      tag_number: 'H1',
      sex: 'female',
      life_phase_override: 'heifer',
      updated_at: 'x',
    },
  ])
  await db.medications.bulkPut([
    { id: 'med-short', name: 'Short', withdrawal_milk_hours: 24, withdrawal_meat_days: 0 },
    { id: 'med-long', name: 'Long', withdrawal_milk_hours: 96, withdrawal_meat_days: 10 },
  ])
})

afterEach(() => destroyListeners())

function treatment(id: string, animalId: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    animal_id: animalId,
    medication_id: 'med-short',
    medications: [{ medication_id: 'med-short', dosage: '5' }],
    treatment_date: DATE,
    withdrawal_end_milk: plusHours(24),
    withdrawal_end_meat: null,
    cost: 10,
    created_at: '2026-11-02T08:00:01.000Z',
    updated_at: '2026-11-02T08:00:01.000Z',
    ...overrides,
  }
}

const queuedTreatments = () => db.syncQueue.where('entityType').equals('treatments').toArray()

describe('treatmentsStore.update', () => {
  it('online: PATCH with the changed fields; the answer says which milk was discarded', async () => {
    await db.treatments.put(treatment('t-1', 'cow-1'))
    api.patch.mockResolvedValue({
      data: {
        ...treatment('t-1', 'cow-1', { medication_id: 'med-long' }),
        discarded_milk: [
          { id: 'm-1', recording_date: '2026-11-04', session: 'morning', litres: 9 },
        ],
      },
    })
    const store = useTreatmentsStore()

    const saved = await store.update('t-1', { medications: [{ medication_id: 'med-long' }] })

    expect(api.patch).toHaveBeenCalledWith(
      '/treatments/t-1',
      { medications: [{ medication_id: 'med-long' }] },
      WRITE_CONFIG
    )
    expect(saved.queued).toBe(false)
    expect(saved.discardedMilk).toHaveLength(1)
    const stored = await db.treatments.get('t-1')
    expect(stored.medication_id).toBe('med-long')
    expect(stored).not.toHaveProperty('discarded_milk')
  })

  it('offline: queued, and the device works out the new withdrawal ends at once', async () => {
    connection.value = 'offline'
    await db.treatments.put(treatment('t-1', 'cow-1'))
    const store = useTreatmentsStore()

    const saved = await store.update('t-1', { medications: [{ medication_id: 'med-long' }] })

    expect(saved.queued).toBe(true)
    expect(api.patch).not.toHaveBeenCalled()
    const [entry] = await queuedTreatments()
    expect(entry).toMatchObject({
      action: 'update',
      id: 't-1',
      data: { medications: [{ medication_id: 'med-long' }] },
      baseUpdatedAt: '2026-11-02T08:00:01.000Z',
    })
    const stored = await db.treatments.get('t-1')
    expect(stored.medication_id).toBe('med-long')
    expect(stored.withdrawal_end_milk).toBe(plusHours(96))
    expect(stored.withdrawal_end_meat).toBe(plusHours(240))
  })

  it('offline: a treatment given with a milk withdrawal keeps one, whatever her phase now', async () => {
    connection.value = 'offline'
    // Given while she was milking; the device now sees her as a heifer
    await db.treatments.put(treatment('t-1', 'heifer-1'))
    const store = useTreatmentsStore()
    await store.update('t-1', { treatment_date: '2026-11-03T08:00:00.000Z' })
    expect((await db.treatments.get('t-1')).withdrawal_end_milk).toBe(
      new Date(Date.parse('2026-11-03T08:00:00.000Z') + 24 * HOUR).toISOString()
    )
  })

  it('offline: one given without a milk withdrawal to a heifer still gets none', async () => {
    connection.value = 'offline'
    await db.treatments.put(treatment('t-1', 'heifer-1', { withdrawal_end_milk: null }))
    const store = useTreatmentsStore()
    await store.update('t-1', { medications: [{ medication_id: 'med-long' }] })
    const stored = await db.treatments.get('t-1')
    expect(stored.withdrawal_end_milk).toBeNull()
    expect(stored.withdrawal_end_meat).toBe(plusHours(240))
  })
})

describe('treatmentsStore.updateBatch', () => {
  const rows = () => [
    // Stored out of order: the store sorts them like the server (created_at, id)
    treatment('t-c', 'cow-3', { batch_id: 'b-1' }),
    treatment('t-a', 'cow-1', { batch_id: 'b-1' }),
    treatment('t-b', 'cow-2', { batch_id: 'b-1' }),
  ]

  it('online: one PATCH for the whole group', async () => {
    await db.treatments.bulkPut(rows())
    api.patch.mockResolvedValue({
      data: {
        batch_id: 'b-1',
        count: 3,
        treatments: rows().map((r) => ({ ...r, notes: 'Group' })),
        discarded_milk: [],
      },
    })
    const store = useTreatmentsStore()

    const saved = await store.updateBatch('b-1', { notes: 'Group', total_cost: 100 })

    expect(api.patch).toHaveBeenCalledTimes(1)
    expect(api.patch).toHaveBeenCalledWith(
      '/treatments/batch/b-1',
      { notes: 'Group', total_cost: 100 },
      WRITE_CONFIG
    )
    expect(saved).toMatchObject({ count: 3, queued: false })
    expect((await db.treatments.get('t-b')).notes).toBe('Group')
  })

  it('offline: one queued update per row, the cost split with the extra cent on the first', async () => {
    connection.value = 'offline'
    await db.treatments.bulkPut(rows())
    const store = useTreatmentsStore()

    const saved = await store.updateBatch('b-1', {
      medications: [{ medication_id: 'med-long' }],
      total_cost: 100,
    })

    expect(saved).toMatchObject({ count: 3, queued: true })
    const queued = await queuedTreatments()
    const byId = Object.fromEntries(queued.map((q: any) => [q.id, q.data]))
    expect(byId['t-a'].cost).toBe(33.34)
    expect(byId['t-b'].cost).toBe(33.33)
    expect(byId['t-c'].cost).toBe(33.33)
    for (const q of queued) {
      expect(q.action).toBe('update')
      expect(q.data.medications).toEqual([{ medication_id: 'med-long' }])
      expect(q.data).not.toHaveProperty('total_cost')
    }
    // The withdrawal list follows at once
    expect((await db.treatments.get('t-c')).withdrawal_end_milk).toBe(plusHours(96))
  })
})
