import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useTreatmentsStore } from '../stores/treatments'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db from '../db/indexedDB'

/** Saves get the 8 s write limit (and a cancel signal) from writeThrough. */
const WRITE_CONFIG = expect.objectContaining({ timeout: 8000 })

const api = _api as unknown as MockedApi

vi.mock('../services/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    delete: vi.fn(),
  },
}))

vi.mock('../db/indexedDB', () => ({
  default: {
    treatments: {
      bulkPut: vi.fn().mockResolvedValue(undefined),
      put: vi.fn().mockResolvedValue(undefined),
      get: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
      where: vi.fn(() => ({
        equals: vi.fn(() => ({ toArray: vi.fn().mockResolvedValue([]) })),
        above: vi.fn(() => ({ toArray: vi.fn().mockResolvedValue([]) })),
      })),
    },
    medications: {
      bulkGet: vi.fn(async (ids: string[]) =>
        ids.map((id) => ({
          id,
          name: 'Penicillin',
          withdrawal_milk_hours: 72,
          withdrawal_meat_days: 14,
        }))
      ),
    },
    animals: {
      get: vi.fn().mockResolvedValue({
        id: 'cow-1',
        sex: 'female',
        tag_number: 'T1',
        life_phase_override: 'cow',
      }),
    },
    breedTypes: { get: vi.fn().mockResolvedValue(null) },
  },
}))

vi.mock('../services/syncManager', () => ({
  connection: { value: 'online' },
  WRITE_TIMEOUT_MS: 8000,
  noteUnreachable: vi.fn(),
  enqueue: vi.fn().mockResolvedValue(undefined),
  hasPending: vi.fn().mockResolvedValue(false),
  isOfflineError: vi.fn().mockReturnValue(false),
}))

vi.mock('../utils/apiError', () => ({
  extractApiError: vi.fn((err) => err.message),
}))

const TREATMENT_FIXTURE = {
  id: 'treat-1',
  animal_id: 'cow-1',
  medication_id: 'med-1',
  medication_name: 'Penicillin',
  dosage: '10ml',
  route: 'IM',
  cost: 50,
  treatment_date: '2026-01-15',
  administered_by_name: 'Test Admin',
}

describe('useTreatmentsStore', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  // ─── fetchByCow ─────────────────────────────────────────────────────────────

  describe('fetchByCow', () => {
    it('fetches treatments for a cow and stores them', async () => {
      api.get.mockResolvedValue({ data: [TREATMENT_FIXTURE] })

      const store = useTreatmentsStore()
      const result = await store.fetchByCow('cow-1')

      expect(api.get).toHaveBeenCalledWith('/treatments', { params: { animal_id: 'cow-1' } })
      expect(store.treatments).toContainEqual(TREATMENT_FIXTURE)
      expect(result).toEqual([TREATMENT_FIXTURE])
    })

    it('falls back to IndexedDB on failure', async () => {
      const localData = [TREATMENT_FIXTURE]
      api.get.mockRejectedValue(new Error('Network error'))
      const mockToArray = vi.fn().mockResolvedValue(localData)
      ;(db.treatments.where as any).mockReturnValue({
        equals: vi.fn().mockReturnValue({ toArray: mockToArray }),
      })

      const store = useTreatmentsStore()
      const result = await store.fetchByCow('cow-1')

      expect(result).toEqual(localData)
      expect(store.error).toBe('Network error')
    })

    it('persists API data to IndexedDB', async () => {
      api.get.mockResolvedValue({ data: [TREATMENT_FIXTURE] })

      const store = useTreatmentsStore()
      await store.fetchByCow('cow-1')

      expect(db.treatments.bulkPut).toHaveBeenCalledWith([TREATMENT_FIXTURE])
    })
  })

  // ─── fetchWithdrawal ────────────────────────────────────────────────────────

  describe('fetchWithdrawal', () => {
    it('fetches withdrawal list from API', async () => {
      const withdrawalData = [{ ...TREATMENT_FIXTURE, withdrawal_end_milk: '2026-02-01' }]
      api.get.mockResolvedValue({ data: withdrawalData })

      const store = useTreatmentsStore()
      const result = await store.fetchWithdrawal()

      expect(api.get).toHaveBeenCalledWith('/treatments/withdrawal')
      expect(store.withdrawalCows).toEqual(withdrawalData)
      expect(result).toEqual(withdrawalData)
    })
  })

  // ─── create ─────────────────────────────────────────────────────────────────

  describe('create', () => {
    it('posts to /treatments and adds to store', async () => {
      const created = { ...TREATMENT_FIXTURE, id: 'new-1' }
      api.post.mockResolvedValue({ data: created })

      const store = useTreatmentsStore()
      const result = await store.create({ animal_id: 'cow-1', medication_id: 'med-1' })

      expect(api.post).toHaveBeenCalledWith(
        '/treatments',
        expect.objectContaining({
          animal_id: 'cow-1',
          medication_id: 'med-1',
          id: expect.any(String),
        }),
        WRITE_CONFIG
      )
      expect(store.treatments).toContainEqual(created)
      expect(result).toEqual(created)
    })

    it('enqueues to sync queue when offline', async () => {
      const { isOfflineError } = await import('../services/syncManager')
      ;(isOfflineError as any).mockReturnValue(true)
      api.post.mockRejectedValue(new Error('offline'))

      const store = useTreatmentsStore()
      const result = await store.create({
        animal_id: 'cow-1',
        treatment_date: '2026-02-20T08:00:00.000Z',
        medications: [{ medication_id: 'med-1', dosage: '10ml' }],
      })

      // Built locally with the same withdrawal rule as the server (72h milk, 14d meat)
      expect(result.medication_name).toBe('Penicillin')
      expect(result.withdrawal_end_milk).toBe('2026-02-23T08:00:00.000Z')
      expect(result.withdrawal_end_meat).toBe('2026-03-06T08:00:00.000Z')
      expect(store.treatments.length).toBe(1)
    })
  })

  // ─── remove ─────────────────────────────────────────────────────────────────

  describe('remove', () => {
    it('deletes from /treatments/:id and removes from state', async () => {
      api.delete.mockResolvedValue({})

      const store = useTreatmentsStore()
      store.treatments = [TREATMENT_FIXTURE, { ...TREATMENT_FIXTURE, id: 'treat-2' }]

      await store.remove('treat-1')

      expect(api.delete).toHaveBeenCalledWith('/treatments/treat-1', WRITE_CONFIG)
      expect(store.treatments).toHaveLength(1)
      expect(store.treatments[0].id).toBe('treat-2')
    })

    it('enqueues to sync queue when offline delete', async () => {
      const { isOfflineError, enqueue } = await import('../services/syncManager')
      ;(isOfflineError as any).mockReturnValue(true)
      api.delete.mockRejectedValue(new Error('offline'))

      const store = useTreatmentsStore()
      store.treatments = [TREATMENT_FIXTURE]

      await store.remove('treat-1')

      expect(enqueue).toHaveBeenCalledWith(
        'treatments',
        'delete',
        'treat-1',
        { id: 'treat-1' },
        expect.anything()
      )
      expect(store.treatments).toHaveLength(0)
    })
  })

  describe('offline milk withdrawal by life phase (Phase 20B)', () => {
    async function offlineCreate(animal: any) {
      const { isOfflineError } = await import('../services/syncManager')
      ;(isOfflineError as any).mockReturnValue(true)
      api.post.mockRejectedValue(new Error('offline'))
      ;(db.animals.get as any).mockResolvedValueOnce(animal)
      return useTreatmentsStore().create({
        animal_id: animal.id,
        treatment_date: '2026-02-20T08:00:00.000Z',
        medications: [{ medication_id: 'med-1' }],
      })
    }

    it('an adult ewe gets milk withdrawal, as on the server', async () => {
      const { useSpeciesStore } = await import('../stores/species')
      useSpeciesStore().all = [
        {
          id: 'sp-sheep',
          code: 'sheep',
          config: {
            life_phases: {
              female: [
                { code: 'lamb', maxMonths: 6 },
                { code: 'ewe', minMonths: 6 },
              ],
              male: [],
            },
          },
        },
      ]
      const result = await offlineCreate({
        id: 'ewe-1',
        sex: 'female',
        dob: '2023-01-01',
        species_id: 'sp-sheep',
      })
      expect(result.withdrawal_end_milk).toBe('2026-02-23T08:00:00.000Z')
    })

    it('a ewe gets milk withdrawal even before the species list has loaded', async () => {
      const { useAuthStore } = await import('../stores/auth')
      useAuthStore().user = { id: 'u1', species_code: 'sheep' }
      const result = await offlineCreate({
        id: 'ewe-2',
        sex: 'female',
        dob: '2023-01-01',
        species_id: 'sp-not-loaded',
      })
      expect(result.withdrawal_end_milk).toBe('2026-02-23T08:00:00.000Z')
    })

    it('an uncalved adult heifer gets none', async () => {
      const result = await offlineCreate({ id: 'h-1', sex: 'female', dob: '2023-01-01' })
      expect(result.withdrawal_end_milk).toBeNull()
      expect(result.withdrawal_end_meat).toBe('2026-03-06T08:00:00.000Z')
    })
  })

  // ─── getById / getCowTreatments ─────────────────────────────────────────────

  describe('getById', () => {
    it('returns treatment by id', () => {
      const store = useTreatmentsStore()
      store.treatments = [TREATMENT_FIXTURE]

      expect(store.getById('treat-1')).toEqual(TREATMENT_FIXTURE)
    })

    it('returns null when not found', () => {
      const store = useTreatmentsStore()
      store.treatments = []

      expect(store.getById('nonexistent')).toBeNull()
    })
  })

  describe('getCowTreatments', () => {
    it('returns treatments for a specific cow', () => {
      const store = useTreatmentsStore()
      store.treatments = [
        { ...TREATMENT_FIXTURE, animal_id: 'cow-1' },
        { ...TREATMENT_FIXTURE, id: 'treat-2', animal_id: 'cow-2' },
      ]

      const result = store.getCowTreatments('cow-1')
      expect(result).toHaveLength(1)
      expect(result[0].id).toBe('treat-1')
    })
  })
})
