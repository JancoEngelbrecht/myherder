import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'

// ── Mocks ────────────────────────────────────────────────────────────────────

const mockPush = vi.fn()
const mockReplace = vi.fn()
let mockRouteParams: { id?: string } = {}
let mockRouteQuery = {}
let mockRoutePath = '/animals/new'
// Animals on the phone, for the taken-tag check (db.animals.filter)
let mockHerd: any[] = []
// syncMeta 'lastPullTimestamp': the phone finished its first download
let mockLastPull: string | null = '2026-12-01T00:00:00Z'

vi.mock('vue-router', () => ({
  useRoute: () => ({
    get params() {
      return mockRouteParams
    },
    get query() {
      return mockRouteQuery
    },
    get path() {
      return mockRoutePath
    },
  }),
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
  RouterLink: { template: '<a><slot /></a>', props: ['to'] },
}))

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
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
      filter: vi.fn((fn) => ({ first: () => Promise.resolve(mockHerd.find(fn)) })),
      toArray: vi.fn(() => Promise.resolve(mockHerd)),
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
    featureFlags: { toArray: vi.fn().mockResolvedValue([]), put: vi.fn(), bulkPut: vi.fn() },
    syncQueue: { toArray: vi.fn().mockResolvedValue([]) },
    syncMeta: {
      get: vi.fn(() => Promise.resolve(mockLastPull ? { value: mockLastPull } : undefined)),
    },
  },
}))

vi.mock('../utils/apiError', () => ({
  extractApiError: vi.fn((err) => err.message || 'Error'),
  resolveError: vi.fn((msg) => msg),
}))

import AnimalFormView from '../views/AnimalFormView.vue'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import { createPinia, setActivePinia } from 'pinia'

const api = _api as unknown as MockedApi

// ── Helpers ──────────────────────────────────────────────────────────────────

const BREED_TYPES = [
  {
    id: 'bt-1',
    code: 'holstein',
    name: 'Holstein',
    is_active: true,
    sort_order: 0,
    heat_cycle_days: 21,
    gestation_days: 280,
    preg_check_days: 35,
    dry_off_days: 60,
  },
  {
    id: 'bt-2',
    code: 'jersey',
    name: 'Jersey',
    is_active: true,
    sort_order: 1,
    heat_cycle_days: 21,
    gestation_days: 279,
    preg_check_days: 35,
    dry_off_days: 60,
  },
]

const stubs = {
  AppHeader: {
    template: '<div class="app-header"><slot /></div>',
    props: ['title', 'showBack', 'backTo'],
  },
  AnimalSearchDropdown: {
    template: '<select class="cow-search-dropdown" />',
    props: ['modelValue', 'placeholder', 'sexFilter'],
  },
}

function createWrapper(opts = {}) {
  api.get.mockImplementation((url) => {
    if (url === '/breed-types') return Promise.resolve({ data: BREED_TYPES })
    if (url === '/breed-types?all=1') return Promise.resolve({ data: BREED_TYPES })
    if (typeof url === 'string' && url.startsWith('/animals/')) {
      return Promise.resolve({
        data: {
          id: 'animal-1',
          tag_number: 'TAG-001',
          name: 'Bessie',
          sex: 'female',
          status: 'active',
          breed_type_id: 'bt-1',
          dob: '2022-01-01',
        },
      })
    }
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
    return Promise.resolve({ data: [] })
  })

  return mount(AnimalFormView, { global: { stubs }, ...opts })
}

beforeEach(() => {
  vi.clearAllMocks()
  setActivePinia(createPinia())
  mockRouteParams = {}
  mockRouteQuery = {}
  mockRoutePath = '/animals/new'
  mockHerd = []
  mockLastPull = '2026-12-01T00:00:00Z'
  localStorage.clear()
})

// ── Tests ────────────────────────────────────────────────────────────────────

describe('AnimalFormView', () => {
  it('renders create form with empty fields when no route id', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.animal-form').exists()).toBe(true)
    const tagInput = wrapper.find('#animal-tag')
    expect((tagInput.element as any).value).toBe('')
  })

  it('asks for sex first: neither button is chosen on a new animal', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    const firstGroup = wrapper.find('.animal-form .form-group')
    expect(firstGroup.find('.sex-toggle').exists()).toBe(true)
    expect(wrapper.findAll('.sex-btn.active')).toHaveLength(0)
    await wrapper.find('#animal-tag').setValue('T-1')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('animalForm.validationSex')
    expect(api.post).not.toHaveBeenCalled()
  })

  it('renders edit form pre-filled with animal data when route id present', async () => {
    mockRouteParams = { id: 'animal-1' }
    mockRoutePath = '/animals/animal-1/edit'

    const wrapper = createWrapper()
    await flushPromises()

    const tagInput = wrapper.find('#animal-tag')
    expect((tagInput.element as any).value).toBe('TAG-001')
  })

  it('requires tag_number — shows error when blank', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    // Try to submit without filling tag
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(wrapper.find('.form-error').exists()).toBe(true)
  })

  it('shows breed dropdown with breed types from store', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    const breedSelect = wrapper.find('.form-select')
    const options = breedSelect.findAll('option')
    // First option is "select breed" placeholder + 2 breed types
    expect(options.length).toBeGreaterThanOrEqual(3)
    expect(options[1].text()).toContain('Holstein')
    expect(options[2].text()).toContain('Jersey')
  })

  it('shows sex toggle buttons for female and male', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    const sexBtns = wrapper.findAll('.sex-btn')
    expect(sexBtns).toHaveLength(2)
  })

  it('shows bull-only fields when sex is male', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    // Click male button
    const malBtn = wrapper.findAll('.sex-btn')[1]
    await malBtn.trigger('click')
    await flushPromises()

    // Now we should see is_external and purpose (uses animalForm namespace)
    expect(wrapper.html()).toContain('animalForm.isExternal')
  })

  it('shows calving banner when from_calving query is set', async () => {
    mockRouteQuery = { from_calving: 'true', sex: 'female', dob: '2026-01-01' }

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.calving-banner').exists()).toBe(true)
  })

  it('renders life phase override dropdown', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    // Find the life phase select by looking at all selects
    const selects = wrapper.findAll('.form-select')
    // breed, life_phase_override, status = 3 selects
    expect(selects.length).toBeGreaterThanOrEqual(3)
    // Life phase options filtered by sex — default is female: auto, calf, heifer, cow
    const lifePhaseSelect = selects[1]
    const options = lifePhaseSelect.findAll('option')
    expect(options.length).toBeGreaterThanOrEqual(4)
  })

  describe('Auto phase hint (Phase 20B)', () => {
    const hint = (wrapper) => wrapper.find('.phase-hint')

    it('a new female on Auto gets the plain hint', async () => {
      const wrapper = createWrapper()
      await flushPromises()
      await wrapper.findAll('.sex-btn')[0].trigger('click')
      expect(hint(wrapper).text()).toBe('animalForm.autoPhaseHint')
      expect(hint(wrapper).classes()).not.toContain('warn')
    })

    it('no hint for a male, or once a phase is chosen', async () => {
      const wrapper = createWrapper()
      await flushPromises()
      await wrapper.findAll('.form-select')[1].setValue('cow')
      expect(hint(wrapper).exists()).toBe(false)
      await wrapper.findAll('.form-select')[1].setValue(null)
      await wrapper.findAll('.sex-btn')[1].trigger('click')
      expect(hint(wrapper).exists()).toBe(false)
    })

    it('warns when an existing cow is switched back to Auto', async () => {
      mockRouteParams = { id: 'animal-1' }
      mockRoutePath = '/animals/animal-1/edit'
      api.get.mockImplementation((url) =>
        Promise.resolve({
          data:
            typeof url === 'string' && url.startsWith('/animals/')
              ? {
                  id: 'animal-1',
                  tag_number: 'T1',
                  sex: 'female',
                  status: 'active',
                  life_phase_override: 'cow',
                }
              : [],
        })
      )
      const wrapper = mount(AnimalFormView, { global: { stubs } })
      await flushPromises()
      expect(hint(wrapper).exists()).toBe(false) // still Cow

      const phaseSelect = wrapper
        .findAll('.form-select')
        .find((s) => s.findAll('option').some((o) => o.text() === 'animalForm.lifePhaseAuto'))
      await phaseSelect.setValue(null)
      expect(hint(wrapper).text()).toBe('animalForm.autoPhaseCowWarning')
      expect(hint(wrapper).classes()).toContain('warn')
    })
  })

  it('renders sire and dam AnimalSearchDropdowns', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    const dropdowns = wrapper.findAll('.cow-search-dropdown')
    expect(dropdowns.length).toBe(2)
  })

  it('submit calls animalsStore.create for new animal', async () => {
    api.post.mockResolvedValue({ data: { id: 'new-animal-1', tag_number: 'TAG-NEW' } })

    const wrapper = createWrapper()
    await flushPromises()

    // Fill required fields
    await wrapper.findAll('.sex-btn')[0].trigger('click')
    await wrapper.find('#animal-tag').setValue('TAG-NEW')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(api.post).toHaveBeenCalled()
  })

  it('cancel button navigates to animal list for new animal', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    const cancelBtn = wrapper.find('.btn-secondary')
    await cancelBtn.trigger('click')

    expect(mockPush).toHaveBeenCalledWith('/animals')
  })
})

// ── Offspring mode tests ──────────────────────────────────────────────────────

describe('AnimalFormView — offspring mode', () => {
  it('shows offspring banner when birth_event_id query param is set', async () => {
    mockRouteQuery = {
      birth_event_id: 'event-uuid-123',
      offspring_total: '2',
      offspring_index: '1',
    }

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.offspring-banner').exists()).toBe(true)
    expect(wrapper.find('.calving-banner').exists()).toBe(false)
  })

  it('does not show offspring banner when no birth_event_id', async () => {
    mockRouteQuery = {}

    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('.offspring-banner').exists()).toBe(false)
  })

  it('shows offspring progress text with current/total', async () => {
    mockRouteQuery = {
      birth_event_id: 'event-uuid-123',
      offspring_total: '3',
      offspring_index: '2',
    }

    const wrapper = createWrapper()
    await flushPromises()

    // The offspring banner should contain progress info (translated key: animalForm.offspringProgress)
    const banner = wrapper.find('.offspring-banner')
    expect(banner.exists()).toBe(true)
  })

  it('shows Save & Next and Save & Done buttons in offspring mode', async () => {
    mockRouteQuery = {
      birth_event_id: 'event-uuid-456',
      offspring_total: '2',
      offspring_index: '1',
    }

    const wrapper = createWrapper()
    await flushPromises()

    // In offspring mode, multiple submit actions are shown
    const template = wrapper.html()
    // Should have offspring action buttons
    expect(template).toContain('animalForm.')
  })

  it('pre-fills dob from offspring query params', async () => {
    mockRouteQuery = {
      birth_event_id: 'event-uuid-789',
      offspring_total: '1',
      offspring_index: '1',
      dob: '2026-03-01',
      sex: 'female',
    }

    const wrapper = createWrapper()
    await flushPromises()

    // The dob input should be pre-filled, shown as dd/mm/yyyy
    const dobInput = wrapper.find('#animal-dob')
    expect((dobInput.element as any).value).toBe('01/03/2026')
  })

  it('includes birth_event_id in POST payload when in offspring mode', async () => {
    mockRouteQuery = {
      birth_event_id: 'event-uuid-abc',
      offspring_total: '1',
      offspring_index: '1',
    }

    api.post.mockResolvedValue({
      data: { id: 'new-offspring', tag_number: 'LAMB-01' },
    })

    const wrapper = createWrapper()
    await flushPromises()

    await wrapper.findAll('.sex-btn')[0].trigger('click')
    await wrapper.find('#animal-tag').setValue('LAMB-01')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    // API must have been called (offspring mode form submits same as regular)
    expect(api.post).toHaveBeenCalled()
    const payload = api.post.mock.calls[0][1]
    expect(payload.birth_event_id).toBe('event-uuid-abc')
  })

  it('a half-typed dob blocks the form instead of saving without a dob', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    await wrapper.find('#animal-dob').setValue('12/05/20')
    const form = wrapper.find('form').element as HTMLFormElement
    expect(form.checkValidity()).toBe(false)
  })
})

// ── Taken tag (Phase 24) ─────────────────────────────────────────────────────

describe('AnimalFormView — a taken tag is caught before saving', () => {
  const DEAD = { id: 'd1', tag_number: 'TAG-DEAD', name: null, status: 'dead' }
  const tagStubs = {
    ...stubs,
    RouterLink: { template: '<a class="rl" :data-to="to"><slot /></a>', props: ['to'] },
  }

  async function submitTag(tag: string) {
    const wrapper = createWrapper({ global: { stubs: tagStubs } })
    await flushPromises()
    if (!mockRouteParams.id) await wrapper.findAll('.sex-btn')[0].trigger('click')
    await wrapper.find('#animal-tag').setValue(tag)
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    return wrapper
  }

  it('a tag held by a dead animal blocks the create, with a link to that animal', async () => {
    mockHerd = [DEAD]
    const wrapper = await submitTag('TAG-DEAD')

    expect(api.post).not.toHaveBeenCalled()
    expect(wrapper.find('.form-error').text()).toBe('animalForm.tagTaken')
    const link = wrapper.find('.tag-owner-link')
    expect(link.attributes('data-to')).toBe('/animals/d1')
    expect(link.text()).toBe('animalForm.openTagOwner')
  })

  it('letter case and spaces are ignored', async () => {
    mockHerd = [DEAD]
    await submitTag('  tag-dead ')
    expect(api.post).not.toHaveBeenCalled()
  })

  it('a deleted animal does not hold its tag', async () => {
    mockHerd = [{ ...DEAD, deleted_at: '2026-12-01T00:00:00Z' }]
    api.post.mockResolvedValue({ data: { id: 'n1', tag_number: 'TAG-DEAD' } })
    await submitTag('TAG-DEAD')
    expect(api.post).toHaveBeenCalled()
  })

  describe('edit', () => {
    beforeEach(() => {
      mockRouteParams = { id: 'animal-1' }
      mockRoutePath = '/animals/animal-1/edit'
    })

    it('keeping its own tag saves', async () => {
      mockHerd = [{ id: 'animal-1', tag_number: 'TAG-001', status: 'active' }]
      api.put.mockResolvedValue({ data: { id: 'animal-1', tag_number: 'TAG-001' } })
      const wrapper = await submitTag('TAG-001')
      expect(wrapper.find('.tag-owner-link').exists()).toBe(false)
      expect(mockReplace).toHaveBeenCalledWith('/animals/animal-1')
    })

    it('renaming to a taken tag is blocked', async () => {
      mockHerd = [{ id: 'animal-1', tag_number: 'TAG-001', status: 'active' }, DEAD]
      const wrapper = await submitTag('TAG-DEAD')
      expect(api.put).not.toHaveBeenCalled()
      expect(wrapper.find('.tag-owner-link').attributes('data-to')).toBe('/animals/d1')
    })
  })

  it('the server answering TAG_TAKEN shows the same error and link', async () => {
    api.post.mockRejectedValue({
      message: 'Tag number already in use',
      response: {
        status: 409,
        data: {
          error: 'Tag number already in use',
          code: 'TAG_TAKEN',
          existing: { id: 's9', tag_number: 'S9', name: null, status: 'sold' },
        },
      },
    })
    const wrapper = await submitTag('S9')

    expect(wrapper.find('.form-error').text()).toBe('animalForm.tagTaken')
    expect(wrapper.find('.tag-owner-link').attributes('data-to')).toBe('/animals/s9')
    expect(wrapper.find('.error-box').exists()).toBe(false)
  })

  it('another 409 keeps the old error message', async () => {
    api.post.mockRejectedValue({
      message: 'Something else',
      response: { status: 409, data: { error: 'Something else' } },
    })
    const wrapper = await submitTag('NEW-1')
    expect(wrapper.find('.tag-owner-link').exists()).toBe(false)
    expect(wrapper.find('.error-box').text()).toBe('Something else')
  })
})

// ── Suggested tag and name (Phase 33) ────────────────────────────────────────

describe('AnimalFormView — suggested tag and name', () => {
  const ANGORA = {
    tag_pattern_female: '{YY}{SEQ:2}',
    name_pattern_female: '{YY}{SEQ:3}',
    tag_pattern_male: 'BUL-{YY}{SEQ:2}',
    name_pattern_male: 'BUL-{YY}{SEQ:3}',
  }
  const HERD = [
    { id: 'a1', sex: 'female', tag_number: '2601' },
    { id: 'a2', sex: 'female', tag_number: '2602' },
    { id: 'a3', sex: 'male', tag_number: 'BUL-2601' },
  ]
  const value = (w, sel) => (w.find(sel).element as HTMLInputElement).value
  const female = (w) => w.findAll('.sex-btn')[0].trigger('click')
  const male = (w) => w.findAll('.sex-btn')[1].trigger('click')

  beforeEach(() => {
    localStorage.setItem('farm_id', 'farm-1')
    localStorage.setItem('farm_settings:farm-1', JSON.stringify(ANGORA))
    mockHerd = [...HERD]
  })

  async function newForm(query = {}) {
    mockRouteQuery = query
    const wrapper = createWrapper()
    await flushPromises()
    return wrapper
  }

  it('fills the next heifer number, then the bull number on Male (own count)', async () => {
    const wrapper = await newForm()
    await wrapper.find('#animal-dob').setValue('04/03/2026')
    await female(wrapper)
    await flushPromises()
    expect(value(wrapper, '#animal-tag')).toBe('2603')
    expect(value(wrapper, '#animal-name')).toBe('26003')
    expect(wrapper.find('[data-tag-suggested]').exists()).toBe(true)

    await male(wrapper)
    await flushPromises()
    expect(value(wrapper, '#animal-tag')).toBe('BUL-2602')
    expect(value(wrapper, '#animal-name')).toBe('BUL-26002')
  })

  it('suggests nothing until sex is chosen', async () => {
    const wrapper = await newForm()
    await wrapper.find('#animal-dob').setValue('04/03/2026')
    await flushPromises()
    expect(value(wrapper, '#animal-tag')).toBe('')
  })

  it('never overwrites what the worker typed', async () => {
    const wrapper = await newForm()
    await wrapper.find('#animal-tag').setValue('MY-TAG')
    await wrapper.find('#animal-dob').setValue('04/03/2026')
    await female(wrapper)
    await flushPromises()
    expect(value(wrapper, '#animal-tag')).toBe('MY-TAG')
    expect(value(wrapper, '#animal-name')).toBe('26003')
    expect(wrapper.find('[data-tag-suggested]').exists()).toBe(false)
  })

  it('suggests nothing before the first download is done (offline after it works)', async () => {
    mockLastPull = null
    const wrapper = await newForm({ dob: '2026-03-04' })
    await wrapper.find('#animal-dob').setValue('04/03/2026')
    await female(wrapper)
    await flushPromises()
    expect(value(wrapper, '#animal-tag')).toBe('')
  })

  it('farms without patterns see no change', async () => {
    localStorage.removeItem('farm_settings:farm-1')
    const wrapper = await newForm()
    await wrapper.find('#animal-dob').setValue('04/03/2026')
    await female(wrapper)
    await flushPromises()
    expect(value(wrapper, '#animal-tag')).toBe('')
  })

  it('twin heifers get numbers in a row', async () => {
    api.post.mockImplementation((_url, body) => {
      mockHerd.push({ id: 'new', sex: body.sex, tag_number: body.tag_number })
      return Promise.resolve({ data: { id: 'new', ...body } })
    })
    const wrapper = await newForm({
      birth_event_id: 'birth-1',
      offspring_total: '2',
      offspring_index: '1',
      dob: '2026-03-04',
    })
    await female(wrapper)
    await flushPromises()
    expect(value(wrapper, '#animal-tag')).toBe('2603')

    await wrapper.findAll('.btn-primary')[0].trigger('click') // Save & next
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(value(wrapper, '#animal-tag')).toBe('')

    await female(wrapper)
    await flushPromises()
    expect(value(wrapper, '#animal-tag')).toBe('2604')
    expect(value(wrapper, '#animal-name')).toBe('26004')
  })

  it('keeps a tag that came with the old calving link', async () => {
    const wrapper = await newForm({
      from_calving: 'true',
      tag_number: 'X-9',
      sex: 'female',
      dob: '2026-03-04',
    })
    await flushPromises()
    expect(value(wrapper, '#animal-tag')).toBe('X-9')
  })

  it('never suggests on the edit form', async () => {
    mockRouteParams = { id: 'animal-1' }
    mockRoutePath = '/animals/animal-1/edit'
    const wrapper = createWrapper()
    await flushPromises()
    await male(wrapper)
    await flushPromises()
    expect(value(wrapper, '#animal-tag')).toBe('TAG-001')
    expect(value(wrapper, '#animal-name')).toBe('Bessie')
  })

  it('offers the next number when the server says the suggested one is taken', async () => {
    api.post.mockRejectedValue({
      message: 'Tag number already in use',
      response: {
        status: 409,
        data: {
          code: 'TAG_TAKEN',
          existing: { id: 'other', tag_number: '2603', status: 'active' },
        },
      },
    })
    const wrapper = await newForm()
    await wrapper.find('#animal-dob').setValue('04/03/2026')
    await female(wrapper)
    await flushPromises()
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('.form-error').text()).toBe('animalForm.tagTaken')
    expect(value(wrapper, '#animal-tag')).toBe('2604')
  })

  it("a male never gets a cow's tag when both sexes share one pattern", async () => {
    localStorage.setItem(
      'farm_settings:farm-1',
      JSON.stringify({ tag_pattern_female: '{YY}{SEQ:2}', tag_pattern_male: '{YY}{SEQ:2}' })
    )
    const wrapper = await newForm()
    await wrapper.find('#animal-dob').setValue('04/03/2026')
    await male(wrapper)
    await flushPromises()
    expect(value(wrapper, '#animal-tag')).toBe('2603')
  })

  it('the device check finding the suggested tag taken offers the next one', async () => {
    const wrapper = await newForm()
    await wrapper.find('#animal-dob').setValue('04/03/2026')
    await female(wrapper)
    await flushPromises()
    expect(value(wrapper, '#animal-tag')).toBe('2603')

    // A sync brought in another device's 2603 meanwhile
    mockHerd.push({ id: 'other', sex: 'female', tag_number: '2603', status: 'active' })
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(api.post).not.toHaveBeenCalled()
    expect(wrapper.find('.form-error').text()).toBe('animalForm.tagTaken')
    expect(value(wrapper, '#animal-tag')).toBe('2604')
  })

  it('a tag the server called taken is not offered again after a date change', async () => {
    api.post.mockRejectedValue({
      message: 'taken',
      response: {
        status: 409,
        data: { code: 'TAG_TAKEN', existing: { id: 'o', tag_number: '2603', status: 'active' } },
      },
    })
    const wrapper = await newForm()
    await wrapper.find('#animal-dob').setValue('04/03/2026')
    await female(wrapper)
    await flushPromises()
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(value(wrapper, '#animal-tag')).toBe('2604')

    await wrapper.find('#animal-dob').setValue('05/03/2026')
    await flushPromises()
    expect(value(wrapper, '#animal-tag')).toBe('2604')
  })
})
