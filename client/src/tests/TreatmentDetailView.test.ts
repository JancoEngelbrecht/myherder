import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import TreatmentDetailView from '../views/TreatmentDetailView.vue'

// Router mock
let mockRouteParams = {}
let mockRouteQuery: Record<string, string> = {}
const mockRouter = { push: vi.fn(), back: vi.fn() }
vi.mock('vue-router', () => ({
  useRoute: () => ({ params: mockRouteParams, query: mockRouteQuery }),
  useRouter: () => mockRouter,
}))

// API mock
const mockGet = vi.fn()
const mockPost = vi.fn()
const mockPatch = vi.fn()
const mockDelete = vi.fn()
vi.mock('../services/api', () => ({
  default: {
    get: (...args) => mockGet(...args),
    post: (...args) => mockPost(...args),
    patch: (...args) => mockPatch(...args),
    delete: (...args) => mockDelete(...args),
  },
}))

// SyncManager mock
vi.mock('../services/syncManager', () => {
  const { ref } = require('vue')
  return {
    isOnline: ref(true),
    pendingCount: ref(0),
    isSyncing: ref(false),
    lastSyncTime: ref(null),
    failedItems: ref([]),
    conflicts: ref([]),
    waitingItems: ref([]),
    MAX_ATTEMPTS: 5,
    hasPending: vi.fn().mockResolvedValue(false),
    dismissConflict: vi.fn(),
    clearConflicts: vi.fn(),
    sync: vi.fn(),
    initialSync: vi.fn(),
    getPending: vi.fn().mockResolvedValue([]),
    init: vi.fn(),
    destroyListeners: vi.fn(),
    isOfflineError: vi.fn().mockReturnValue(false),
    enqueue: vi.fn(),
    dequeueByEntityId: vi.fn(),
  }
})

// IndexedDB mock
vi.mock('../db/indexedDB', () => ({
  default: {
    cows: {
      bulkPut: vi.fn(),
      put: vi.fn(),
      get: vi.fn(),
      toArray: vi.fn().mockResolvedValue([]),
      orderBy: vi.fn().mockReturnValue({
        reverse: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }),
      }),
    },
    treatments: {
      bulkPut: vi.fn(),
      put: vi.fn(),
      get: vi.fn(),
      delete: vi.fn(),
      toArray: vi.fn().mockResolvedValue([]),
      where: vi.fn().mockReturnValue({
        equals: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }),
      }),
    },
    healthIssues: {
      bulkPut: vi.fn(),
      put: vi.fn(),
      get: vi.fn(),
      delete: vi.fn(),
      toArray: vi.fn().mockResolvedValue([]),
      where: vi.fn().mockReturnValue({
        equals: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }),
      }),
    },
    breedingEvents: {
      bulkPut: vi.fn(),
      put: vi.fn(),
      get: vi.fn(),
      delete: vi.fn(),
      toArray: vi.fn().mockResolvedValue([]),
      where: vi.fn().mockReturnValue({
        equals: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }),
      }),
      orderBy: vi.fn().mockReturnValue({
        reverse: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }),
      }),
    },
    issueTypes: {
      bulkPut: vi.fn(),
      put: vi.fn(),
      toArray: vi.fn().mockResolvedValue([]),
    },
    breedTypes: {
      bulkPut: vi.fn(),
      put: vi.fn(),
      toArray: vi.fn().mockResolvedValue([]),
    },
    medications: {
      bulkPut: vi.fn(),
      put: vi.fn(),
      toArray: vi.fn().mockResolvedValue([]),
    },
    featureFlags: {
      put: vi.fn().mockResolvedValue(undefined),
      toArray: vi.fn().mockResolvedValue([]),
    },
    auth: {
      get: vi.fn().mockResolvedValue(null),
      put: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
    },
    syncQueue: {
      where: vi.fn().mockReturnValue({
        aboveOrEqual: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }),
      }),
      bulkDelete: vi.fn(),
    },
  },
}))

const stubs = {
  SyncIndicator: true,
  SyncPanel: true,
  RouterLink: { template: '<a v-bind="$attrs"><slot /></a>' },
  ConfirmDialog: true,
  TeatSelector: true,
  AppHeader: { template: '<div class="app-header"><slot /></div>' },
}

const MOCK_TREATMENT = {
  id: 'tx-1',
  animal_id: 'cow-1',
  tag_number: '001',
  animal_name: 'Bessie',
  medication_name: 'Pen-Strep',
  dosage: '10ml',
  cost: 150.5,
  treatment_date: '2024-01-15T10:00:00Z',
  administered_by_name: 'Admin',
  is_vet_visit: true,
  vet_name: 'Dr Smith',
  withdrawal_end_milk: '2024-01-20T10:00:00Z',
  withdrawal_end_meat: '2024-01-25T10:00:00Z',
  notes: 'Follow-up in 3 days',
}

describe('TreatmentDetailView', () => {
  let treatmentsStore, authStore

  beforeEach(async () => {
    vi.clearAllMocks()
    mockRouteParams = { id: 'tx-1' }
    mockRouteQuery = {}
    setActivePinia(createPinia())

    const { useTreatmentsStore } = await import('../stores/treatments')
    const { useAuthStore } = await import('../stores/auth')

    treatmentsStore = useTreatmentsStore()
    authStore = useAuthStore()

    authStore.user = { id: 'user-1', role: 'admin', permissions: [] }

    vi.spyOn(treatmentsStore, 'fetchOne').mockResolvedValue(MOCK_TREATMENT)
  })

  it('renders treatment info (medication, dosage, cost)', async () => {
    treatmentsStore.fetchOne = vi.fn().mockResolvedValue(MOCK_TREATMENT)
    const wrapper = mount(TreatmentDetailView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).toContain('Pen-Strep')
    expect(wrapper.text()).toContain('10ml')
    expect(wrapper.text()).toContain('Bessie')
  })

  it('shows withdrawal dates when present', async () => {
    treatmentsStore.fetchOne = vi.fn().mockResolvedValue(MOCK_TREATMENT)
    const wrapper = mount(TreatmentDetailView, { global: { stubs } })
    await flushPromises()
    const html = wrapper.html()
    // Withdrawal section should be present since both dates are set
    expect(html.toLowerCase()).toMatch(/withdrawal|milk|meat/i)
  })

  it('shows vet info when is_vet_visit is true', async () => {
    treatmentsStore.fetchOne = vi.fn().mockResolvedValue(MOCK_TREATMENT)
    const wrapper = mount(TreatmentDetailView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).toContain('Dr Smith')
  })

  it('delete button visible for admin only', async () => {
    // Admin sees delete (user already set to admin in beforeEach)
    treatmentsStore.fetchOne = vi.fn().mockResolvedValue(MOCK_TREATMENT)
    const adminWrapper = mount(TreatmentDetailView, { global: { stubs } })
    await flushPromises()
    const adminHtml = adminWrapper.html()
    const adminHasDelete =
      adminHtml.toLowerCase().includes('delete') ||
      adminWrapper.findAll('button').some((b) => b.text().toLowerCase().includes('delete'))
    expect(adminHasDelete).toBe(true)

    // Worker does not see delete
    vi.clearAllMocks()
    setActivePinia(createPinia())
    const { useTreatmentsStore: useTx2 } = await import('../stores/treatments')
    const { useAuthStore: useAuth2 } = await import('../stores/auth')
    const tx2 = useTx2()
    const auth2 = useAuth2()
    auth2.user = { id: 'user-2', role: 'worker', permissions: [] }
    vi.spyOn(tx2, 'fetchOne').mockResolvedValue(MOCK_TREATMENT)
    const workerWrapper = mount(TreatmentDetailView, { global: { stubs } })
    await flushPromises()
    const workerDeleteButtons = workerWrapper
      .findAll('button')
      .filter((b) => b.text().toLowerCase().includes('delete'))
    expect(workerDeleteButtons.length).toBe(0)
  })

  describe('batch', () => {
    const BATCH = { ...MOCK_TREATMENT, batch_id: 'batch-1', batch_size: 12 }

    it('shows the batch info and a delete button to an admin', async () => {
      treatmentsStore.fetchOne = vi.fn().mockResolvedValue(BATCH)
      const wrapper = mount(TreatmentDetailView, { global: { stubs } })
      await flushPromises()
      expect(wrapper.find('[data-test="batch-info"]').exists()).toBe(true)
      expect(wrapper.find('[data-test="delete-batch"]').exists()).toBe(true)
    })

    it('shows the info but no button to a worker', async () => {
      authStore.user = { id: 'user-2', role: 'worker', permissions: [] }
      treatmentsStore.fetchOne = vi.fn().mockResolvedValue(BATCH)
      const wrapper = mount(TreatmentDetailView, { global: { stubs } })
      await flushPromises()
      expect(wrapper.find('[data-test="batch-info"]').exists()).toBe(true)
      expect(wrapper.find('[data-test="delete-batch"]').exists()).toBe(false)
    })

    it('shows no batch block for a single treatment', async () => {
      treatmentsStore.fetchOne = vi.fn().mockResolvedValue(MOCK_TREATMENT)
      const wrapper = mount(TreatmentDetailView, { global: { stubs } })
      await flushPromises()
      expect(wrapper.find('[data-test="batch-info"]').exists()).toBe(false)
    })

    it('confirming removes the whole batch and goes back', async () => {
      treatmentsStore.fetchOne = vi.fn().mockResolvedValue(BATCH)
      treatmentsStore.removeBatch = vi.fn().mockResolvedValue({ count: 12 })
      const wrapper = mount(TreatmentDetailView, { global: { stubs } })
      await flushPromises()
      await wrapper.find('[data-test="delete-batch"]').trigger('click')
      const dialogs = wrapper.findAllComponents({ name: 'ConfirmDialog' })
      expect(dialogs[0].props('show')).toBe(true)
      dialogs[0].vm.$emit('confirm')
      await flushPromises()
      expect(treatmentsStore.removeBatch).toHaveBeenCalledWith('batch-1')
      expect(mockRouter.back).toHaveBeenCalled()
    })
  })

  // ── Phase 28: edit buttons + milk discarded notice ──
  describe('edit', () => {
    const links = (w: any, test: string) => w.findAll(`[data-test="${test}"]`)

    it('an admin can edit; a batch row offers this animal and the whole group', async () => {
      treatmentsStore.fetchOne = vi.fn().mockResolvedValue(MOCK_TREATMENT)
      let wrapper = mount(TreatmentDetailView, { global: { stubs } })
      await flushPromises()
      expect(links(wrapper, 'edit-one')).toHaveLength(1)
      expect(links(wrapper, 'edit-group')).toHaveLength(0)

      treatmentsStore.fetchOne = vi
        .fn()
        .mockResolvedValue({ ...MOCK_TREATMENT, batch_id: 'b-1', batch_size: 3 })
      wrapper = mount(TreatmentDetailView, { global: { stubs } })
      await flushPromises()
      expect(links(wrapper, 'edit-one')[0].text()).toContain('treatments.editThis')
      expect(links(wrapper, 'edit-group')[0].attributes('to')).toBe('/treatments/tx-1/edit?group=1')
    })

    it('a worker edits only what they gave; the group only when every row is theirs', async () => {
      authStore.user = { id: 'user-2', role: 'worker', permissions: ['can_log_treatments'] }
      treatmentsStore.fetchOne = vi
        .fn()
        .mockResolvedValue({ ...MOCK_TREATMENT, administered_by: 'someone-else' })
      let wrapper = mount(TreatmentDetailView, { global: { stubs } })
      await flushPromises()
      expect(links(wrapper, 'edit-one')).toHaveLength(0)

      const mine = { ...MOCK_TREATMENT, administered_by: 'user-2', batch_id: 'b-1', batch_size: 2 }
      treatmentsStore.fetchOne = vi.fn().mockResolvedValue(mine)
      vi.spyOn(treatmentsStore, 'rowsOfBatch').mockResolvedValue([
        { id: 'tx-1', administered_by: 'user-2' },
        { id: 'tx-2', administered_by: 'other' },
      ])
      wrapper = mount(TreatmentDetailView, { global: { stubs } })
      await flushPromises()
      expect(links(wrapper, 'edit-one')).toHaveLength(1)
      expect(links(wrapper, 'edit-group')).toHaveLength(0)

      vi.spyOn(treatmentsStore, 'rowsOfBatch').mockResolvedValue([
        { id: 'tx-1', administered_by: 'user-2' },
        { id: 'tx-2', administered_by: 'user-2' },
      ])
      wrapper = mount(TreatmentDetailView, { global: { stubs } })
      await flushPromises()
      expect(links(wrapper, 'edit-group')).toHaveLength(1)
    })

    it('after an edit that discarded milk it says how much, with a link to that milk', async () => {
      mockRouteQuery = { discarded: '3' }
      treatmentsStore.fetchOne = vi.fn().mockResolvedValue(MOCK_TREATMENT)
      const wrapper = mount(TreatmentDetailView, { global: { stubs } })
      await flushPromises()
      const notice = wrapper.find('[data-test="milk-discarded"]')
      expect(notice.text()).toContain('treatments.milkDiscarded')
      expect(notice.find('a').attributes('to')).toBe('/milk/history?animal_id=cow-1')
    })

    it('no notice without discarded milk', async () => {
      treatmentsStore.fetchOne = vi.fn().mockResolvedValue(MOCK_TREATMENT)
      const wrapper = mount(TreatmentDetailView, { global: { stubs } })
      await flushPromises()
      expect(wrapper.find('[data-test="milk-discarded"]').exists()).toBe(false)
    })
  })
})
