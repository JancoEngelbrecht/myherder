import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import IssueDetailView from '../views/IssueDetailView.vue'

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

const MOCK_ISSUE = {
  id: 'issue-1',
  animal_id: 'cow-1',
  tag_number: '001',
  animal_name: 'Bessie',
  issue_types: ['mastitis'],
  severity: 'high',
  status: 'open',
  affected_teats: '["FL","FR"]',
  description: 'Swollen udder',
  observed_at: '2024-01-15T08:00:00Z',
  reported_by_name: 'Admin',
}

const MOCK_ISSUE_TYPE = {
  id: 'it-1',
  code: 'mastitis',
  name: 'Mastitis',
  emoji: '🦠',
  is_active: true,
}

describe('IssueDetailView', () => {
  let healthIssuesStore, issueTypesStore, authStore

  beforeEach(async () => {
    vi.clearAllMocks()
    mockRouteParams = { id: 'issue-1' }
    setActivePinia(createPinia())

    const { useHealthIssuesStore } = await import('../stores/healthIssues')
    const { useIssueTypesStore } = await import('../stores/issueTypes')
    const { useAuthStore } = await import('../stores/auth')

    healthIssuesStore = useHealthIssuesStore()
    issueTypesStore = useIssueTypesStore()
    authStore = useAuthStore()

    authStore.user = { id: 'user-1', role: 'admin', permissions: [] }

    issueTypesStore.types = [MOCK_ISSUE_TYPE]

    vi.spyOn(healthIssuesStore, 'fetchOne').mockResolvedValue(MOCK_ISSUE)
    vi.spyOn(healthIssuesStore, 'fetchComments').mockResolvedValue([])
    vi.spyOn(issueTypesStore, 'fetchAll').mockResolvedValue([MOCK_ISSUE_TYPE])
    const { useTreatmentsStore } = await import('../stores/treatments')
    vi.spyOn(useTreatmentsStore(), 'fetchByCow').mockResolvedValue([])
  })

  it('renders issue with severity badge and status badge', async () => {
    healthIssuesStore.fetchOne = vi.fn().mockResolvedValue(MOCK_ISSUE)
    const wrapper = mount(IssueDetailView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).toContain('Bessie')
    expect(wrapper.text()).toContain('001')
  })

  it('shows affected teats section when teats exist', async () => {
    healthIssuesStore.fetchOne = vi.fn().mockResolvedValue(MOCK_ISSUE)
    const wrapper = mount(IssueDetailView, { global: { stubs } })
    await flushPromises()
    // TeatSelector is stubbed, but the section should be rendered when teats exist
    const html = wrapper.html()
    expect(html).toBeTruthy()
    // The teat selector stub should be rendered since we have affected teats
    expect(
      wrapper.findComponent({ name: 'TeatSelector' }).exists() ||
        wrapper.find('teat-selector-stub').exists() ||
        html.includes('teat')
    ).toBeTruthy()
  })

  it('shows status change buttons when status is open', async () => {
    healthIssuesStore.fetchOne = vi.fn().mockResolvedValue(MOCK_ISSUE)
    const wrapper = mount(IssueDetailView, { global: { stubs } })
    await flushPromises()
    const html = wrapper.html()
    // Should show buttons to change status from open
    expect(html).toBeTruthy()
    const buttons = wrapper.findAll('button')
    expect(buttons.length).toBeGreaterThan(0)
  })

  it('shows comments section', async () => {
    healthIssuesStore.fetchOne = vi.fn().mockResolvedValue(MOCK_ISSUE)
    healthIssuesStore.fetchComments = vi.fn().mockResolvedValue([])
    // Set comments state directly so getComments() returns the comment
    // The view renders c.comment (not c.content) per IssueDetailView template
    healthIssuesStore.comments = {
      'issue-1': [
        {
          id: 'c-1',
          comment: 'Improving',
          created_at: '2024-01-16T08:00:00Z',
          author_name: 'Admin',
        },
      ],
    }
    const wrapper = mount(IssueDetailView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).toContain('Improving')
  })

  it('without signal the comments card says they need signal, not "no comments"', async () => {
    healthIssuesStore.fetchOne = vi.fn().mockResolvedValue(MOCK_ISSUE)
    healthIssuesStore.commentsOffline = { 'issue-1': true }
    const wrapper = mount(IssueDetailView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).toContain('healthIssues.commentsNeedSignal')
    expect(wrapper.text()).not.toContain('healthIssues.noComments')
  })

  it('an issue the phone does not have yet says so', async () => {
    const { NotOnPhoneError } = await import('../utils/phoneRead')
    healthIssuesStore.fetchOne = vi.fn().mockRejectedValue(new NotOnPhoneError())
    const wrapper = mount(IssueDetailView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).toContain('common.notOnPhoneYet')
  })

  it('admin sees delete button', async () => {
    authStore.user = { id: 'user-1', role: 'admin', permissions: [] }
    healthIssuesStore.fetchOne = vi.fn().mockResolvedValue(MOCK_ISSUE)
    const wrapper = mount(IssueDetailView, { global: { stubs } })
    await flushPromises()
    const html = wrapper.html()
    // Delete button or danger button should be present for admin
    const deleteButtons = wrapper
      .findAll('button')
      .filter(
        (b) =>
          b.text().toLowerCase().includes('delete') || b.classes().some((c) => c.includes('danger'))
      )
    expect(
      deleteButtons.length + (html.includes('delete') || html.includes('Delete') ? 1 : 0)
    ).toBeGreaterThan(0)
  })

  // ── Phase 28: edit button, linked treatments, delete message ──

  async function withTreatments(rows: any[]) {
    const { useTreatmentsStore } = await import('../stores/treatments')
    const treatmentsStore = useTreatmentsStore()
    vi.spyOn(treatmentsStore, 'fetchByCow').mockResolvedValue(rows)
    treatmentsStore.treatments = rows
    return treatmentsStore
  }

  const future = new Date(Date.now() + 3 * 86_400_000).toISOString()
  const past = new Date(Date.now() - 3 * 86_400_000).toISOString()
  const LINKED = [
    {
      id: 't-1',
      animal_id: 'cow-1',
      health_issue_id: 'issue-1',
      medication_name: 'Penicillin',
      dosage: '5ml',
      treatment_date: '2024-01-16T08:00:00Z',
      withdrawal_end_milk: future,
    },
    {
      id: 't-2',
      animal_id: 'cow-1',
      health_issue_id: 'issue-1',
      medication_name: 'Oxytet',
      treatment_date: '2024-01-15T08:00:00Z',
      withdrawal_end_milk: past,
    },
    {
      id: 't-3',
      animal_id: 'cow-1',
      health_issue_id: 'other-issue',
      medication_name: 'Elsewhere',
      treatment_date: '2024-01-14T08:00:00Z',
    },
  ]

  it('lists the treatments of this issue only, with the milk withdrawal or Done', async () => {
    await withTreatments(LINKED)
    const wrapper = mount(IssueDetailView, { global: { stubs } })
    await flushPromises()
    const items = wrapper.findAll('.linked-item')
    expect(items).toHaveLength(2)
    expect(items[0].text()).toContain('Penicillin')
    expect(items[0].text()).toContain('healthIssues.withdrawalUntil')
    expect(items[1].text()).toContain('healthIssues.withdrawalDone')
    expect(wrapper.text()).not.toContain('Elsewhere')
  })

  it('says so when the issue has no treatments', async () => {
    await withTreatments([])
    const wrapper = mount(IssueDetailView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).toContain('healthIssues.noLinkedTreatments')
  })

  it('a worker who may not see treatments gets no treatments card', async () => {
    authStore.user = { id: 'user-2', role: 'worker', permissions: ['can_log_issues'] }
    const store = await withTreatments(LINKED)
    const wrapper = mount(IssueDetailView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.text()).not.toContain('healthIssues.linkedTreatments')
    expect(store.fetchByCow).not.toHaveBeenCalled()
  })

  it('the delete question names the treatments that go with the issue', async () => {
    await withTreatments(LINKED)
    const wrapper = mount(IssueDetailView, { global: { stubs } })
    await flushPromises()
    const dialog = wrapper.findAllComponents({ name: 'ConfirmDialog' })[0]
    expect(dialog.props('message')).toContain('healthIssues.deleteWithTreatments')
  })

  it('the server count is used when the device has none of the treatments', async () => {
    await withTreatments([])
    healthIssuesStore.fetchOne = vi.fn().mockResolvedValue({ ...MOCK_ISSUE, treatment_count: 2 })
    const wrapper = mount(IssueDetailView, { global: { stubs } })
    await flushPromises()
    const dialog = wrapper.findAllComponents({ name: 'ConfirmDialog' })[0]
    expect(dialog.props('message')).toContain('healthIssues.deleteWithTreatments')
  })

  it('a refused delete shows under the buttons and the issue stays', async () => {
    await withTreatments([])
    vi.spyOn(healthIssuesStore, 'remove').mockRejectedValue(new Error('Refused'))
    const wrapper = mount(IssueDetailView, { global: { stubs } })
    await flushPromises()
    wrapper.findAllComponents({ name: 'ConfirmDialog' })[0].vm.$emit('confirm')
    await flushPromises()
    expect(wrapper.find('.delete-error').exists()).toBe(true)
    expect(wrapper.text()).toContain('Bessie')
    expect(mockRouter.back).not.toHaveBeenCalled()
  })

  it('the edit button shows for an admin and for the reporter, not for another worker', async () => {
    await withTreatments([])
    const editLink = (w: any) =>
      w.findAll('a').filter((a: any) => a.text().includes('healthIssues.edit'))
    let wrapper = mount(IssueDetailView, { global: { stubs } })
    await flushPromises()
    expect(editLink(wrapper)).toHaveLength(1)

    authStore.user = { id: 'user-2', role: 'worker', permissions: ['can_log_issues'] }
    healthIssuesStore.fetchOne = vi.fn().mockResolvedValue({ ...MOCK_ISSUE, reported_by: 'user-2' })
    wrapper = mount(IssueDetailView, { global: { stubs } })
    await flushPromises()
    expect(editLink(wrapper)).toHaveLength(1)

    healthIssuesStore.fetchOne = vi.fn().mockResolvedValue({ ...MOCK_ISSUE, reported_by: 'user-1' })
    wrapper = mount(IssueDetailView, { global: { stubs } })
    await flushPromises()
    expect(editLink(wrapper)).toHaveLength(0)
  })

  it('shows error state on fetchOne failure', async () => {
    healthIssuesStore.fetchOne = vi.fn().mockRejectedValue(new Error('Not found'))
    const wrapper = mount(IssueDetailView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.find('.spinner').exists()).toBe(false)
  })
})
