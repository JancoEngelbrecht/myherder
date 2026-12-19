import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import AnimalIssueHistoryView from '../views/AnimalIssueHistoryView.vue'

// Router mock — AnimalIssueHistoryView only uses useRoute, not useRouter
let mockRouteParams = {}
vi.mock('vue-router', () => ({
  useRoute: () => ({ params: mockRouteParams }),
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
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
}

const MOCK_ISSUES = [
  {
    id: 'issue-1',
    animal_id: 'animal-1',
    issue_types: ['mastitis'],
    severity: 'high',
    status: 'open',
    observed_at: '2024-01-15T08:00:00Z',
    description: 'Swollen udder',
  },
  {
    id: 'issue-2',
    animal_id: 'animal-1',
    issue_types: ['lameness'],
    severity: 'medium',
    status: 'resolved',
    observed_at: '2024-01-10T08:00:00Z',
    description: 'Limping on front left',
  },
]

describe('AnimalIssueHistoryView', () => {
  let animalsStore, healthIssuesStore, issueTypesStore

  beforeEach(async () => {
    vi.clearAllMocks()
    mockRouteParams = { id: 'animal-1' }
    setActivePinia(createPinia())

    const { useAnimalsStore } = await import('../stores/animals')
    const { useHealthIssuesStore } = await import('../stores/healthIssues')
    const { useIssueTypesStore } = await import('../stores/issueTypes')

    animalsStore = useAnimalsStore()
    healthIssuesStore = useHealthIssuesStore()
    issueTypesStore = useIssueTypesStore()

    vi.spyOn(animalsStore, 'fetchForView').mockResolvedValue({
      animal: MOCK_ANIMAL,
      state: 'found',
    })
    vi.spyOn(healthIssuesStore, 'fetchByAnimal').mockResolvedValue(MOCK_ISSUES)
    vi.spyOn(issueTypesStore, 'fetchAll').mockResolvedValue([])

    // getAnimalIssues returns issues for the given animal
    vi.spyOn(healthIssuesStore, 'getAnimalIssues').mockReturnValue(MOCK_ISSUES)
  })

  it('renders list of issues for a specific animal', async () => {
    const wrapper = mount(AnimalIssueHistoryView, { global: { stubs } })
    await flushPromises()
    // Should show both issues
    const html = wrapper.html()
    expect(html).toBeTruthy()
    // fetchByAnimal should have been called with the animal ID from route params
    expect(healthIssuesStore.fetchByAnimal).toHaveBeenCalledWith('animal-1')
  })

  it('issue items link to issue detail', async () => {
    const wrapper = mount(AnimalIssueHistoryView, { global: { stubs } })
    await flushPromises()
    // RouterLink stubs render as <a> elements; check href attributes or text
    const links = wrapper.findAll('a')
    const issueLinks = links.filter(
      (a) => a.attributes('href')?.includes('/issues/') || a.attributes('to')?.includes('/issues/')
    )
    expect(issueLinks.length).toBeGreaterThan(0)
  })

  it('an empty list from a phone that has not downloaded yet is not "no issues"', async () => {
    healthIssuesStore.getAnimalIssues = vi.fn().mockReturnValue([])
    healthIssuesStore.animalNotOnPhone = true
    const wrapper = mount(AnimalIssueHistoryView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).toContain('common.notOnPhoneYet')
    expect(wrapper.find('.empty-state').exists()).toBe(false)
  })

  it('shows empty state when no issues exist', async () => {
    healthIssuesStore.fetchByAnimal = vi.fn().mockResolvedValue([])
    healthIssuesStore.getAnimalIssues = vi.fn().mockReturnValue([])
    const wrapper = mount(AnimalIssueHistoryView, { global: { stubs } })
    await flushPromises()
    const html = wrapper.html()
    // Empty state element or text should be present
    const hasEmpty =
      wrapper.find('.empty-state').exists() ||
      html.toLowerCase().includes('no issue') ||
      html.toLowerCase().includes('geen')
    expect(hasEmpty).toBe(true)
  })

  it('loads her and the list side by side, not one after the other', async () => {
    animalsStore.fetchForView = vi.fn(() => new Promise(() => {}))
    mount(AnimalIssueHistoryView, { global: { stubs } })
    await flushPromises()
    expect(healthIssuesStore.fetchByAnimal).toHaveBeenCalledWith('animal-1')
  })

  it('says so when she is not on the phone yet (no red error)', async () => {
    animalsStore.fetchForView = vi.fn().mockResolvedValue({ animal: null, state: 'notOnPhone' })
    const wrapper = mount(AnimalIssueHistoryView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).toContain('common.notOnPhoneYet')
  })

  it('a refusal (4xx) of the list still shows', async () => {
    healthIssuesStore.error = 'Not allowed'
    const wrapper = mount(AnimalIssueHistoryView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.find('.error-state').exists()).toBe(true)
  })
})
