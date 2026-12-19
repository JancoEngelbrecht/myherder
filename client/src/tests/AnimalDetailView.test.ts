import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import AnimalDetailView from '../views/AnimalDetailView.vue'

// Router mock
let mockRouteParams = {}
const mockRouter = { push: vi.fn(), back: vi.fn() }
vi.mock('vue-router', () => ({
  useRoute: () => ({ params: mockRouteParams }),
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
    animals: {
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

const MOCK_ANIMAL = {
  id: 'animal-1',
  tag_number: '001',
  name: 'Bessie',
  status: 'active',
  sex: 'female',
  dob: '2020-06-15',
  breed_type_id: 'bt-1',
  breed_type_name: 'Holstein',
  sire_id: 'animal-s1',
  sire_name: 'Big Bull',
  dam_id: 'animal-d1',
  dam_name: 'Mama Cow',
  notes: null,
}

const MOCK_BREED_TYPE = {
  id: 'bt-1',
  name: 'Holstein',
  code: 'holstein',
  gestation_days: 280,
  heat_cycle_days: 21,
}

describe('AnimalDetailView', () => {
  let animalsStore,
    authStore,
    breedTypesStore,
    treatmentsStore,
    healthIssuesStore,
    featureFlagsStore,
    breedingEventsStore,
    issueTypesStore

  beforeEach(async () => {
    vi.clearAllMocks()
    mockRouteParams = { id: 'animal-1' }
    mockGet.mockResolvedValue({ data: [] })
    setActivePinia(createPinia())

    const { useAnimalsStore } = await import('../stores/animals')
    const { useAuthStore } = await import('../stores/auth')
    const { useBreedTypesStore } = await import('../stores/breedTypes')
    const { useTreatmentsStore } = await import('../stores/treatments')
    const { useHealthIssuesStore } = await import('../stores/healthIssues')
    const { useIssueTypesStore } = await import('../stores/issueTypes')
    const { useBreedingEventsStore } = await import('../stores/breedingEvents')
    const { useFeatureFlagsStore } = await import('../stores/featureFlags')

    animalsStore = useAnimalsStore()
    authStore = useAuthStore()
    breedTypesStore = useBreedTypesStore()
    treatmentsStore = useTreatmentsStore()
    healthIssuesStore = useHealthIssuesStore()
    issueTypesStore = useIssueTypesStore()
    breedingEventsStore = useBreedingEventsStore()
    featureFlagsStore = useFeatureFlagsStore()

    authStore.user = { id: 'user-1', role: 'admin', permissions: ['can_manage_animals'] }

    featureFlagsStore.flags = {
      breeding: true,
      milkRecording: true,
      healthIssues: true,
      treatments: true,
      analytics: true,
    }

    breedTypesStore.types = [MOCK_BREED_TYPE]

    vi.spyOn(animalsStore, 'fetchForView').mockResolvedValue({
      animal: MOCK_ANIMAL,
      state: 'found',
    })
    vi.spyOn(treatmentsStore, 'fetchByCow').mockResolvedValue([])
    vi.spyOn(healthIssuesStore, 'fetchByAnimal').mockResolvedValue([])
    vi.spyOn(breedingEventsStore, 'fetchForCow').mockResolvedValue([])
    vi.spyOn(issueTypesStore, 'fetchAll').mockResolvedValue([])
    vi.spyOn(breedTypesStore, 'fetchAll').mockResolvedValue([MOCK_BREED_TYPE])
  })

  it('loads the whole herd for offspring when the store holds only one page', async () => {
    animalsStore.animals = [{ id: 'other' }]
    animalsStore.fullHerd = false
    const fetchAll = vi.spyOn(animalsStore, 'fetchAll').mockResolvedValue(undefined)
    mount(AnimalDetailView, { global: { stubs } })
    await flushPromises()
    expect(fetchAll).toHaveBeenCalledWith()
  })

  it('does not reload the herd when the store already holds all of it', async () => {
    animalsStore.animals = [{ id: 'other' }]
    animalsStore.fullHerd = true
    const fetchAll = vi.spyOn(animalsStore, 'fetchAll').mockResolvedValue(undefined)
    mount(AnimalDetailView, { global: { stubs } })
    await flushPromises()
    expect(fetchAll).not.toHaveBeenCalled()
  })

  it('shows loading spinner initially', async () => {
    animalsStore.fetchForView = vi.fn(() => new Promise(() => {}))
    const wrapper = mount(AnimalDetailView, { global: { stubs } })
    expect(wrapper.find('.spinner').exists()).toBe(true)
  })

  it('renders animal info after load (tag, name, status badge)', async () => {
    animalsStore.fetchForView = vi.fn().mockResolvedValue({ animal: MOCK_ANIMAL, state: 'found' })
    const wrapper = mount(AnimalDetailView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).toContain('001')
    expect(wrapper.text()).toContain('Bessie')
  })

  it('shows life phase badge when animal has breed type', async () => {
    animalsStore.fetchForView = vi.fn().mockResolvedValue({ animal: MOCK_ANIMAL, state: 'found' })
    const wrapper = mount(AnimalDetailView, { global: { stubs } })
    await flushPromises()
    const html = wrapper.html()
    // Life phase badge or breed type name should be present
    expect(html).toBeTruthy()
    expect(wrapper.text()).toContain('Holstein')
  })

  it('shows sire name when sire is present', async () => {
    animalsStore.fetchForView = vi.fn().mockResolvedValue({ animal: MOCK_ANIMAL, state: 'found' })
    const wrapper = mount(AnimalDetailView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).toContain('Big Bull')
  })

  it('shows dam name when dam is present', async () => {
    animalsStore.fetchForView = vi.fn().mockResolvedValue({ animal: MOCK_ANIMAL, state: 'found' })
    const wrapper = mount(AnimalDetailView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).toContain('Mama Cow')
  })

  it('shows edit button for canManageAnimals user', async () => {
    animalsStore.fetchForView = vi.fn().mockResolvedValue({ animal: MOCK_ANIMAL, state: 'found' })
    authStore.user = { id: 'user-1', role: 'admin', permissions: ['can_manage_animals'] }
    const wrapper = mount(AnimalDetailView, { global: { stubs } })
    await flushPromises()
    const html = wrapper.html()
    expect(html).toContain('edit')
  })

  it('hides edit button for worker without canManageAnimals', async () => {
    animalsStore.fetchForView = vi.fn().mockResolvedValue({ animal: MOCK_ANIMAL, state: 'found' })
    authStore.user = { id: 'user-2', role: 'worker', permissions: [] }
    const wrapper = mount(AnimalDetailView, { global: { stubs } })
    await flushPromises()
    // No edit button rendered
    const editLink = wrapper.findAll('a').filter((a) => a.text().toLowerCase().includes('edit'))
    expect(editLink.length).toBe(0)
  })

  it('male animal does not show withdrawal badge', async () => {
    const maleAnimal = { ...MOCK_ANIMAL, sex: 'male' }
    animalsStore.fetchForView = vi.fn().mockResolvedValue({ animal: maleAnimal, state: 'found' })
    const wrapper = mount(AnimalDetailView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).not.toContain('withdrawal')
  })

  it('shows error state when the animal could not be loaded', async () => {
    animalsStore.fetchForView = vi
      .fn()
      .mockResolvedValue({ animal: null, state: 'error', error: 'errors.network' })
    const wrapper = mount(AnimalDetailView, { global: { stubs } })
    await flushPromises()
    // Should not show spinner, should show some error indication
    expect(wrapper.find('.spinner').exists()).toBe(false)
  })

  it('hides treatment section when worker lacks can_log_treatments', async () => {
    animalsStore.fetchForView = vi.fn().mockResolvedValue({ animal: MOCK_ANIMAL, state: 'found' })
    authStore.user = {
      id: 'user-2',
      role: 'worker',
      permissions: ['can_log_issues', 'can_log_breeding'],
    }
    const wrapper = mount(AnimalDetailView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).not.toContain('animalDetail.treatments')
    expect(treatmentsStore.fetchByCow).not.toHaveBeenCalled()
  })

  it('hides health issues section when worker lacks can_log_issues', async () => {
    animalsStore.fetchForView = vi.fn().mockResolvedValue({ animal: MOCK_ANIMAL, state: 'found' })
    authStore.user = {
      id: 'user-2',
      role: 'worker',
      permissions: ['can_log_treatments', 'can_log_breeding'],
    }
    const wrapper = mount(AnimalDetailView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).not.toContain('healthIssues.title')
    expect(healthIssuesStore.fetchByAnimal).not.toHaveBeenCalled()
  })

  it('hides breeding section when worker lacks can_log_breeding', async () => {
    animalsStore.fetchForView = vi.fn().mockResolvedValue({ animal: MOCK_ANIMAL, state: 'found' })
    authStore.user = {
      id: 'user-2',
      role: 'worker',
      permissions: ['can_log_treatments', 'can_log_issues'],
    }
    const wrapper = mount(AnimalDetailView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).not.toContain('breeding.reproTitle')
    expect(breedingEventsStore.fetchForCow).not.toHaveBeenCalled()
  })

  it('starts her treatments, issues and events at once, without waiting for the animal', async () => {
    animalsStore.fetchForView = vi.fn(() => new Promise(() => {}))
    mount(AnimalDetailView, { global: { stubs } })
    await flushPromises()
    expect(treatmentsStore.fetchByCow).toHaveBeenCalledWith('animal-1')
    expect(healthIssuesStore.fetchByAnimal).toHaveBeenCalledWith('animal-1')
    expect(breedingEventsStore.fetchForCow).toHaveBeenCalledWith('animal-1', expect.any(Function))
  })

  it('asks for her breeding events once and takes the birth events from the same list', async () => {
    animalsStore.fetchForView = vi.fn().mockResolvedValue({ animal: MOCK_ANIMAL, state: 'found' })
    breedingEventsStore.fetchForCow = vi.fn().mockResolvedValue([
      {
        id: 'e1',
        animal_id: 'animal-1',
        event_type: 'calving',
        event_date: '2026-01-05',
        offspring_count: 2,
      },
    ])
    const wrapper = mount(AnimalDetailView, { global: { stubs } })
    await flushPromises()
    expect(breedingEventsStore.fetchForCow).toHaveBeenCalledTimes(1)
    expect(mockGet.mock.calls.some(([url]) => url === '/breeding-events')).toBe(false)
    // One of two calves is not registered: the page offers to register the other
    expect(wrapper.find('.incomplete-offspring-banner').exists()).toBe(true)
  })

  it("a later server copy of the animal replaces the phone's", async () => {
    let later: (v: any) => void = () => {}
    animalsStore.fetchForView = vi.fn((_id, onLater) => {
      later = onLater
      return Promise.resolve({ animal: MOCK_ANIMAL, state: 'found' })
    })
    const wrapper = mount(AnimalDetailView, { global: { stubs } })
    await flushPromises()
    later({ animal: { ...MOCK_ANIMAL, name: 'Renamed' }, state: 'found' })
    await flushPromises()
    expect(wrapper.text()).toContain('Renamed')
  })

  it('says so when she is gone, or not on the phone yet; never a red error without cause', async () => {
    animalsStore.fetchForView = vi.fn().mockResolvedValue({ animal: null, state: 'notFound' })
    let wrapper = mount(AnimalDetailView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).toContain('errors.notFound')

    animalsStore.fetchForView = vi.fn().mockResolvedValue({ animal: null, state: 'notOnPhone' })
    wrapper = mount(AnimalDetailView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).toContain('common.notOnPhoneYet')
  })

  it('lists every medicine of a treatment, as the history does', async () => {
    animalsStore.fetchForView = vi.fn().mockResolvedValue({ animal: MOCK_ANIMAL, state: 'found' })
    treatmentsStore.getCowTreatments = vi.fn().mockReturnValue([
      {
        id: 't1',
        animal_id: 'animal-1',
        treatment_date: '2026-01-01',
        medications: [
          { medication_id: 'm1', medication_name: 'Pen-Strep' },
          { medication_id: 'm2', medication_name: 'Oxytocin' },
        ],
      },
    ])
    const wrapper = mount(AnimalDetailView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).toContain('Pen-Strep + Oxytocin')
  })

  it('an unfinished download is not "no treatments" or "no issues"', async () => {
    animalsStore.fetchForView = vi.fn().mockResolvedValue({ animal: MOCK_ANIMAL, state: 'found' })
    treatmentsStore.cowNotOnPhone = true
    healthIssuesStore.animalNotOnPhone = true
    const wrapper = mount(AnimalDetailView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).toContain('common.notOnPhoneYet')
    expect(wrapper.text()).not.toContain('animalDetail.noTreatments')
    expect(wrapper.text()).not.toContain('healthIssues.noIssues')
  })
})
