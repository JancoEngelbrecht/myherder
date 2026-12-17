import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import AnimalListView from '../views/AnimalListView.vue'
import { useAnimalsStore } from '../stores/animals'
import { useAuthStore } from '../stores/auth'

const mockRouter = { push: vi.fn() }

vi.mock('vue-router', () => ({
  useRouter: () => mockRouter,
  RouterLink: { template: '<a><slot /></a>', props: ['to'] },
}))

vi.mock('../services/api', () => ({
  default: {
    get: vi.fn().mockResolvedValue({ data: [] }),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}))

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

vi.mock('../db/indexedDB', () => ({
  default: {
    animals: {
      bulkPut: vi.fn(),
      put: vi.fn(),
      get: vi.fn(),
      toArray: vi.fn().mockResolvedValue([]),
      orderBy: vi.fn().mockReturnValue({
        reverse: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }),
      }),
    },
    breedTypes: {
      bulkPut: vi.fn(),
      put: vi.fn(),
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

const MOCK_ANIMALS = [
  { id: 'c1', tag_number: '001', name: 'Bessie', status: 'active', sex: 'female' },
  { id: 'c2', tag_number: '002', name: 'Daisy', status: 'dry', sex: 'female' },
  { id: 'c3', tag_number: '003', name: 'Bull', status: 'active', sex: 'male' },
]

const stubs = {
  SyncIndicator: true,
  SyncPanel: true,
  AnimalCard: { template: '<div class="cow-card"><slot /></div>', props: ['cow'] },
  SearchInput: { template: '<input class="search-input" />', emits: ['update:model-value'] },
  PaginationBar: { template: '<div class="pagination" />', props: ['total', 'page', 'limit'] },
}

function setAdmin() {
  const auth = useAuthStore()
  auth.user = { role: 'admin', permissions: [] }
  ;(auth as any).canManageAnimals = true
}

function setWorker() {
  const auth = useAuthStore()
  auth.user = { role: 'worker', permissions: [] }
  ;(auth as any).canManageAnimals = false
}

describe('AnimalListView', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('calls fetchAll on mount', async () => {
    setAdmin()
    const animalsStore = useAnimalsStore()
    vi.spyOn(animalsStore, 'fetchAll').mockResolvedValue()
    animalsStore.animals = MOCK_ANIMALS
    animalsStore.total = 3

    mount(AnimalListView, { global: { stubs } })
    await flushPromises()

    expect(animalsStore.fetchAll).toHaveBeenCalled()
  })

  it('Ready to breed loads every matching animal, without paging', async () => {
    setAdmin()
    const animalsStore = useAnimalsStore()
    const fetchAll = vi.spyOn(animalsStore, 'fetchAll').mockResolvedValue()
    animalsStore.animals = MOCK_ANIMALS
    animalsStore.total = 3

    const wrapper = mount(AnimalListView, { global: { stubs } })
    await flushPromises()
    expect(fetchAll.mock.calls.at(-1)[0]).toMatchObject({ page: 1, limit: 20 })

    await wrapper.find('.advanced-toggle').trigger('click')
    await wrapper.find('.chip-accent').trigger('click')
    await flushPromises()

    const params = fetchAll.mock.calls.at(-1)[0]
    expect(params).not.toHaveProperty('page')
    expect(params).not.toHaveProperty('limit')
  })

  it('renders animal cards for each animal', async () => {
    setAdmin()
    const animalsStore = useAnimalsStore()
    vi.spyOn(animalsStore, 'fetchAll').mockResolvedValue()
    animalsStore.animals = MOCK_ANIMALS
    animalsStore.total = 3

    const wrapper = mount(AnimalListView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.findAll('.cow-card')).toHaveLength(3)
  })

  it('shows loading spinner when store is loading', async () => {
    setAdmin()
    const animalsStore = useAnimalsStore()
    vi.spyOn(animalsStore, 'fetchAll').mockResolvedValue()
    animalsStore.loading = true

    const wrapper = mount(AnimalListView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.find('.spinner').exists()).toBe(true)
  })

  it('shows error state with retry button on error', async () => {
    setAdmin()
    const animalsStore = useAnimalsStore()
    vi.spyOn(animalsStore, 'fetchAll').mockResolvedValue()
    animalsStore.error = 'Network error'
    animalsStore.loading = false

    const wrapper = mount(AnimalListView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.find('.error-state').exists()).toBe(true)
    expect(wrapper.find('.error-state').text()).toContain('Network error')
  })

  it('shows empty state when no animals', async () => {
    setAdmin()
    const animalsStore = useAnimalsStore()
    vi.spyOn(animalsStore, 'fetchAll').mockResolvedValue()
    animalsStore.animals = []
    animalsStore.total = 0
    animalsStore.loading = false

    const wrapper = mount(AnimalListView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.find('.empty-state').exists()).toBe(true)
  })

  it('shows FAB button for admin', async () => {
    setAdmin()
    const animalsStore = useAnimalsStore()
    vi.spyOn(animalsStore, 'fetchAll').mockResolvedValue()
    animalsStore.animals = MOCK_ANIMALS

    const wrapper = mount(AnimalListView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.find('.fab').exists()).toBe(true)
  })

  it('hides FAB button for worker without canManageAnimals', async () => {
    setWorker()
    const animalsStore = useAnimalsStore()
    vi.spyOn(animalsStore, 'fetchAll').mockResolvedValue()
    animalsStore.animals = MOCK_ANIMALS

    const wrapper = mount(AnimalListView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.find('.fab').exists()).toBe(false)
  })

  it('status filter chips rendered with correct count', async () => {
    setAdmin()
    const animalsStore = useAnimalsStore()
    vi.spyOn(animalsStore, 'fetchAll').mockResolvedValue()
    animalsStore.animals = MOCK_ANIMALS

    const wrapper = mount(AnimalListView, { global: { stubs } })
    await flushPromises()

    // 8 status filter chips: all, milking, active, dry, pregnant, sick, sold, dead
    const chipSections = wrapper.findAll('.filter-chips-wrap')
    const statusChips = chipSections[0].findAll('.chip')
    expect(statusChips).toHaveLength(8)
  })

  it('the Melk chip asks the API for animals in milk, not a status', async () => {
    setAdmin()
    const animalsStore = useAnimalsStore()
    const fetchAll = vi.spyOn(animalsStore, 'fetchAll').mockResolvedValue()
    const wrapper = mount(AnimalListView, { global: { stubs } })
    await flushPromises()

    const chips = wrapper.findAll('.filter-chips-wrap')[0].findAll('.chip')
    expect(chips[1].text()).toBe('animals.filterMilking')
    await chips[1].trigger('click')

    const params = fetchAll.mock.calls.at(-1)[0]
    expect(params.in_milk).toBe(1)
    expect(params).not.toHaveProperty('status')
  })

  it('All leaves dead animals out; only the Dead chip shows them', async () => {
    setAdmin()
    const animalsStore = useAnimalsStore()
    const fetchAll = vi.spyOn(animalsStore, 'fetchAll').mockResolvedValue()
    const wrapper = mount(AnimalListView, { global: { stubs } })
    await flushPromises()

    expect(fetchAll.mock.calls.at(-1)[0].exclude_status).toBe('dead')

    const chips = wrapper.findAll('.filter-chips-wrap')[0].findAll('.chip')
    const deadChip = chips.find((c) => c.text() === 'animals.filterDead')
    await deadChip.trigger('click')
    const params = fetchAll.mock.calls.at(-1)[0]
    expect(params.status).toBe('dead')
    expect(params).not.toHaveProperty('exclude_status')
  })

  // Phase 24: a farmer searching a tag is looking for one animal, dead or not
  describe('a search finds dead animals too', () => {
    async function mountAndSearch(term: string) {
      setAdmin()
      const animalsStore = useAnimalsStore()
      const fetchAll = vi.spyOn(animalsStore, 'fetchAll').mockResolvedValue()
      const wrapper = mount(AnimalListView, { global: { stubs } })
      await flushPromises()
      return {
        wrapper,
        fetchAll,
        search: async (t = term) => {
          wrapper.findComponent(stubs.SearchInput as any).vm.$emit('update:modelValue', t)
          await flushPromises()
        },
      }
    }

    it('All with a search sends no status filter', async () => {
      const { fetchAll, search } = await mountAndSearch('1513')
      expect(fetchAll.mock.calls.at(-1)[0].exclude_status).toBe('dead')
      await search()
      const params = fetchAll.mock.calls.at(-1)[0]
      expect(params.search).toBe('1513')
      expect(params).not.toHaveProperty('exclude_status')
      expect(params).not.toHaveProperty('status')
    })

    it('clearing the search hides dead animals again', async () => {
      const { fetchAll, search } = await mountAndSearch('1513')
      await search()
      await search('')
      expect(fetchAll.mock.calls.at(-1)[0].exclude_status).toBe('dead')
    })

    it('a status chip with a search keeps that status only', async () => {
      const { wrapper, fetchAll, search } = await mountAndSearch('15')
      const chips = wrapper.findAll('.filter-chips-wrap')[0].findAll('.chip')
      await chips.find((c) => c.text() === 'animals.filterActive').trigger('click')
      await search()
      const params = fetchAll.mock.calls.at(-1)[0]
      expect(params.status).toBe('active')
      expect(params).not.toHaveProperty('exclude_status')
    })
  })

  it('offline, says which filters need a connection (no red error)', async () => {
    setAdmin()
    const animalsStore = useAnimalsStore()
    vi.spyOn(animalsStore, 'fetchAll').mockResolvedValue()
    animalsStore.offlineSkippedFilters = ['dim_min']
    animalsStore.loading = false
    const wrapper = mount(AnimalListView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.find('.offline-note').text()).toBe('animals.offlineFiltersSkipped')
    expect(wrapper.find('.error-state').exists()).toBe(false)
    animalsStore.offlineSkippedFilters = []
  })

  it('hides the Melk chip when the farm does not record milk', async () => {
    setAdmin()
    const { useFeatureFlagsStore } = await import('../stores/featureFlags')
    useFeatureFlagsStore().flags.milkRecording = false
    const animalsStore = useAnimalsStore()
    vi.spyOn(animalsStore, 'fetchAll').mockResolvedValue()
    const wrapper = mount(AnimalListView, { global: { stubs } })
    await flushPromises()

    const chips = wrapper.findAll('.filter-chips-wrap')[0].findAll('.chip')
    expect(chips).toHaveLength(7)
    expect(chips.map((c) => c.text())).not.toContain('animals.filterMilking')
  })

  it('shows herd setup CTA in empty state for admin with no active filters', async () => {
    setAdmin()
    const animalsStore = useAnimalsStore()
    vi.spyOn(animalsStore, 'fetchAll').mockResolvedValue()
    animalsStore.animals = []
    animalsStore.total = 0
    animalsStore.loading = false

    const wrapper = mount(AnimalListView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.find('.herd-setup-cta').exists()).toBe(true)
  })

  it('hides herd setup CTA for worker in empty state', async () => {
    setWorker()
    const animalsStore = useAnimalsStore()
    vi.spyOn(animalsStore, 'fetchAll').mockResolvedValue()
    animalsStore.animals = []
    animalsStore.total = 0
    animalsStore.loading = false

    const wrapper = mount(AnimalListView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.find('.herd-setup-cta').exists()).toBe(false)
  })

  it('hides herd setup CTA for admin when active filters are set', async () => {
    setAdmin()
    const animalsStore = useAnimalsStore()
    vi.spyOn(animalsStore, 'fetchAll').mockResolvedValue()
    animalsStore.animals = []
    animalsStore.total = 0
    animalsStore.loading = false

    const wrapper = mount(AnimalListView, { global: { stubs } })
    await flushPromises()

    // Simulate clicking the "active" status filter chip
    const chipSections = wrapper.findAll('.filter-chips-wrap')
    const activeChip = chipSections[0].findAll('.chip')[1] // index 1 = 'active'
    await activeChip.trigger('click')
    await flushPromises()

    expect(wrapper.find('.herd-setup-cta').exists()).toBe(false)
  })
})
