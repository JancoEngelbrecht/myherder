import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'

// ── Mocks ────────────────────────────────────────────────────────────────────

const mockPush = vi.fn()
const mockReplace = vi.fn()
let mockRouteQuery: Record<string, string> = {}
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
    // read helpers of the phone-first lists
    cacheServerRows: vi.fn().mockResolvedValue(undefined),
    queuedChanges: vi.fn().mockResolvedValue({ ids: new Set(), deleted: new Set() }),
    enqueue: vi.fn(),
    dequeueByEntityId: vi.fn(),
  }
})

vi.mock('../db/indexedDB', () => ({
  default: {
    animals: { toArray: vi.fn().mockResolvedValue([]), bulkPut: vi.fn(), put: vi.fn() },
    medications: {
      toArray: vi.fn().mockResolvedValue([]),
      bulkPut: vi.fn(),
      put: vi.fn(),
      get: vi.fn(),
      delete: vi.fn(),
    },
    treatments: {
      toArray: vi.fn().mockResolvedValue([]),
      bulkPut: vi.fn(),
      put: vi.fn(),
      get: vi.fn(),
      delete: vi.fn(),
      where: vi.fn().mockReturnValue({
        equals: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }),
        above: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }),
      }),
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
    issueTypes: {
      toArray: vi.fn().mockResolvedValue([]),
      bulkPut: vi.fn(),
      put: vi.fn(),
      get: vi.fn(),
      delete: vi.fn(),
    },
    featureFlags: { toArray: vi.fn().mockResolvedValue([]), put: vi.fn(), bulkPut: vi.fn() },
    syncQueue: { toArray: vi.fn().mockResolvedValue([]) },
  },
}))

vi.mock('../utils/apiError', () => ({
  extractApiError: vi.fn((err) => err.message || 'Error'),
  resolveError: vi.fn((msg) => msg),
}))

vi.mock('../utils/format', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/format')>()),
  formatDate: vi.fn((d) => d),
  formatDateTime: vi.fn((d) => d?.toISOString?.() || d),
}))

import LogTreatmentView from '../views/LogTreatmentView.vue'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from '../stores/auth'
import db from '../db/indexedDB'
import * as syncManager from '../services/syncManager'

const api = _api as unknown as MockedApi

// ── Helpers ──────────────────────────────────────────────────────────────────

const MEDICATIONS = [
  {
    id: 'med-1',
    name: 'Penicillin',
    active_ingredient: 'Penicillin G',
    withdrawal_milk_hours: 72,
    withdrawal_meat_days: 14,
    default_dosage: '10',
    unit: 'ml',
    is_active: true,
  },
  {
    id: 'med-2',
    name: 'Ibuprofen',
    active_ingredient: null,
    withdrawal_milk_hours: 0,
    withdrawal_meat_days: 0,
    default_dosage: null,
    unit: null,
    is_active: true,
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
}

function createWrapper(options: Record<string, unknown> = {}) {
  api.get.mockImplementation((url) => {
    if (url === '/medications')
      return Promise.resolve({ data: MEDICATIONS, headers: { 'x-total-count': '2' } })
    if (url === '/issue-types')
      return Promise.resolve({ data: [], headers: { 'x-total-count': '0' } })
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
    if (url === '/health-issues') return Promise.resolve({ data: [] })
    return Promise.resolve({ data: [] })
  })

  return mount(LogTreatmentView, { global: { stubs }, ...options })
}

beforeEach(() => {
  vi.clearAllMocks()
  setActivePinia(createPinia())
  mockRouteQuery = {}
  mockRouteParams = {}
})

// ── Tests ────────────────────────────────────────────────────────────────────

describe('LogTreatmentView', () => {
  it('renders form with AnimalSearchDropdown', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    expect(wrapper.find('form').exists()).toBe(true)
    expect(wrapper.find('.cow-search-dropdown').exists()).toBe(true)
  })

  it('populates medication dropdown from medicationsStore', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    const medSelect = wrapper.find('.med-select')
    expect(medSelect.exists()).toBe(true)
    const options = medSelect.findAll('option')
    // First option is placeholder + 2 medications
    expect(options).toHaveLength(3)
    expect(options[1].text()).toContain('Penicillin')
    expect(options[2].text()).toContain('Ibuprofen')
  })

  it('renders cost field accepting decimal numbers', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    const costInput = wrapper.find('#cost')
    expect(costInput.exists()).toBe(true)
    expect(costInput.attributes('type')).toBe('number')
    expect(costInput.attributes('step')).toBe('0.01')
  })

  it('renders vet visit checkbox toggle', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    const checkbox = wrapper.find('.checkbox-label input[type="checkbox"]')
    expect(checkbox.exists()).toBe(true)
  })

  it('shows vet name field when vet visit is checked', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    // Initially no vet name field
    expect(wrapper.find('#vet-name').exists()).toBe(false)

    // Check the vet visit checkbox
    const checkbox = wrapper.find('.checkbox-label input[type="checkbox"]')
    await checkbox.setValue(true)
    await flushPromises()

    expect(wrapper.find('#vet-name').exists()).toBe(true)
  })

  it('validates required cow field — blocks submit', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(api.post).not.toHaveBeenCalled()
  })

  it('validates required medication — blocks submit without medication', async () => {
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

  it('renders treatment date input', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    const dateInput = wrapper.find('#treatment-date')
    expect((dateInput.element as HTMLInputElement).value).toMatch(/^\d{2}\/\d{2}\/\d{4}$/)
    expect(wrapper.find('#treatment-date-time').attributes('type')).toBe('time')
  })

  it('shows add medication button for additional meds', async () => {
    const wrapper = createWrapper()
    await flushPromises()

    const addBtn = wrapper.find('.btn-add-med')
    expect(addBtn.exists()).toBe(true)

    // Click it to add another medication row
    await addBtn.trigger('click')
    await flushPromises()

    const medSelects = wrapper.findAll('.med-select')
    expect(medSelects).toHaveLength(2)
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

// ── Quick-add medication (Phase 20A) ────────────────────────────────────────

const NEW_MED = {
  id: 'med-new',
  name: 'Oxytetracycline',
  active_ingredient: null,
  withdrawal_milk_hours: 96,
  withdrawal_milk_days: 0,
  withdrawal_meat_hours: 0,
  withdrawal_meat_days: 28,
  default_dosage: 20,
  unit: 'ml',
  notes: null,
  is_active: true,
}

function loginAs(role: string, permissions: string[] = []) {
  useAuthStore().user = { id: 'user-1', role, permissions } as any
}

async function chooseAddNew(wrapper, rowIndex = 0) {
  const select = wrapper.findAll('.med-select')[rowIndex]
  await select.setValue('__add_new__')
  await flushPromises()
  return select
}

async function fillAndSaveDialog(wrapper) {
  await wrapper.find('#quick-med-name').setValue(NEW_MED.name)
  await wrapper.find('#quick-milk-hours').setValue('96')
  await wrapper.find('#quick-meat-days').setValue('28')
  await wrapper.find('#quick-med-dosage').setValue('20')
  await wrapper.find('#quick-med-unit').setValue('ml')
  await wrapper.find('.dialog form').trigger('submit')
  await flushPromises()
}

describe('LogTreatmentView — add medication inline', () => {
  it('hides "+ New medication" from a worker without can_manage_medications', async () => {
    loginAs('worker', ['can_log_treatments'])
    const wrapper = createWrapper()
    await flushPromises()

    const values = wrapper
      .find('.med-select')
      .findAll('option')
      .map((o) => o.attributes('value'))
    expect(values).not.toContain('__add_new__')
  })

  it('shows it as the last option for a worker with the permission', async () => {
    loginAs('worker', ['can_log_treatments', 'can_manage_medications'])
    const wrapper = createWrapper()
    await flushPromises()

    const options = wrapper.find('.med-select').findAll('option')
    expect(options[options.length - 1].attributes('value')).toBe('__add_new__')
    expect(options[options.length - 1].text()).toContain('treatments.addNewMedication')
  })

  it('opens the dialog and keeps the row on its previous medication', async () => {
    loginAs('admin')
    const wrapper = createWrapper()
    await flushPromises()

    const select = wrapper.find('.med-select')
    await select.setValue('med-1')
    await select.trigger('change')
    await chooseAddNew(wrapper)

    expect(wrapper.find('.dialog').exists()).toBe(true)
    expect((select.element as HTMLSelectElement).value).toBe('med-1')
  })

  it('cancel closes the dialog and leaves the previous selection', async () => {
    loginAs('admin')
    const wrapper = createWrapper()
    await flushPromises()

    const select = wrapper.find('.med-select')
    await select.setValue('med-2')
    await select.trigger('change')
    await chooseAddNew(wrapper)
    await wrapper.find('.dialog .btn-secondary').trigger('click')
    await flushPromises()

    expect(wrapper.find('.dialog').exists()).toBe(false)
    expect((select.element as HTMLSelectElement).value).toBe('med-2')
    expect(api.post).not.toHaveBeenCalled()
  })

  it('saves the medication, selects it in the row that opened the dialog and updates the preview', async () => {
    loginAs('admin')
    api.post.mockImplementation((url, body) =>
      url === '/medications'
        ? Promise.resolve({ data: { ...NEW_MED, id: body.id } })
        : Promise.resolve({ data: {} })
    )
    const wrapper = createWrapper()
    await flushPromises()

    // Two rows; open the dialog from the second
    await wrapper.find('.btn-add-med').trigger('click')
    const firstSelect = wrapper.findAll('.med-select')[0]
    await firstSelect.setValue('med-2')
    await firstSelect.trigger('change')
    await chooseAddNew(wrapper, 1)
    await fillAndSaveDialog(wrapper)

    const [url, body] = api.post.mock.calls[0]
    expect(url).toBe('/medications')
    expect(body).toMatchObject({
      name: NEW_MED.name,
      withdrawal_milk_hours: 96,
      withdrawal_meat_days: 28,
      default_dosage: 20,
      unit: 'ml',
    })

    expect(wrapper.find('.dialog').exists()).toBe(false)
    const selects = wrapper.findAll('.med-select')
    expect((selects[0].element as HTMLSelectElement).value).toBe('med-2')
    expect((selects[1].element as HTMLSelectElement).value).toBe(body.id)
    // Default dosage + unit filled from the new medication
    expect((wrapper.findAll('.dosage-input')[1].element as HTMLInputElement).value).toBe('20')
    expect(wrapper.findAll('.dosage-unit').some((u) => u.text() === 'ml')).toBe(true)
    // Withdrawal preview now warns (96h milk, 28d meat)
    expect(wrapper.find('.withdrawal-preview').classes()).toContain('has-withdrawal')
  })

  it('shows the server error in the dialog and keeps it open', async () => {
    loginAs('admin')
    api.post.mockRejectedValue(new Error('Medication name already exists'))
    const wrapper = createWrapper()
    await flushPromises()

    await chooseAddNew(wrapper)
    await fillAndSaveDialog(wrapper)

    expect(wrapper.find('.dialog').exists()).toBe(true)
    expect(wrapper.find('.dialog .form-error').text()).toContain('Medication name already exists')
    expect((wrapper.find('.med-select').element as HTMLSelectElement).value).toBe('')
  })

  it('offline: queues the medication before the treatment that uses it', async () => {
    loginAs('admin')
    mockRouteQuery = { animal_id: 'cow-1' }
    const offline = Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' })
    api.post.mockRejectedValue(offline)
    vi.mocked(syncManager.isOfflineError).mockReturnValue(true)
    const mockedDb = db as any
    mockedDb.medications.bulkGet = vi.fn(async (ids) => ids.map((id) => ({ ...NEW_MED, id })))
    mockedDb.animals.get = vi.fn().mockResolvedValue(undefined)

    const wrapper = createWrapper()
    await flushPromises()
    await chooseAddNew(wrapper)
    await fillAndSaveDialog(wrapper)

    const enqueue = vi.mocked(syncManager.enqueue)
    expect(enqueue).toHaveBeenCalledTimes(1)
    const [medType, medAction, medId] = enqueue.mock.calls[0]
    expect([medType, medAction]).toEqual(['medications', 'create'])
    expect((wrapper.find('.med-select').element as HTMLSelectElement).value).toBe(medId)

    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(enqueue).toHaveBeenCalledTimes(2)
    const [treatType, treatAction, , treatData] = enqueue.mock.calls[1]
    expect([treatType, treatAction]).toEqual(['treatments', 'create'])
    expect((treatData as any).medications[0].medication_id).toBe(medId)
    vi.mocked(syncManager.isOfflineError).mockReturnValue(false)
  })

  it('returns focus to the select that opened the dialog', async () => {
    loginAs('admin')
    const wrapper = createWrapper({ attachTo: document.body })
    await flushPromises()

    const select = wrapper.find('.med-select')
    await select.setValue('__add_new__')
    await flushPromises()
    await wrapper.find('.dialog .btn-secondary').trigger('click')
    await flushPromises()

    expect(document.activeElement).toBe(select.element)
    wrapper.unmount()
  })
})

// ── Treat a group (Phase 20C) ───────────────────────────────────────────────

describe('LogTreatmentView — many animals', () => {
  const pickerStub = {
    name: 'AnimalGroupPicker',
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template: '<div class="group-picker-stub" />',
  }

  async function bulkWrapper() {
    const wrapper = createWrapper({
      global: { stubs: { ...stubs, AnimalGroupPicker: pickerStub } },
    })
    await flushPromises()
    await wrapper.find('[data-test="mode-many"]').trigger('click')
    return wrapper
  }

  async function pick(wrapper, ids: string[]) {
    wrapper.findComponent({ name: 'AnimalGroupPicker' }).vm.$emit('update:modelValue', ids)
    await flushPromises()
  }

  it('toggles between one animal and the group picker, and hides the health-issue link', async () => {
    const wrapper = createWrapper({
      global: { stubs: { ...stubs, AnimalGroupPicker: pickerStub } },
    })
    await flushPromises()
    expect(wrapper.find('.cow-search-dropdown').exists()).toBe(true)
    expect(wrapper.find('.group-picker-stub').exists()).toBe(false)

    await wrapper.find('[data-test="mode-many"]').trigger('click')
    expect(wrapper.find('.cow-search-dropdown').exists()).toBe(false)
    expect(wrapper.find('.group-picker-stub').exists()).toBe(true)

    await wrapper.find('[data-test="mode-one"]').trigger('click')
    expect(wrapper.find('.cow-search-dropdown').exists()).toBe(true)
  })

  it('labels the cost with the number of animals and the share each', async () => {
    const wrapper = await bulkWrapper()
    await pick(wrapper, ['a', 'b', 'c'])
    await wrapper.find('#cost').setValue(100)
    // i18n mock returns keys, so check the label's source values instead
    expect((wrapper.vm as any).eachCost).toBe('33.33')
  })

  it('leaves out the per-animal share until a cost is entered', async () => {
    const wrapper = await bulkWrapper()
    await pick(wrapper, ['a', 'b'])
    expect(wrapper.find('label[for="cost"]').text()).toBe('treatments.bulkCostNoTotal')
    await wrapper.find('#cost').setValue(10)
    expect(wrapper.find('label[for="cost"]').text()).toBe('treatments.bulkCost')
  })

  it('blocks save when no animal is chosen', async () => {
    const wrapper = await bulkWrapper()
    ;(wrapper.vm as any).form.medications[0].medication_id = 'med-1'
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(api.post).not.toHaveBeenCalled()
    expect(wrapper.find('.field-error').exists()).toBe(true)
  })

  it('blocks more than 500 animals', async () => {
    const wrapper = await bulkWrapper()
    ;(wrapper.vm as any).form.medications[0].medication_id = 'med-1'
    await pick(
      wrapper,
      Array.from({ length: 501 }, (_, i) => `a${i}`)
    )
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(api.post).not.toHaveBeenCalled()
  })

  it('saves the group with one request and offers Undo to an admin', async () => {
    loginAs('admin')
    api.post.mockImplementation(async (_url, body: any) => ({
      data: {
        treatments: body.treatments.map((t: any) => ({ ...t, batch_id: body.batch_id })),
      },
    }))
    const { useToast } = await import('../composables/useToast')
    useToast().toasts.value = []
    const wrapper = await bulkWrapper()
    ;(wrapper.vm as any).form.medications[0].medication_id = 'med-1'
    await pick(wrapper, ['a', 'b'])
    await wrapper.find('#cost').setValue(10)

    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(api.post).toHaveBeenCalledTimes(1)
    const [url, body] = api.post.mock.calls[0]
    expect(url).toBe('/treatments/batch')
    expect(body.treatments.map((t: any) => t.animal_id)).toEqual(['a', 'b'])
    expect(body.total_cost).toBe(10)
    expect(mockReplace).toHaveBeenCalled()
    const toast = useToast().toasts.value.at(-1)
    expect(toast.type).toBe('success')
    expect(toast.action).toBeTruthy()
  })

  it('gives a worker no Undo button', async () => {
    loginAs('worker', ['can_log_treatments'])
    api.post.mockImplementation(async (_url, body: any) => ({
      data: { treatments: body.treatments.map((t: any) => ({ ...t, batch_id: body.batch_id })) },
    }))
    const { useToast } = await import('../composables/useToast')
    useToast().toasts.value = []
    const wrapper = await bulkWrapper()
    ;(wrapper.vm as any).form.medications[0].medication_id = 'med-1'
    await pick(wrapper, ['a'])
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(useToast().toasts.value.at(-1).action).toBeNull()
  })
})

// ── Edit mode (Phase 28) ─────────────────────────────────────────────────────

describe('LogTreatmentView edit mode', () => {
  const SAVED = {
    id: 'tx-9',
    animal_id: 'cow-9',
    tag_number: '009',
    animal_name: 'Daisy',
    medication_id: MEDICATIONS[0].id,
    medications: [
      { medication_id: MEDICATIONS[0].id, dosage: '5' },
      { medication_id: MEDICATIONS[1].id, dosage: '2' },
    ],
    treatment_date: '2026-11-02T08:00:00.000Z',
    cost: 40,
    is_vet_visit: false,
    vet_name: null,
    notes: 'First',
    health_issue_id: null,
  }

  async function editWrapper(row: Record<string, unknown> = SAVED, query = {}) {
    mockRouteParams = { id: 'tx-9' }
    mockRouteQuery = query
    const { useTreatmentsStore } = await import('../stores/treatments')
    const store = useTreatmentsStore()
    vi.spyOn(store, 'fetchOne').mockResolvedValue({ ...row })
    const update = vi
      .spyOn(store, 'update')
      .mockResolvedValue({ treatment: row, discardedMilk: [], queued: false })
    const updateBatch = vi
      .spyOn(store, 'updateBatch')
      .mockResolvedValue({ count: 3, discardedMilk: [], queued: false })
    const rowsOfBatch = vi.spyOn(store, 'rowsOfBatch')
    const { useHealthIssuesStore } = await import('../stores/healthIssues')
    vi.spyOn(useHealthIssuesStore(), 'fetchByAnimal').mockResolvedValue([])
    const wrapper = createWrapper()
    await flushPromises()
    return { wrapper, update, updateBatch, rowsOfBatch }
  }

  it('prefills every medicine, hides the one/many toggle and shows the animal read-only', async () => {
    const { wrapper } = await editWrapper()
    expect(wrapper.find('[data-test="mode-many"]').exists()).toBe(false)
    expect(wrapper.find('.cow-search-dropdown').exists()).toBe(false)
    expect(wrapper.find('.cow-readonly').text()).toContain('009')
    const selects = wrapper.findAll('select.med-select')
    expect(selects).toHaveLength(2)
    expect((selects[1].element as HTMLSelectElement).value).toBe(MEDICATIONS[1].id)
    expect((wrapper.find('#notes').element as HTMLTextAreaElement).value).toBe('First')
  })

  it('sends only what changed, then goes back to the treatment', async () => {
    const { wrapper, update } = await editWrapper()
    await wrapper.find('#notes').setValue('Second')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(update).toHaveBeenCalledWith('tx-9', { notes: 'Second' })
    expect(mockReplace).toHaveBeenCalledWith('/treatments/tx-9')
  })

  it('tells the detail how much milk the edit discarded', async () => {
    const { wrapper, update } = await editWrapper()
    update.mockResolvedValue({
      treatment: SAVED,
      discardedMilk: [{ id: 'm-1' }, { id: 'm-2' }],
      queued: false,
    })
    await wrapper.find('#cost').setValue('55')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(update).toHaveBeenCalledWith('tx-9', { cost: 55 })
    expect(mockReplace).toHaveBeenCalledWith({
      path: '/treatments/tx-9',
      query: { discarded: '2' },
    })
  })

  it('group edit: the total cost of the group, saved with one updateBatch', async () => {
    const row = { ...SAVED, batch_id: 'b-1', batch_size: 3, cost: 10 }
    const { useTreatmentsStore } = await import('../stores/treatments')
    vi.spyOn(useTreatmentsStore(), 'rowsOfBatch').mockResolvedValue([
      { id: 'tx-9', cost: 10 },
      { id: 'tx-10', cost: 10 },
      { id: 'tx-11', cost: 10.01 },
    ])
    const { wrapper, update, updateBatch } = await editWrapper(row, { group: '1' })
    expect(wrapper.find('.cow-readonly').text()).toContain('treatments.groupAnimals')
    expect((wrapper.find('#cost').element as HTMLInputElement).value).toBe('30.01')
    await wrapper.find('#cost').setValue('90')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(update).not.toHaveBeenCalled()
    expect(updateBatch).toHaveBeenCalledWith('b-1', { total_cost: 90 })
  })
})
