import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'

// ── Mocks ────────────────────────────────────────────────────────────────────

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  RouterLink: { template: '<a><slot /></a>', props: ['to'] },
}))

vi.mock('../services/api', () => ({
  default: { get: vi.fn() },
}))

vi.mock('../services/syncManager', () => {
  const { ref } = require('vue')
  return {
    offlineWindowFrom: vi.fn().mockResolvedValue(null),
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
    featureFlags: {
      toArray: vi.fn().mockResolvedValue([]),
      put: vi.fn(),
    },
    milkRecords: {
      toArray: vi.fn().mockResolvedValue([]),
      bulkGet: vi.fn().mockResolvedValue([]),
    },
    syncQueue: {
      where: vi.fn(() => ({ equals: vi.fn(() => ({ toArray: vi.fn().mockResolvedValue([]) })) })),
    },
  },
}))

import MilkHistoryView from '../views/MilkHistoryView.vue'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import { createPinia, setActivePinia } from 'pinia'

const api = _api as unknown as MockedApi

// ── Helpers ──────────────────────────────────────────────────────────────────

const stubs = {
  AppHeader: { template: '<div class="app-header"><slot /></div>' },
  AnimalSearchDropdown: {
    template: '<div class="cow-search-dropdown" />',
    props: ['modelValue', 'placeholder', 'sexFilter'],
  },
}

function makeRecord(id, overrides = {}) {
  return {
    id,
    animal_id: `cow-${id}`,
    tag_number: `C-${id}`,
    animal_name: `Cow ${id}`,
    recorded_by: 'user-1',
    recorded_by_name: 'Admin',
    session: 'morning',
    litres: 10.5,
    recording_date: '2026-02-15',
    session_time: '06:30',
    milk_discarded: false,
    discard_reason: null,
    ...overrides,
  }
}

function mockApiResponse(records, total) {
  api.get.mockImplementation((url) => {
    if (url === '/milk-records/recorders') {
      return Promise.resolve({ data: [{ id: 'user-1', full_name: 'Admin' }] })
    }
    return Promise.resolve({ data: { data: records, total } })
  })
}

function createWrapper() {
  return mount(MilkHistoryView, { global: { stubs } })
}

beforeEach(() => {
  vi.clearAllMocks()
  setActivePinia(createPinia())
})

// ── Tests ────────────────────────────────────────────────────────────────────

describe('MilkHistoryView', () => {
  it('renders record list from API', async () => {
    const records = [makeRecord('1'), makeRecord('2'), makeRecord('3')]
    mockApiResponse(records, 3)

    const wrapper = createWrapper()
    await flushPromises()

    const cards = wrapper.findAll('.milk-record-card')
    expect(cards.length).toBe(3)
  })

  it('shows empty state when no records', async () => {
    mockApiResponse([], 0)

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.empty-state').exists()).toBe(true)
    expect(wrapper.text()).toContain('milkHistory.noRecords')
  })

  it('offline, notes that history before the kept window is not on the phone', async () => {
    const { offlineWindowFrom } = await import('../services/syncManager')
    vi.mocked(offlineWindowFrom).mockResolvedValue('2999-01-01')
    api.get.mockImplementation((url) =>
      url === '/milk-records/recorders'
        ? Promise.resolve({ data: [] })
        : Promise.reject(new Error('Network Error'))
    )

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.offline-note').text()).toContain('milkHistory.offlinePartial')
    vi.mocked(offlineWindowFrom).mockResolvedValue(null)
  })

  it('merges only queued (unsent) local records into page 1', async () => {
    const db = (await import('../db/indexedDB')).default as any
    const unsent = makeRecord('u1', { recording_date: new Date().toISOString().slice(0, 10) })
    db.syncQueue.where.mockReturnValueOnce({
      equals: () => ({
        toArray: async () => [
          { entityType: 'milkRecords', action: 'create', id: 'u1' },
          { entityType: 'milkRecords', action: 'update', id: 'on-page-2' },
        ],
      }),
    })
    db.milkRecords.bulkGet.mockResolvedValueOnce([unsent])
    mockApiResponse([makeRecord('1')], 1)

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.findAll('.milk-record-card').length).toBe(2)
    expect(db.milkRecords.bulkGet).toHaveBeenCalledWith(['u1'])
  })

  it('online, shows no offline note', async () => {
    mockApiResponse([], 0)

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.offline-note').exists()).toBe(false)
  })

  it('shows summary bar when records exist', async () => {
    const records = [makeRecord('1', { litres: 10.5 }), makeRecord('2', { litres: 8.0 })]
    mockApiResponse(records, 2)

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.summary-bar').exists()).toBe(true)
  })

  it('shows pagination when records exist', async () => {
    const records = [makeRecord('1')]
    mockApiResponse(records, 30) // total > page size

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.pagination-bar').exists()).toBe(true)
  })

  it('hides pagination when no records', async () => {
    mockApiResponse([], 0)

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.pagination-bar').exists()).toBe(false)
  })

  it('passes sort, order, from, to params to API', async () => {
    mockApiResponse([], 0)

    createWrapper()
    await flushPromises()

    const milkCall = api.get.mock.calls.find((c) => c[0] === '/milk-records')
    expect(milkCall).toBeTruthy()
    expect(milkCall[1].params).toMatchObject({
      sort: 'recording_date',
      order: 'desc',
      page: 1,
      limit: 20,
    })
    expect(milkCall[1].params).toHaveProperty('from')
    expect(milkCall[1].params).toHaveProperty('to')
  })

  it('renders date range inputs', async () => {
    mockApiResponse([], 0)

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('#milk-history-from').exists()).toBe(true)
    expect(wrapper.find('#milk-history-to').exists()).toBe(true)
  })

  it('renders search input', async () => {
    mockApiResponse([], 0)

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.search-input-wrap').exists()).toBe(true)
  })

  it('renders advanced filters toggle', async () => {
    mockApiResponse([], 0)

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.advanced-toggle').exists()).toBe(true)
  })

  it('shows advanced filters panel when toggled', async () => {
    mockApiResponse([], 0)

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.advanced-filters').exists()).toBe(false)

    await wrapper.find('.advanced-toggle').trigger('click')
    expect(wrapper.find('.advanced-filters').exists()).toBe(true)
  })

  it('shows session chips inside advanced filters', async () => {
    mockApiResponse([], 0)

    const wrapper = createWrapper()
    await flushPromises()

    await wrapper.find('.advanced-toggle').trigger('click')

    // 4 session chips: All + morning + afternoon + evening
    const chips = wrapper.findAll('.advanced-filters .chip')
    expect(chips.length).toBeGreaterThanOrEqual(4)
  })

  it('shows discarded records with indicator', async () => {
    const records = [makeRecord('1', { milk_discarded: true, discard_reason: 'test' })]
    mockApiResponse(records, 1)

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.card-discarded').exists()).toBe(true)
    expect(wrapper.find('.discarded-badge').exists()).toBe(true)
  })

  it('shows loading state initially', async () => {
    // Hang the promise so loading stays true
    api.get.mockReturnValue(new Promise(() => {}))

    const wrapper = createWrapper()
    await wrapper.vm.$nextTick()

    expect(wrapper.find('.spinner').exists()).toBe(true)
  })

  it('fetches recorders on mount', async () => {
    mockApiResponse([], 0)

    createWrapper()
    await flushPromises()

    const recorderCall = api.get.mock.calls.find((c) => c[0] === '/milk-records/recorders')
    expect(recorderCall).toBeTruthy()
  })

  it('uses animal_id (not cow_id) as the filter param when an animal is selected', async () => {
    mockApiResponse([], 0)

    const wrapper = createWrapper()
    await flushPromises()

    // Simulate selecting an animal via the AnimalSearchDropdown
    ;(wrapper.vm as any).animalFilter = 'animal-xyz'
    await flushPromises()

    const milkCall = api.get.mock.calls
      .slice()
      .reverse()
      .find((c) => c[0] === '/milk-records')
    expect(milkCall).toBeTruthy()
    expect(milkCall[1].params.animal_id).toBe('animal-xyz')
    expect(milkCall[1].params.cow_id).toBeUndefined()
  })

  it('refetches with an ISO from date once a dd/mm/yyyy date is typed', async () => {
    mockApiResponse([], 0)
    const wrapper = createWrapper()
    await flushPromises()
    api.get.mockClear()

    await wrapper.find('#milk-history-from').setValue('01/02/2026')
    await flushPromises()

    const listCall = api.get.mock.calls.find(([url]) => url === '/milk-records')
    expect(listCall[1].params.from).toBe('2026-02-01')
  })

  it('leaves out an empty from date instead of sending from= (the API rejects it)', async () => {
    mockApiResponse([], 0)
    const wrapper = createWrapper()
    await flushPromises()
    api.get.mockClear()

    await wrapper.find('#milk-history-from').setValue('')
    await flushPromises()

    const listCall = api.get.mock.calls.find(([url]) => url === '/milk-records')
    expect(listCall[1].params).not.toHaveProperty('from', '')
    expect(listCall[1].params.from).toBeUndefined()
  })
})
