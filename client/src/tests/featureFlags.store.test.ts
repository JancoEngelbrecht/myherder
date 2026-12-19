import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useFeatureFlagsStore } from '../stores/featureFlags'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db from '../db/indexedDB'
import { connection, destroyListeners } from '../services/syncManager'

const api = _api as unknown as MockedApi

vi.mock('../services/api', () => ({
  default: {
    get: vi.fn(),
    patch: vi.fn(),
  },
}))

const DEFAULTS = {
  breeding: true,
  milkRecording: true,
  healthIssues: true,
  treatments: true,
  analytics: true,
}

// setup.js creates a fresh Pinia before each test

describe('useFeatureFlagsStore', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    api.get.mockReset()
    api.patch.mockReset()
    connection.value = 'online'
    if (!db.isOpen()) await db.open()
    for (const t of db.tables) await t.clear()
  })

  afterEach(() => destroyListeners())

  // ── fetchFlags ──────────────────────────────────────────────────────────

  describe('fetchFlags', () => {
    it('fetches flags from API and updates state', async () => {
      const apiFlags = { ...DEFAULTS, analytics: false }
      api.get.mockResolvedValue({ data: apiFlags })

      const store = useFeatureFlagsStore()
      await store.fetchFlags()

      expect(api.get).toHaveBeenCalledWith('/feature-flags', { timeout: 8000 })
      expect(store.flags.analytics).toBe(false)
      expect(store.flags.breeding).toBe(true)
    })

    it('persists fetched flags to IndexedDB', async () => {
      api.get.mockResolvedValue({ data: DEFAULTS })

      const store = useFeatureFlagsStore()
      await store.fetchFlags()

      expect(await db.featureFlags.orderBy('key').toArray()).toEqual([
        { key: 'analytics', enabled: true },
        { key: 'breeding', enabled: true },
        { key: 'healthIssues', enabled: true },
        { key: 'milkRecording', enabled: true },
        { key: 'treatments', enabled: true },
      ])
    })

    it('falls back to IndexedDB when API fails', async () => {
      api.get.mockRejectedValue(new Error('Network error'))
      await db.featureFlags.bulkPut([
        { key: 'breeding', enabled: false },
        { key: 'milkRecording', enabled: true },
        { key: 'healthIssues', enabled: true },
        { key: 'treatments', enabled: false },
        { key: 'analytics', enabled: true },
      ])

      const store = useFeatureFlagsStore()
      await store.fetchFlags()

      expect(store.flags.breeding).toBe(false)
      expect(store.flags.treatments).toBe(false)
      expect(store.flags.milkRecording).toBe(true)
    })

    it('falls back to defaults when both API and IndexedDB fail', async () => {
      api.get.mockRejectedValue(new Error('Network error'))

      const store = useFeatureFlagsStore()
      await store.fetchFlags()

      expect(store.flags).toEqual(DEFAULTS)
    })

    it('sets loading true during fetch, false after', async () => {
      let resolveRequest
      api.get.mockReturnValue(
        new Promise((resolve) => {
          resolveRequest = () => resolve({ data: DEFAULTS })
        })
      )

      const store = useFeatureFlagsStore()
      const p = store.fetchFlags()
      expect(store.loading).toBe(true)

      resolveRequest()
      await p
      expect(store.loading).toBe(false)
    })
  })

  // ── updateFlag ──────────────────────────────────────────────────────────

  describe('updateFlag', () => {
    it('calls PATCH and updates state', async () => {
      const updated = { ...DEFAULTS, breeding: false }
      api.patch.mockResolvedValue({ data: updated })

      const store = useFeatureFlagsStore()
      await store.updateFlag('breeding', false)

      expect(api.patch).toHaveBeenCalledWith('/feature-flags', { breeding: false })
      expect(store.flags.breeding).toBe(false)
    })

    it('persists updated flags to IndexedDB', async () => {
      const updated = { ...DEFAULTS, analytics: false }
      api.patch.mockResolvedValue({ data: updated })

      const store = useFeatureFlagsStore()
      await store.updateFlag('analytics', false)

      expect((await db.featureFlags.get('analytics'))?.enabled).toBe(false)
    })

    it('reverts state on API failure', async () => {
      api.patch.mockRejectedValue(new Error('Server error'))

      const store = useFeatureFlagsStore()
      expect(store.flags.breeding).toBe(true)

      await expect(store.updateFlag('breeding', false)).rejects.toThrow()
      expect(store.flags.breeding).toBe(true)
    })
  })

  // ── Phone first (Phase 26.3) ────────────────────────────────────────────

  describe('phone first', () => {
    const stored = async (overrides: Record<string, boolean> = {}) =>
      db.featureFlags.bulkPut(
        Object.entries({ ...DEFAULTS, ...overrides }).map(([key, enabled]) => ({ key, enabled }))
      )

    it('a module switched off shows as off before the server has answered', async () => {
      await stored({ treatments: false })
      api.get.mockReturnValue(new Promise(() => {}))

      const store = useFeatureFlagsStore()
      store.fetchFlags()
      await vi.waitFor(() => expect(store.flags.treatments).toBe(false))
      expect(store.flags.breeding).toBe(true)
    })

    it('weak signal: the stored flags are used and no request is made', async () => {
      await stored({ analytics: false })
      connection.value = 'weak'

      const store = useFeatureFlagsStore()
      await store.fetchFlags()

      expect(api.get).not.toHaveBeenCalled()
      expect(store.flags.analytics).toBe(false)
    })

    it('nothing stored and weak: asks the server anyway, defaults while it has not answered', async () => {
      connection.value = 'weak'
      api.get.mockResolvedValue({ data: { ...DEFAULTS, breeding: false } })

      const store = useFeatureFlagsStore()
      expect(store.flags.breeding).toBe(true)
      await store.fetchFlags()

      expect(store.flags.breeding).toBe(false)
    })

    it("the server's answer replaces the stored flags and is stored", async () => {
      await stored({ healthIssues: false })
      api.get.mockResolvedValue({ data: { ...DEFAULTS, healthIssues: true, analytics: false } })

      const store = useFeatureFlagsStore()
      await store.fetchFlags()
      await vi.waitFor(() => expect(store.loading).toBe(false))

      expect(store.flags.healthIssues).toBe(true)
      expect(store.flags.analytics).toBe(false)
      expect((await db.featureFlags.get('analytics'))?.enabled).toBe(false)
    })

    it('a flag just switched is not undone by an older answer', async () => {
      await stored()
      let answer!: (v: unknown) => void
      api.get.mockReturnValue(new Promise((resolve) => (answer = resolve)))
      api.patch.mockResolvedValue({ data: { ...DEFAULTS, breeding: false } })

      const store = useFeatureFlagsStore()
      store.fetchFlags()
      await vi.waitFor(() => expect(api.get).toHaveBeenCalled())
      await store.updateFlag('breeding', false)

      // The answer was asked for before the switch: it still says breeding is on
      answer({ data: { ...DEFAULTS, analytics: false } })
      await vi.waitFor(() => expect(store.loading).toBe(false))

      expect(store.flags.breeding).toBe(false)
      expect(store.flags.analytics).toBe(false)
      expect((await db.featureFlags.get('breeding'))?.enabled).toBe(false)
    })
  })
})
