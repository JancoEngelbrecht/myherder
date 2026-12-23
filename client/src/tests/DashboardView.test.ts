import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises as flushVue } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import db from '../db/indexedDB'
import { connection, destroyListeners } from '../services/syncManager'
import { useHealthIssuesStore } from '../stores/healthIssues'

// fake-indexeddb answers on real timers, so promises alone are not enough
const flushPromises = async () => {
  await new Promise((r) => setTimeout(r, 40))
  await flushVue()
}
import DashboardView from '../views/DashboardView.vue'
import { useAuthStore } from '../stores/auth'
import { useFeatureFlagsStore } from '../stores/featureFlags'

const mockGet = vi.fn()

vi.mock('../services/api', () => ({
  default: {
    get: (...args) => mockGet(...args),
  },
}))

const stubs = {
  SyncIndicator: true,
  SyncPanel: true,
  RouterLink: { template: '<a v-bind="$attrs"><slot /></a>' },
}

function setAdmin() {
  const auth = useAuthStore()
  auth.user = {
    full_name: 'Farm Admin',
    username: 'admin',
    role: 'admin',
    permissions: [],
    farm_id: 'farm-1',
  }
}

function setWorker(permissions = []) {
  const auth = useAuthStore()
  auth.user = {
    full_name: 'Sipho',
    username: 'sipho',
    role: 'worker',
    permissions,
    farm_id: 'farm-1',
  }
}

function setAllFlags() {
  const store = useFeatureFlagsStore()
  store.flags = {
    breeding: true,
    milkRecording: true,
    healthIssues: true,
    treatments: true,
    analytics: true,
  }
}

/** Default mock for herd-summary + issues + withdrawal */
function setDefaultMocks() {
  mockGet.mockImplementation((url) => {
    if (url.includes('herd-summary')) {
      return Promise.resolve({
        data: {
          total: 79,
          by_status: [
            { status: 'active', count: 50 },
            { status: 'pregnant', count: 15 },
            { status: 'dry', count: 10 },
            { status: 'sick', count: 4 },
          ],
        },
      })
    }
    if (url.includes('health-issues')) {
      return Promise.resolve({
        data: [],
        headers: { 'x-total-count': '7' },
      })
    }
    if (url.includes('treatments/withdrawal')) {
      return Promise.resolve({
        // One entry per animal on withdrawal
        data: [
          { id: '1', animal_id: 'a1' },
          { id: '2', animal_id: 'a2' },
          { id: '3', animal_id: 'a3' },
        ],
      })
    }
    return Promise.resolve({ data: {} })
  })
}

describe('DashboardView', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    mockGet.mockReset()
    setActivePinia(createPinia())
    connection.value = 'online'
    if (!db.isOpen()) await db.open()
    for (const t of db.tables) await t.clear()
    setDefaultMocks()
  })

  afterEach(() => destroyListeners())

  it('renders greeting with user full name', async () => {
    setAdmin()
    setAllFlags()
    const wrapper = mount(DashboardView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.find('.greeting-text').text()).toContain('Farm Admin')
  })

  it('renders greeting with username when full_name missing', async () => {
    const auth = useAuthStore()
    auth.user = { username: 'sipho', role: 'admin', permissions: [], farm_id: 'farm-1' }
    setAllFlags()
    const wrapper = mount(DashboardView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.find('.greeting-text').text()).toContain('sipho')
  })

  it('greeting has no wave emoji', async () => {
    setAdmin()
    setAllFlags()
    const wrapper = mount(DashboardView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.find('.greeting-text').text()).not.toContain('👋')
  })

  it('shows herd card with total and pregnant count', async () => {
    setAdmin()
    setAllFlags()
    const wrapper = mount(DashboardView, { global: { stubs } })
    await flushPromises()

    const herdCard = wrapper.find('.herd-card')
    expect(herdCard.exists()).toBe(true)
    expect(herdCard.attributes('data-herd-total')).toBe('79')
    expect(herdCard.attributes('data-herd-pregnant')).toBe('15')
  })

  it('herd total leaves sold and dead animals out', async () => {
    setAdmin()
    setAllFlags()
    mockGet.mockImplementation((url) => {
      if (url.includes('herd-summary'))
        return Promise.resolve({
          data: {
            total: 949,
            by_status: [
              { status: 'active', count: 300 },
              { status: 'sold', count: 20 },
              { status: 'dead', count: 629 },
            ],
          },
        })
      if (url.includes('health-issues'))
        return Promise.resolve({ data: [], headers: { 'x-total-count': '0' } })
      return Promise.resolve({ data: [] })
    })
    const wrapper = mount(DashboardView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.find('.herd-card').attributes('data-herd-total')).toBe('300')
  })

  it('shows null herd total when herd-summary API fails', async () => {
    setAdmin()
    setAllFlags()
    mockGet.mockImplementation((url) => {
      if (url.includes('herd-summary')) return Promise.reject(new Error('offline'))
      if (url.includes('health-issues'))
        return Promise.resolve({ data: [], headers: { 'x-total-count': '0' } })
      if (url.includes('treatments/withdrawal')) return Promise.resolve({ data: [] })
      return Promise.resolve({ data: {} })
    })
    const wrapper = mount(DashboardView, { global: { stubs } })
    await flushPromises()

    // herd-card data attribute is absent when API fails (null value removes attribute)
    const herdCard = wrapper.find('.herd-card')
    expect(herdCard.attributes('data-herd-total')).toBeUndefined()
  })

  it('shows open issue count in alert card', async () => {
    setAdmin()
    setAllFlags()
    const wrapper = mount(DashboardView, { global: { stubs } })
    await flushPromises()

    const issuesCard = wrapper.find('[data-issue-count]')
    expect(issuesCard.exists()).toBe(true)
    expect(issuesCard.attributes('data-issue-count')).toBe('7')
  })

  it('shows withdrawal count in alert card', async () => {
    setAdmin()
    setAllFlags()
    const wrapper = mount(DashboardView, { global: { stubs } })
    await flushPromises()

    const withdrawalCard = wrapper.find('[data-withdrawal-count]')
    expect(withdrawalCard.exists()).toBe(true)
    expect(withdrawalCard.attributes('data-withdrawal-count')).toBe('3')
  })

  it('shows no number (a dash) for the issue count when nothing answered and the phone has none', async () => {
    setAdmin()
    setAllFlags()
    mockGet.mockImplementation((url) => {
      if (url.includes('herd-summary'))
        return Promise.resolve({ data: { total: 10, by_status: [] } })
      if (url.includes('health-issues')) return Promise.reject(new Error('offline'))
      if (url.includes('treatments/withdrawal')) return Promise.resolve({ data: [] })
      return Promise.resolve({ data: {} })
    })
    const wrapper = mount(DashboardView, { global: { stubs } })
    await flushPromises()

    const issuesCard = wrapper.findAll('.option-btn')[0]
    // Never a false 0: the number is not known
    expect(issuesCard.attributes('data-issue-count')).toBeUndefined()
    expect(issuesCard.find('.option-count').text()).toBe('–')
  })

  it('shows no number (a dash) for the withdrawal count when nothing answered', async () => {
    setAdmin()
    setAllFlags()
    mockGet.mockImplementation((url) => {
      if (url.includes('herd-summary'))
        return Promise.resolve({ data: { total: 10, by_status: [] } })
      if (url.includes('health-issues'))
        return Promise.resolve({ data: [], headers: { 'x-total-count': '0' } })
      if (url.includes('treatments/withdrawal')) return Promise.reject(new Error('offline'))
      return Promise.resolve({ data: {} })
    })
    const wrapper = mount(DashboardView, { global: { stubs } })
    await flushPromises()

    const withdrawalCard = wrapper.findAll('.option-btn')[1]
    expect(withdrawalCard.attributes('data-withdrawal-count')).toBeUndefined()
    expect(withdrawalCard.find('.option-count').text()).toBe('–')
  })

  it('skips issue count fetch when worker lacks can_log_issues', async () => {
    setWorker(['can_record_milk'])
    setAllFlags()
    const wrapper = mount(DashboardView, { global: { stubs } })
    await flushPromises()

    const calls = mockGet.mock.calls.map((c) => c[0])
    expect(calls.some((u) => u.includes('health-issues'))).toBe(false)
    // Issues alert card should not be visible
    expect(wrapper.find('.alert-card').exists()).toBe(false)
  })

  it('skips withdrawal fetch when worker lacks can_log_treatments', async () => {
    setWorker(['can_record_milk'])
    setAllFlags()
    mount(DashboardView, { global: { stubs } })
    await flushPromises()

    const calls = mockGet.mock.calls.map((c) => c[0])
    expect(calls.some((u) => u.includes('treatments/withdrawal'))).toBe(false)
  })

  it('admin with all flags sees herd card + milk + breeding + treatment + health action cards', async () => {
    setAdmin()
    setAllFlags()
    const wrapper = mount(DashboardView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.find('.herd-card').exists()).toBe(true)
    expect(wrapper.findAll('.action-card')).toHaveLength(4) // breeding, health, treatment, milk
  })

  it('shows more options section with open issues, withdrawal, and analytics buttons', async () => {
    setAdmin()
    setAllFlags()
    const wrapper = mount(DashboardView, { global: { stubs } })
    await flushPromises()

    const moreOptions = wrapper.find('.more-options')
    expect(moreOptions.exists()).toBe(true)
    expect(wrapper.findAll('.option-btn')).toHaveLength(3) // open issues, withdrawal, analytics
  })

  it('worker with only can_record_milk sees only herd card and milk card', async () => {
    setWorker(['can_record_milk'])
    setAllFlags()
    const wrapper = mount(DashboardView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.find('.herd-card').exists()).toBe(true)
    // milk card only
    const actionCards = wrapper.findAll('.action-card')
    expect(actionCards).toHaveLength(1)
    // no more-options buttons (no analytics/issues/withdrawal permission)
    expect(wrapper.findAll('.option-btn')).toHaveLength(0)
  })

  it('hides action cards when feature flags are disabled', async () => {
    setAdmin()
    const store = useFeatureFlagsStore()
    store.flags = {
      breeding: false,
      milkRecording: false,
      healthIssues: false,
      treatments: false,
      analytics: false,
    }

    const wrapper = mount(DashboardView, { global: { stubs } })
    await flushPromises()

    // Only herd card remains
    expect(wrapper.find('.herd-card').exists()).toBe(true)
    expect(wrapper.findAll('.action-card')).toHaveLength(0)
    expect(wrapper.findAll('.option-btn')).toHaveLength(0)
  })

  it('skips herd summary fetch when worker lacks can_view_analytics', async () => {
    setWorker(['can_record_milk'])
    setAllFlags()
    mount(DashboardView, { global: { stubs } })
    await flushPromises()

    const calls = mockGet.mock.calls.map((c) => c[0])
    expect(calls.some((u) => u.includes('herd-summary'))).toBe(false)
  })
})

// Each card shows the phone's number at once; the server's replaces it
describe('DashboardView — phone first', () => {
  const hang = () => new Promise(() => {})
  const today = new Date().toISOString().slice(0, 10)

  beforeEach(async () => {
    vi.clearAllMocks()
    mockGet.mockReset()
    setActivePinia(createPinia())
    connection.value = 'online'
    if (!db.isOpen()) await db.open()
    for (const t of db.tables) await t.clear()
    await db.syncMeta.put({ key: 'lastPullTimestamp', value: 'x' })
    await db.animals.bulkPut([
      {
        id: 'a1',
        tag_number: '1',
        status: 'active',
        sex: 'female',
        life_phase_override: 'cow',
        updated_at: 'x',
      },
      { id: 'a2', tag_number: '2', status: 'pregnant', sex: 'female', updated_at: 'x' },
      { id: 'a3', tag_number: '3', status: 'dead', sex: 'female', updated_at: 'x' },
      { id: 'a4', tag_number: '4', status: 'sold', sex: 'female', updated_at: 'x' },
      {
        id: 'a5',
        tag_number: 'KI-1',
        status: 'active',
        sex: 'male',
        is_external: 1,
        updated_at: 'x',
      },
    ])
    await db.healthIssues.bulkPut([
      { id: 'i1', animal_id: 'a1', status: 'open', observed_at: '2026-03-01T00:00:00Z' },
      { id: 'i2', animal_id: 'a2', status: 'resolved', observed_at: '2026-03-01T00:00:00Z' },
      { id: 'i3', animal_id: 'a2', status: 'open', observed_at: '2026-03-02T00:00:00Z' },
    ])
    await db.treatments.bulkPut([
      {
        id: 't1',
        animal_id: 'a1',
        treatment_date: today,
        withdrawal_end_milk: '2999-01-01T00:00:00Z',
        medication_name: 'X',
      },
    ])
    mockGet.mockImplementation(hang)
  })

  it("shows the phone's numbers while every request is out (dead, sold and AI bulls not counted)", async () => {
    setAdmin()
    setAllFlags()
    const wrapper = mount(DashboardView, { global: { stubs } })
    await flushPromises()

    const herd = wrapper.find('.herd-card')
    expect(herd.attributes('data-herd-total')).toBe('2')
    expect(herd.attributes('data-herd-pregnant')).toBe('1')
    expect(wrapper.find('[data-issue-count]').attributes('data-issue-count')).toBe('2')
    expect(wrapper.find('[data-withdrawal-count]').attributes('data-withdrawal-count')).toBe('1')
  })

  it('the issue card shows the same number as the open list', async () => {
    setAdmin()
    setAllFlags()
    const wrapper = mount(DashboardView, { global: { stubs } })
    await flushPromises()
    const store = useHealthIssuesStore()
    await store.fetchAll({ status: 'open', page: 1, limit: 20 })

    expect(wrapper.find('[data-issue-count]').attributes('data-issue-count')).toBe(
      String(store.allIssuesTotal)
    )
  })

  it('does not know the numbers on a phone that never finished downloading: dashes, no attribute', async () => {
    await db.syncMeta.delete('lastPullTimestamp')
    await db.animals.clear()
    await db.healthIssues.clear()
    await db.treatments.clear()
    setAdmin()
    setAllFlags()
    const wrapper = mount(DashboardView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.find('.herd-card').attributes('data-herd-total')).toBeUndefined()
    expect(wrapper.find('[data-issue-count]').exists()).toBe(false)
    expect(wrapper.findAll('.option-count').map((c) => c.text())).toEqual(['–', '–'])
  })

  it("the server's answer replaces the phone's number", async () => {
    mockGet.mockImplementation((url) => {
      if (url.includes('herd-summary'))
        return Promise.resolve({
          data: {
            total: 12,
            by_status: [
              { status: 'active', count: 8 },
              { status: 'pregnant', count: 4 },
            ],
          },
        })
      if (url.includes('health-issues'))
        return Promise.resolve({ data: [], headers: { 'x-total-count': '9' } })
      return hang()
    })
    setAdmin()
    setAllFlags()
    const wrapper = mount(DashboardView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.find('.herd-card').attributes('data-herd-total')).toBe('12')
    expect(wrapper.find('[data-issue-count]').attributes('data-issue-count')).toBe('9')
  })

  it("an issue changed here and not sent yet keeps the phone's count", async () => {
    await db.syncQueue.add({
      id: 'i1',
      entityType: 'healthIssues',
      action: 'update',
      data: { status: 'resolved' },
      createdAt: 'x',
      attempts: 0,
    })
    await db.healthIssues.update('i1', { status: 'resolved' })
    mockGet.mockImplementation((url) =>
      url.includes('health-issues')
        ? Promise.resolve({ data: [], headers: { 'x-total-count': '2' } })
        : hang()
    )
    setAdmin()
    setAllFlags()
    const wrapper = mount(DashboardView, { global: { stubs } })
    await flushPromises()

    // The server still counts i1 as open; the phone knows it was resolved here
    expect(wrapper.find('[data-issue-count]').attributes('data-issue-count')).toBe('1')
  })

  it("offline: no request at all, the phone's numbers stand", async () => {
    connection.value = 'offline'
    setAdmin()
    setAllFlags()
    const wrapper = mount(DashboardView, { global: { stubs } })
    await flushPromises()

    expect(mockGet).not.toHaveBeenCalled()
    expect(wrapper.find('.herd-card').attributes('data-herd-total')).toBe('2')
  })

  it('a worker without the permissions gets no card, no request and no phone read', async () => {
    const issues = vi.spyOn(db.healthIssues, 'toArray')
    const animals = vi.spyOn(db.animals, 'toArray')
    setWorker(['can_record_milk'])
    setAllFlags()
    const wrapper = mount(DashboardView, { global: { stubs } })
    await flushPromises()

    expect(mockGet).not.toHaveBeenCalled()
    expect(issues).not.toHaveBeenCalled()
    expect(animals).not.toHaveBeenCalled()
    expect(wrapper.find('.herd-card').attributes('data-herd-total')).toBeUndefined()
    expect(wrapper.find('[data-issue-count]').exists()).toBe(false)
    expect(wrapper.find('[data-withdrawal-count]').exists()).toBe(false)
  })

  it('a module switched off asks for nothing', async () => {
    setAdmin()
    const store = useFeatureFlagsStore()
    store.flags = {
      breeding: false,
      milkRecording: false,
      healthIssues: false,
      treatments: false,
      analytics: false,
    }
    mount(DashboardView, { global: { stubs } })
    await flushPromises()

    const urls = mockGet.mock.calls.map((c) => c[0])
    expect(urls.some((u) => u.includes('health-issues') || u.includes('withdrawal'))).toBe(false)
  })
})
