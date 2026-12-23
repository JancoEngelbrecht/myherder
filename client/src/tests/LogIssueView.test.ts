import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'

// ── Mocks ────────────────────────────────────────────────────────────────────

const mockPush = vi.fn()
const mockReplace = vi.fn()
let mockRouteQuery = {}
let mockRouteParams: Record<string, string> = {}

vi.mock('vue-router', () => ({
  useRoute: () => ({
    get params() {
      return mockRouteParams
    },
    get query() {
      return mockRouteQuery
    },
  }),
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
  RouterLink: { template: '<a><slot /></a>', props: ['to'] },
}))

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

vi.mock('../services/syncManager', () => {
  const { ref } = require('vue')
  return {
    isOnline: ref(true),
    connection: { value: 'online' },
    noteUnreachable: vi.fn(),
    cacheServerRows: vi.fn().mockResolvedValue(undefined),
    queuedChanges: vi.fn().mockResolvedValue({ ids: new Set(), deleted: new Set() }),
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
    animals: { toArray: vi.fn().mockResolvedValue([]), bulkPut: vi.fn(), put: vi.fn() },
    issueTypes: {
      toArray: vi.fn().mockResolvedValue([]),
      bulkPut: vi.fn(),
      put: vi.fn(),
      get: vi.fn(),
      delete: vi.fn(),
    },
    healthIssues: {
      toArray: vi.fn().mockResolvedValue([]),
      bulkPut: vi.fn(),
      put: vi.fn(),
      get: vi.fn(),
      delete: vi.fn(),
      where: vi.fn().mockReturnValue({
        equals: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }),
      }),
    },
    featureFlags: { toArray: vi.fn().mockResolvedValue([]), put: vi.fn(), bulkPut: vi.fn() },
    syncQueue: { toArray: vi.fn().mockResolvedValue([]) },
  },
}))

vi.mock('../utils/apiError', () => ({
  extractApiError: vi.fn((err) => err.message || 'Error'),
  resolveError: vi.fn((msg) => msg),
}))

import LogIssueView from '../views/LogIssueView.vue'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import { createPinia, setActivePinia } from 'pinia'

const api = _api as unknown as MockedApi

// ── Helpers ──────────────────────────────────────────────────────────────────

const ISSUE_TYPES = [
  {
    id: 'it-1',
    code: 'mastitis',
    name: 'Mastitis',
    emoji: '🩺',
    is_active: 1,
    requires_teat_selection: true,
    sort_order: 0,
  },
  {
    id: 'it-2',
    code: 'lameness',
    name: 'Lameness',
    emoji: '🦶',
    is_active: 1,
    requires_teat_selection: false,
    sort_order: 1,
  },
  {
    id: 'it-3',
    code: 'bloat',
    name: 'Bloat',
    emoji: '🫧',
    is_active: 1,
    requires_teat_selection: false,
    sort_order: 2,
  },
]

const stubs = {
  AppHeader: {
    template: '<div class="app-header"><slot /></div>',
    props: ['title', 'showBack', 'backTo'],
  },
  AnimalSearchDropdown: {
    template: '<select class="cow-search-dropdown" />',
    props: ['modelValue', 'placeholder', 'error'],
  },
  TeatSelector: {
    template: '<div class="teat-selector" />',
    props: ['modelValue'],
  },
}

function createWrapper() {
  api.get.mockImplementation((url) => {
    if (url === '/issue-types')
      return Promise.resolve({ data: ISSUE_TYPES, headers: { 'x-total-count': '3' } })
    if (url === '/cows') return Promise.resolve({ data: [] })
    if (url.includes('feature-flags'))
      return Promise.resolve({
        data: {
          breeding: true,
          milkRecording: true,
          healthIssues: true,
          treatments: true,
          analytics: true,
        },
      })
    return Promise.resolve({ data: [] })
  })

  return mount(LogIssueView, { global: { stubs } })
}

beforeEach(() => {
  vi.clearAllMocks()
  setActivePinia(createPinia())
  mockRouteQuery = {}
  mockRouteParams = {}
})

// ── Tests ────────────────────────────────────────────────────────────────────

describe('LogIssueView', () => {
  it('renders form with AnimalSearchDropdown', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('form').exists()).toBe(true)
    expect(wrapper.find('.cow-search-dropdown').exists()).toBe(true)
  })

  it('populates issue type buttons from issueTypesStore', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    const buttons = wrapper.findAll('.issue-btn')
    expect(buttons).toHaveLength(3)
    expect(buttons[0].text()).toContain('Mastitis')
    expect(buttons[1].text()).toContain('Lameness')
    expect(buttons[2].text()).toContain('Bloat')
  })

  it('shows TeatSelector when mastitis-type issue selected', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    // Initially no TeatSelector
    expect(wrapper.find('.teat-selector').exists()).toBe(false)

    // Click mastitis button (requires_teat_selection: true)
    await wrapper.findAll('.issue-btn')[0].trigger('click')
    await flushPromises()

    expect(wrapper.find('.teat-selector').exists()).toBe(true)
  })

  it('hides TeatSelector for non-mastitis issues', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    // Click lameness (no teat selection required)
    await wrapper.findAll('.issue-btn')[1].trigger('click')
    await flushPromises()

    expect(wrapper.find('.teat-selector').exists()).toBe(false)
  })

  it('renders severity buttons (low, medium, high)', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    const severityBtns = wrapper.findAll('.severity-btn')
    expect(severityBtns).toHaveLength(3)
  })

  it('validates required cow field — blocks submit without cow', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    // Select an issue type so only cow is missing
    await wrapper.findAll('.issue-btn')[1].trigger('click')
    await flushPromises()

    await wrapper.find('form').trigger('submit')
    await flushPromises()

    // Should not call API
    expect(api.post).not.toHaveBeenCalled()
  })

  it('validates required issue type — blocks submit without issue type', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    await wrapper.find('form').trigger('submit')
    await flushPromises()

    const errors = wrapper.findAll('.field-error')
    expect(errors.length).toBeGreaterThanOrEqual(1)
  })

  it('renders notes textarea', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('textarea').exists()).toBe(true)
  })

  it('renders observed date input', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    // dd/mm/yyyy date + time, prefilled with now; typing a date updates observed_at
    const dateText = wrapper.find('#observed-at')
    expect((dateText.element as HTMLInputElement).value).toMatch(/^\d{2}\/\d{2}\/\d{4}$/)
    expect((wrapper.find('#observed-at-time').element as HTMLInputElement).value).toMatch(
      /^\d{2}:\d{2}$/
    )
    await dateText.setValue('03/02/2026')
    expect((wrapper.vm as any).form.observed_at).toMatch(/^2026-02-03T\d{2}:\d{2}$/)
  })

  it('shows back button via AppHeader', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.app-header').exists()).toBe(true)
  })

  it('pre-fills animal_id from animal_id route query', async () => {
    mockRouteQuery = { animal_id: 'animal-from-query' }

    const wrapper = createWrapper()
    await flushPromises()

    expect((wrapper.vm as any).form.animal_id).toBe('animal-from-query')
  })

  it('D2 backward-compat: pre-fills animal_id from legacy cow_id route query', async () => {
    mockRouteQuery = { cow_id: 'legacy-cow-123' }

    const wrapper = createWrapper()
    await flushPromises()

    expect((wrapper.vm as any).form.animal_id).toBe('legacy-cow-123')
  })

  it('D2 backward-compat: animal_id takes priority over cow_id when both present', async () => {
    mockRouteQuery = { animal_id: 'new-animal-456', cow_id: 'legacy-cow-123' }

    const wrapper = createWrapper()
    await flushPromises()

    expect((wrapper.vm as any).form.animal_id).toBe('new-animal-456')
  })
})

// ── Edit mode (Phase 28) ─────────────────────────────────────────────────────

describe('LogIssueView edit mode', () => {
  const ISSUE = {
    id: 'issue-9',
    animal_id: 'cow-9',
    tag_number: '009',
    animal_name: 'Daisy',
    issue_types: ['mastitis'],
    severity: 'medium',
    affected_teats: ['front_left'],
    description: 'Swollen',
    observed_at: '2026-11-01T06:00:00.000Z',
    status: 'open',
  }

  async function editWrapper() {
    mockRouteParams = { id: 'issue-9' }
    const { useHealthIssuesStore } = await import('../stores/healthIssues')
    const store = useHealthIssuesStore()
    vi.spyOn(store, 'fetchOne').mockResolvedValue({ ...ISSUE })
    const update = vi.spyOn(store, 'update').mockResolvedValue({ ...ISSUE })
    const wrapper = createWrapper()
    await flushPromises()
    return { wrapper, update }
  }

  it('prefills the form and shows the animal read-only', async () => {
    const { wrapper } = await editWrapper()
    expect(wrapper.find('.cow-search-dropdown').exists()).toBe(false)
    expect(wrapper.find('.cow-readonly').text()).toContain('009')
    expect(wrapper.find('.issue-btn.selected').text()).toContain('Mastitis')
    expect(wrapper.find('.severity-btn.selected').classes()).toContain('sev-medium')
    expect((wrapper.find('#description').element as HTMLTextAreaElement).value).toBe('Swollen')
    expect(wrapper.findComponent(stubs.TeatSelector).props('modelValue')).toEqual(['front_left'])
  })

  it('sends only the fields that changed, then goes back to the issue', async () => {
    const { wrapper, update } = await editWrapper()
    await wrapper.findAll('.severity-btn')[2].trigger('click')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(update).toHaveBeenCalledWith('issue-9', { severity: 'high' })
    expect(mockReplace).toHaveBeenCalledWith('/issues/issue-9')
  })

  it('nothing changed: no save, just back to the issue', async () => {
    const { wrapper, update } = await editWrapper()
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(update).not.toHaveBeenCalled()
    expect(mockReplace).toHaveBeenCalledWith('/issues/issue-9')
  })

  it('saved teats stay on load, even when the issue type no longer asks for teats', async () => {
    mockRouteParams = { id: 'issue-9' }
    const { useHealthIssuesStore } = await import('../stores/healthIssues')
    const store = useHealthIssuesStore()
    vi.spyOn(store, 'fetchOne').mockResolvedValue({ ...ISSUE, issue_types: ['lameness'] })
    const update = vi.spyOn(store, 'update').mockResolvedValue({ ...ISSUE })
    const wrapper = createWrapper()
    await flushPromises()
    await wrapper.find('#description').setValue('Changed')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(update).toHaveBeenCalledWith('issue-9', { description: 'Changed' })
  })

  it('a locked-animal refusal shows its own message', async () => {
    const { wrapper, update } = await editWrapper()
    update.mockRejectedValue({ response: { data: { code: 'ANIMAL_LOCKED' } } })
    await wrapper.findAll('.severity-btn')[0].trigger('click')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('.form-error').text()).toContain('errors.animalLocked')
  })
})
