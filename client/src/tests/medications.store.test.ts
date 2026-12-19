import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useMedicationsStore } from '../stores/medications'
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
    put: vi.fn(),
    delete: vi.fn(),
  },
}))

vi.mock('../db/indexedDB', () => ({
  default: {
    medications: {
      bulkPut: vi.fn().mockResolvedValue(undefined),
      put: vi.fn().mockResolvedValue(undefined),
      get: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
      toArray: vi.fn().mockResolvedValue([]),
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
}))

vi.mock('../utils/apiError', () => ({
  extractApiError: vi.fn((err) => err.message),
}))

const MED_FIXTURE = {
  id: 'med-1',
  name: 'Penicillin',
  active_ingredient: 'Penicillin G',
  withdrawal_milk_hours: 72,
  withdrawal_meat_days: 14,
  is_active: true,
}

describe('useMedicationsStore', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  // ─── create ─────────────────────────────────────────────────────────────────

  describe('create', () => {
    it('posts to /medications and adds to store', async () => {
      const created = { ...MED_FIXTURE, id: 'new-1' }
      api.post.mockResolvedValue({ data: created })

      const store = useMedicationsStore()
      const result = await store.create({ name: 'Penicillin' })

      expect(api.post).toHaveBeenCalledWith(
        '/medications',
        expect.objectContaining({ name: 'Penicillin', id: expect.any(String) }),
        WRITE_CONFIG
      )
      expect(store.medications).toContainEqual(created)
      expect(result).toEqual(created)
    })
  })

  // ─── update ─────────────────────────────────────────────────────────────────

  describe('update', () => {
    it('puts to /medications/:id and replaces in state', async () => {
      const updated = { ...MED_FIXTURE, name: 'Amoxicillin' }
      api.put.mockResolvedValue({ data: updated })
      ;(db.medications.get as any).mockResolvedValue(MED_FIXTURE)

      const store = useMedicationsStore()
      store.medications = [MED_FIXTURE]

      const result = await store.update('med-1', { name: 'Amoxicillin' })

      expect(api.put).toHaveBeenCalledWith(
        '/medications/med-1',
        { name: 'Amoxicillin' },
        WRITE_CONFIG
      )
      expect(store.medications[0].name).toBe('Amoxicillin')
      expect(result).toEqual(updated)
    })
  })

  // ─── remove ─────────────────────────────────────────────────────────────────

  describe('remove', () => {
    it('deletes from /medications/:id and removes from state', async () => {
      api.delete.mockResolvedValue({})

      const store = useMedicationsStore()
      store.medications = [MED_FIXTURE, { ...MED_FIXTURE, id: 'med-2' }]

      await store.remove('med-1')

      expect(api.delete).toHaveBeenCalledWith('/medications/med-1', WRITE_CONFIG)
      expect(store.medications).toHaveLength(1)
      expect(store.medications[0].id).toBe('med-2')
    })

    it('stores the inactive row the server returns (delete = deactivate)', async () => {
      api.delete.mockResolvedValue({ data: { ...MED_FIXTURE, is_active: false } })

      const store = useMedicationsStore()
      store.medications = [MED_FIXTURE]
      await store.remove('med-1')

      expect(db.medications.put).toHaveBeenCalledWith({ ...MED_FIXTURE, is_active: false })
      expect(db.medications.delete).not.toHaveBeenCalled()
    })

    it('offline: keeps the medication on the phone, marked inactive (as the server will)', async () => {
      const { isOfflineError } = await import('../services/syncManager')
      ;(isOfflineError as any).mockReturnValue(true)
      api.delete.mockRejectedValue(new Error('offline'))
      ;(db.medications.get as any).mockResolvedValue(MED_FIXTURE)

      const store = useMedicationsStore()
      store.medications = [MED_FIXTURE]
      await store.remove('med-1')

      expect(db.medications.put).toHaveBeenCalledWith({ ...MED_FIXTURE, is_active: false })
      expect(db.medications.delete).not.toHaveBeenCalled()
      expect(store.medications).toHaveLength(0)
      ;(isOfflineError as any).mockReturnValue(false)
    })
  })
})
