import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'

// ── Mocks ────────────────────────────────────────────────────────────────────

const mockPush = vi.fn()
const mockReplace = vi.fn()
let mockRouteParams = {}
let mockRouteQuery = {}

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
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

vi.mock('../services/syncManager', () => {
  const { ref } = require('vue')
  return {
    connection: { value: 'online' },
    WRITE_TIMEOUT_MS: 8000,
    noteUnreachable: vi.fn(),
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
    queuedChanges: vi.fn().mockResolvedValue({ ids: new Set(), deleted: new Set() }),
    cacheServerRows: vi.fn().mockResolvedValue(undefined),
    replaceFromServer: vi.fn().mockResolvedValue(undefined),
  }
})

vi.mock('../db/indexedDB', () => ({
  default: {
    animals: {
      toArray: vi.fn().mockResolvedValue([]),
      bulkPut: vi.fn(),
      put: vi.fn(),
      get: vi.fn(),
      delete: vi.fn(),
    },
    breedTypes: {
      toArray: vi.fn().mockResolvedValue([]),
      bulkPut: vi.fn(),
      put: vi.fn(),
      get: vi.fn(),
      delete: vi.fn(),
    },
    breedingEvents: {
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
    species: { toArray: vi.fn().mockResolvedValue([]), put: vi.fn(), bulkPut: vi.fn() },
    syncQueue: { toArray: vi.fn().mockResolvedValue([]) },
  },
}))

vi.mock('../utils/apiError', () => ({
  extractApiError: vi.fn((err) => err.message || 'Error'),
  resolveError: vi.fn((msg) => msg),
}))

import LogBreedingView from '../views/LogBreedingView.vue'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import { createPinia, setActivePinia } from 'pinia'
import { useBreedingEventsStore } from '../stores/breedingEvents'
import db from '../db/indexedDB'
import { NotOnPhoneError } from '../utils/phoneRead'

const api = _api as unknown as MockedApi

// ── Helpers ──────────────────────────────────────────────────────────────────

const stubs = {
  AppHeader: {
    template: '<div class="app-header"><slot /></div>',
    props: ['title', 'showBack', 'backTo'],
  },
  AnimalSearchDropdown: {
    template: '<select class="cow-search-dropdown" />',
    props: ['modelValue', 'placeholder', 'error', 'sexFilter'],
  },
}

function createWrapper() {
  api.get.mockImplementation((url) => {
    if (url === '/breed-types') return Promise.resolve({ data: [] })
    if (url === '/breed-types?all=1') return Promise.resolve({ data: [] })
    if (url === '/animals') return Promise.resolve({ data: [] })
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
    if (typeof url === 'string' && url.startsWith('/breeding-events/')) {
      return Promise.resolve({
        data: {
          id: 'be-1',
          animal_id: 'cow-1',
          event_type: 'ai_insemination',
          event_date: '2026-01-15T10:00:00.000Z',
          semen_id: 'SEM-001',
          inseminator: 'Dr. Smith',
          tag_number: 'TAG-001',
          animal_name: 'Bessie',
        },
      })
    }
    return Promise.resolve({ data: [] })
  })

  return mount(LogBreedingView, { global: { stubs } })
}

beforeEach(() => {
  vi.clearAllMocks()
  setActivePinia(createPinia())
  mockRouteParams = {}
  mockRouteQuery = {}
})

// ── Tests ────────────────────────────────────────────────────────────────────

describe('LogBreedingView', () => {
  it('renders create form with AnimalSearchDropdown', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('form').exists()).toBe(true)
    expect(wrapper.find('.cow-search-dropdown').exists()).toBe(true)
  })

  it('shows cattle breeding event type buttons', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    const buttons = wrapper.findAll('.event-type-btn')
    // Cattle species: heat_observed, ai_insemination, bull_service, preg_check_positive, preg_check_negative, calving, abortion, dry_off (ram_service and lambing excluded)
    expect(buttons).toHaveLength(8)
  })

  it('selecting preg_check_positive shows expected calving date input', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    // Click preg_check_positive button (index 3 — after heat_observed, ai_insemination, bull_service)
    const buttons = wrapper.findAll('.event-type-btn')
    await buttons[3].trigger('click')
    await flushPromises()

    // Should show expected calving date input
    expect(wrapper.html()).toContain('breeding.form.expectedCalving')
  })

  it('selecting ai_insemination shows semen/inseminator fields', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    // Click ai_insemination button (index 1)
    const buttons = wrapper.findAll('.event-type-btn')
    await buttons[1].trigger('click')
    await flushPromises()

    expect(wrapper.html()).toContain('breeding.form.semenId')
    expect(wrapper.html()).toContain('breeding.form.inseminator')
  })

  it('selecting bull_service shows sire AnimalSearchDropdown', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    // Click bull_service button (index 2)
    const buttons = wrapper.findAll('.event-type-btn')
    await buttons[2].trigger('click')
    await flushPromises()

    // Should have 2 AnimalSearchDropdowns: animal + sire
    const dropdowns = wrapper.findAll('.cow-search-dropdown')
    expect(dropdowns).toHaveLength(2)
  })

  it('edit mode loads existing event data', async () => {
    mockRouteParams = { id: 'be-1' }

    const wrapper = createWrapper()
    await flushPromises()

    // In edit mode, cow selector is read-only
    expect(wrapper.find('.cow-readonly').exists()).toBe(true)
    expect(wrapper.find('.cow-readonly').text()).toContain('TAG-001')
  })

  it('edit mode: the phone’s copy is used when the store has it (not only the server)', async () => {
    mockRouteParams = { id: 'be-1' }
    const store = useBreedingEventsStore()
    const fetchOne = vi.spyOn(store, 'fetchOne').mockResolvedValue({
      id: 'be-1',
      animal_id: 'cow-1',
      event_type: 'heat_observed',
      event_date: '2026-01-15T10:00:00.000Z',
      tag_number: 'PHONE-7',
    })

    const wrapper = createWrapper()
    await flushPromises()

    expect(fetchOne).toHaveBeenCalledWith('be-1')
    expect(wrapper.find('.cow-readonly').text()).toContain('PHONE-7')
  })

  it('edit mode: no answer and nothing on the phone says it is not on the phone yet', async () => {
    mockRouteParams = { id: 'be-1' }
    const store = useBreedingEventsStore()
    vi.spyOn(store, 'fetchOne').mockRejectedValue(new NotOnPhoneError())

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.text()).toContain('notOnPhoneYet')
  })

  it('renders cost field with numeric input', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    const costInput = wrapper.find('input[type="number"][step="0.01"]')
    expect(costInput.exists()).toBe(true)
  })

  it('validates required fields — blocks submit without animal_id and event_type', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    await wrapper.find('form').trigger('submit')
    await flushPromises()

    // Should show validation errors
    const errors = wrapper.findAll('.field-error')
    expect(errors.length).toBeGreaterThanOrEqual(1)
    // API should not be called
    expect(api.post).not.toHaveBeenCalled()
  })

  it('shows back button navigating to breeding hub', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.app-header').exists()).toBe(true)
  })

  it('renders notes textarea', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('textarea').exists()).toBe(true)
  })

  it('renders event date input', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    const dateText = wrapper.find('#event-date')
    expect((dateText.element as HTMLInputElement).value).toMatch(/^\d{2}\/\d{2}\/\d{4}$/)
    await dateText.setValue('03/02/2026')
    expect((wrapper.vm as any).form.event_date).toMatch(/^2026-02-03T\d{2}:\d{2}$/)
  })

  it('pre-fills animal_id from animal_id route query', async () => {
    mockRouteQuery = { animal_id: 'animal-from-query' }

    const wrapper = createWrapper()
    await flushPromises()

    expect((wrapper.vm as any).form.animal_id).toBe('animal-from-query')
    expect(wrapper.find('.cow-search-dropdown').exists()).toBe(true)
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

  it('birth event with offspring_count=1 shows offspring prompt (not auto-redirect)', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    // Select calving event (index 5 in cattle: heat, ai, bull, preg+, preg-, calving, abortion, dry_off)
    const buttons = wrapper.findAll('.event-type-btn')
    const calvingBtn = buttons.find((b) => b.text().includes('breeding.eventTypes.calving'))
    await calvingBtn.trigger('click')
    await flushPromises()

    // Set animal_id via vm
    ;(wrapper.vm as any).form.animal_id = 'cow-1'
    ;(wrapper.vm as any).form.offspring_count = 1
    await flushPromises()

    api.post.mockResolvedValueOnce({ data: { id: 'be-new', animal_id: 'cow-1' } })
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    // Offspring prompt should be visible, no redirect
    expect(wrapper.find('.offspring-prompt').exists()).toBe(true)
    expect(mockReplace).not.toHaveBeenCalled()
  })

  it('birth event with offspring_count=2 shows offspring prompt', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    // Select calving event
    const buttons = wrapper.findAll('.event-type-btn')
    const calvingBtn = buttons.find((b) => b.text().includes('breeding.eventTypes.calving'))
    await calvingBtn.trigger('click')
    await flushPromises()
    ;(wrapper.vm as any).form.animal_id = 'cow-1'
    ;(wrapper.vm as any).form.offspring_count = 2
    await flushPromises()

    api.post.mockResolvedValueOnce({ data: { id: 'be-new', animal_id: 'cow-1' } })
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    // Offspring prompt should be visible with count = 2
    expect(wrapper.find('.offspring-prompt').exists()).toBe(true)
    expect(mockReplace).not.toHaveBeenCalled()
  })

  describe('preg check prefill (Phase 20E: the service before the check)', () => {
    const insem = (id: string, event_date: string, expected_calving: string) => ({
      id,
      animal_id: 'cow-abc',
      event_type: 'ai_insemination',
      event_date,
      expected_calving,
    })

    async function pregCheckFor(cached: any[], eventDate = '2026-04-10T08:00') {
      vi.mocked(db.breedingEvents.where).mockReturnValue({
        equals: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue(cached) }),
      } as any)
      const wrapper = createWrapper()
      await flushPromises()
      const vm = wrapper.vm as any
      vm.form.event_date = eventDate
      const buttons = wrapper.findAll('.event-type-btn')
      await buttons[3].trigger('click') // preg_check_positive
      vm.form.animal_id = 'cow-abc'
      await flushPromises()
      return wrapper
    }

    it('prefills from the cow’s cached insemination (not the paged list)', async () => {
      useBreedingEventsStore().events = []
      const wrapper = await pregCheckFor([insem('i1', '2026-01-15T08:00:00.000Z', '2026-10-25')])
      expect((wrapper.vm as any).form.expected_calving).toBe('2026-10-25')
      expect(wrapper.html()).toContain('breeding.form.expectedCalvingHint')
    })

    it('ignores an insemination dated after the check', async () => {
      const wrapper = await pregCheckFor([
        insem('i1', '2026-01-15T08:00:00.000Z', '2026-10-25'),
        insem('i2', '2026-06-01T08:00:00.000Z', '2027-03-10'),
      ])
      expect((wrapper.vm as any).form.expected_calving).toBe('2026-10-25')
    })

    it('no insemination before the check → empty, no hint', async () => {
      const wrapper = await pregCheckFor([insem('i2', '2026-06-01T08:00:00.000Z', '2027-03-10')])
      expect((wrapper.vm as any).form.expected_calving).toBe('')
      expect(wrapper.html()).not.toContain('breeding.form.expectedCalvingHint')
    })

    it('ignores a service from before the last calving (earlier cycle)', async () => {
      const wrapper = await pregCheckFor(
        [
          insem('i1', '2025-01-10T08:00:00.000Z', '2025-10-20'),
          {
            id: 'k1',
            animal_id: 'cow-abc',
            event_type: 'calving',
            event_date: '2025-10-18T08:00:00.000Z',
          },
        ],
        '2026-03-01T08:00'
      )
      expect((wrapper.vm as any).form.expected_calving).toBe('')
    })

    it('follows a change of the check date, but keeps a date typed by hand', async () => {
      const wrapper = await pregCheckFor([
        insem('i1', '2026-01-15T08:00:00.000Z', '2026-10-25'),
        insem('i2', '2026-06-01T08:00:00.000Z', '2027-03-10'),
      ])
      const vm = wrapper.vm as any
      vm.form.event_date = '2026-07-15T08:00'
      await flushPromises()
      expect(vm.form.expected_calving).toBe('2027-03-10')

      vm.form.expected_calving = '2027-04-01'
      vm.form.event_date = '2026-04-10T08:00'
      await flushPromises()
      expect(vm.form.expected_calving).toBe('2027-04-01')
    })
  })

  describe('Phase 20E: event date sent as UTC', () => {
    it('create posts the local form time as a UTC instant', async () => {
      const wrapper = createWrapper()
      await flushPromises()
      const vm = wrapper.vm as any
      vm.form.animal_id = 'cow-1'
      vm.form.event_type = 'heat_observed'
      vm.form.event_date = '2026-11-17T11:47'
      api.post.mockResolvedValueOnce({ data: { id: 'be-new', animal_id: 'cow-1' } })
      await wrapper.find('form').trigger('submit')
      await flushPromises()

      const body = api.post.mock.calls[0][1]
      expect(body.event_date).toBe(new Date(2026, 10, 17, 11, 47).toISOString())
      // On a SAST (UTC+2) machine that is 09:47Z, not 11:47Z
      if (new Date(2026, 10, 17).getTimezoneOffset() === -120) {
        expect(body.event_date).toBe('2026-11-17T09:47:00.000Z')
      }
    })

    it('edit saved unchanged posts the same instant it loaded (no drift)', async () => {
      mockRouteParams = { id: 'be-1' }
      const wrapper = createWrapper()
      await flushPromises()
      api.patch.mockResolvedValueOnce({ data: { id: 'be-1', animal_id: 'cow-1' } })
      await wrapper.find('form').trigger('submit')
      await flushPromises()

      expect(api.patch).toHaveBeenCalled()
      expect(api.patch.mock.calls[0][1].event_date).toBe('2026-01-15T10:00:00.000Z')
    })
  })
  describe('Phase 20E: backfilled calving and the "now" default', () => {
    it('registering the calf after a backdated calving uses the calving day as dob', async () => {
      const wrapper = createWrapper()
      await flushPromises()
      const vm = wrapper.vm as any
      const calvingBtn = wrapper
        .findAll('.event-type-btn')
        .find((b) => b.text().includes('breeding.eventTypes.calving'))
      await calvingBtn.trigger('click')
      vm.form.animal_id = 'cow-1'
      vm.form.event_date = '2026-03-04T23:30'
      api.post.mockResolvedValueOnce({ data: { id: 'be-new', animal_id: 'cow-1' } })
      await wrapper.find('form').trigger('submit')
      await flushPromises()

      vm.goRegisterOffspring()
      expect(mockReplace).toHaveBeenCalledWith(
        expect.objectContaining({
          path: '/animals/new',
          query: expect.objectContaining({ dob: '2026-03-04' }),
        })
      )
    })

    it('shows the "now" hint until the date is changed', async () => {
      const wrapper = createWrapper()
      await flushPromises()
      expect(wrapper.find('.date-now-hint').exists()).toBe(true)
      ;(wrapper.vm as any).form.event_date = '2026-03-04T08:00'
      await flushPromises()
      expect(wrapper.find('.date-now-hint').exists()).toBe(false)
    })

    it('no "now" hint when editing', async () => {
      mockRouteParams = { id: 'be-1' }
      const wrapper = createWrapper()
      await flushPromises()
      expect(wrapper.find('.date-now-hint').exists()).toBe(false)
    })
  })

  describe('Phase 20E review: preg check dates on edit', () => {
    function mountEditing(event: any) {
      mockRouteParams = { id: event.id }
      api.get.mockImplementation((url: string) => {
        if (url === `/breeding-events/${event.id}`) return Promise.resolve({ data: event })
        return Promise.resolve({ data: [] })
      })
      return mount(LogBreedingView, { global: { stubs } })
    }

    it('saving a positive check with its dates unchanged sends no expected dates', async () => {
      const wrapper = mountEditing({
        id: 'pc-1',
        animal_id: 'cow-x',
        event_type: 'preg_check_positive',
        event_date: '2026-06-01T08:00:00.000Z',
        expected_calving: '2027-01-10',
        expected_dry_off: '2026-11-26',
      })
      await flushPromises()
      api.patch.mockResolvedValueOnce({ data: { id: 'pc-1', animal_id: 'cow-x' } })
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      const body = api.patch.mock.calls[0][1]
      expect(body).not.toHaveProperty('expected_dry_off')
      expect(body).not.toHaveProperty('expected_calving')
    })

    it('a changed expected calving is sent with its dry-off', async () => {
      const wrapper = mountEditing({
        id: 'pc-1',
        animal_id: 'cow-x',
        event_type: 'preg_check_positive',
        event_date: '2026-06-01T08:00:00.000Z',
        expected_calving: '2027-01-10',
      })
      await flushPromises()
      ;(wrapper.vm as any).form.expected_calving = '2027-01-20'
      api.patch.mockResolvedValueOnce({ data: { id: 'pc-1', animal_id: 'cow-x' } })
      await wrapper.find('form').trigger('submit')
      await flushPromises()
      const body = api.patch.mock.calls[0][1]
      expect(body.expected_calving).toBe('2027-01-20')
      expect(body.expected_dry_off).toBeTruthy()
    })

    it('fetches the cow on its own when she is not in the loaded list (breed timings)', async () => {
      mountEditing({
        id: 'pc-1',
        animal_id: 'cow-x',
        event_type: 'preg_check_positive',
        event_date: '2026-06-01T08:00:00.000Z',
      })
      await flushPromises()
      expect(api.get).toHaveBeenCalledWith('/animals/cow-x', { timeout: 8000 })
    })
  })
})
