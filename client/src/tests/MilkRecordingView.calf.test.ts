// Phase 29: the milk screen advises calf milk for 5 days after calving; the worker
// decides, withdrawal wins, and the footer names milk given and usable milk apart.
// Real IndexedDB and stores; only the API is mocked.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  RouterLink: { template: '<a><slot /></a>', props: ['to'] },
}))

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}))

import MilkRecordingView from '../views/MilkRecordingView.vue'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db from '../db/indexedDB'
import { addDays } from '../utils/farmTime'
import { connection, destroyListeners } from '../services/syncManager'

const api = _api as unknown as MockedApi

const stubs = {
  AppHeader: { template: '<div class="app-header"><slot /></div>' },
  SearchInput: { template: '<input class="search-input" />' },
  MilkEntryCard: {
    template: '<div class="milk-entry-card" />',
    props: [
      'cow',
      'record',
      'syncStatus',
      'onWithdrawal',
      'withdrawalUntil',
      'duplicateSample',
      'readonly',
      'calfDay',
      'calvedOn',
      'milkUse',
    ],
    emits: ['update', 'update-sample', 'update-use'],
  },
}

/** The date the milk screen starts on (the device's own date, like useMilkSessionClock). */
function deviceToday() {
  const now = new Date()
  const two = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`
}
const TODAY = deviceToday()
const future = new Date(Date.now() + 86400000 * 5).toISOString()

const cow = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  tag_number: id,
  sex: 'female',
  status: 'active',
  life_phase_override: 'cow',
  ...extra,
})

let withdrawals: any[] = []
let session: any[] = []
let herd: any[] = []
function answers() {
  api.get.mockImplementation((url: string) => {
    if (url === '/milk-records/withdrawals') return Promise.resolve({ data: withdrawals })
    if (url === '/animals') return Promise.resolve({ data: herd, headers: {} })
    if (url === '/milk-records') return Promise.resolve({ data: session })
    return Promise.resolve({ data: [] })
  })
}

const cards = (wrapper: any) => wrapper.findAllComponents(stubs.MilkEntryCard)
const cardOf = (wrapper: any, id: string) =>
  cards(wrapper).find((c: any) => c.props('cow').id === id)
let wrapper: any

async function mountView() {
  wrapper = mount(MilkRecordingView, { global: { stubs } })
  await vi.waitFor(() => expect(cards(wrapper).length).toBe(herd.length), { timeout: 5000 })
  await new Promise((r) => setTimeout(r, 30))
  await flushPromises()
}

beforeEach(async () => {
  vi.clearAllMocks()
  api.get.mockReset()
  setActivePinia(createPinia())
  connection.value = 'online'
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
  await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-12-17T10:00:00Z' })
  withdrawals = []
  session = []
  herd = []
})

afterEach(() => {
  wrapper?.unmount()
  destroyListeners()
})

async function useHerd(rows: any[]) {
  herd = rows
  await db.animals.bulkPut(rows)
  answers()
}

describe('MilkRecordingView calf milk', () => {
  it('a cow that calved today shows day 1 on Calf; opening the session saves nothing', async () => {
    await useHerd([cow('c1', { last_calving_date: TODAY }), cow('c2')])
    await mountView()

    expect(cardOf(wrapper, 'c1').props()).toMatchObject({
      calfDay: 1,
      calvedOn: TODAY,
      milkUse: 'calf',
    })
    expect(cardOf(wrapper, 'c2').props()).toMatchObject({ calfDay: null, milkUse: null })
    expect(api.post).not.toHaveBeenCalled()
    expect(api.put).not.toHaveBeenCalled()
  })

  it('day 6 has no banner', async () => {
    await useHerd([cow('c1', { last_calving_date: addDays(TODAY, -5) })])
    await mountView()
    expect(cardOf(wrapper, 'c1').props('calfDay')).toBeNull()
  })

  it("the cow's last choice (Use on day 4) starts day 5 on Use", async () => {
    const calved = addDays(TODAY, -4)
    await useHerd([cow('c1', { last_calving_date: calved })])
    await db.milkRecords.bulkPut([
      {
        id: 'm1',
        animal_id: 'c1',
        session: 'morning',
        recording_date: addDays(TODAY, -2),
        litres: 5,
        milk_use: 'calf',
      },
      {
        id: 'm2',
        animal_id: 'c1',
        session: 'afternoon',
        recording_date: addDays(TODAY, -1),
        litres: 6,
        milk_use: 'used',
      },
    ])
    await mountView()
    expect(cardOf(wrapper, 'c1').props()).toMatchObject({ calfDay: 5, milkUse: 'used' })
  })

  it('on withdrawal the banner and buttons stay away, and litres go as withdrawal milk', async () => {
    await useHerd([cow('c1', { last_calving_date: TODAY })])
    withdrawals = [{ animal_id: 'c1', withdrawal_end_milk: future }]
    api.post.mockImplementation(async (_url, body) => ({ data: body }))
    await mountView()

    const card = cardOf(wrapper, 'c1')
    expect(card.props()).toMatchObject({ onWithdrawal: true, calfDay: null, milkUse: null })
    card.vm.$emit('update', 9)
    await vi.waitFor(() => expect(api.post).toHaveBeenCalled(), { timeout: 4000 })
    expect(api.post).toHaveBeenCalledWith(
      '/milk-records',
      expect.objectContaining({ litres: 9, milk_use: 'withdrawal', milk_discarded: true }),
      expect.anything()
    )
  })

  it('a withdrawal answer arriving late takes the buttons away and wins', async () => {
    await useHerd([cow('c1', { last_calving_date: TODAY })])
    let answer!: (v: any) => void
    const late = new Promise((resolve) => (answer = resolve))
    api.get.mockImplementation((url: string) => {
      if (url === '/milk-records/withdrawals') return late
      if (url === '/animals') return Promise.resolve({ data: herd, headers: {} })
      return Promise.resolve({ data: [] })
    })
    api.post.mockImplementation(async (_url, body) => ({ data: body }))
    await mountView()
    expect(cardOf(wrapper, 'c1').props('milkUse')).toBe('calf')
    cardOf(wrapper, 'c1').vm.$emit('update-use', 'used')

    answer({ data: [{ animal_id: 'c1', withdrawal_end_milk: future }] })
    await vi.waitFor(() => expect(cardOf(wrapper, 'c1').props('onWithdrawal')).toBe(true))
    expect(cardOf(wrapper, 'c1').props('milkUse')).toBeNull()

    cardOf(wrapper, 'c1').vm.$emit('update', 6)
    await vi.waitFor(() => expect(api.post).toHaveBeenCalled(), { timeout: 4000 })
    expect(api.post).toHaveBeenCalledWith(
      '/milk-records',
      expect.objectContaining({ milk_use: 'withdrawal', milk_discarded: true }),
      expect.anything()
    )
  })

  it('pressing Use before the litres: the create carries it', async () => {
    await useHerd([cow('c1', { last_calving_date: TODAY })])
    api.post.mockImplementation(async (_url, body) => ({ data: body }))
    await mountView()

    const card = cardOf(wrapper, 'c1')
    card.vm.$emit('update-use', 'used')
    await flushPromises()
    expect(cardOf(wrapper, 'c1').props('milkUse')).toBe('used')
    expect(api.post).not.toHaveBeenCalled()

    card.vm.$emit('update', 11)
    await vi.waitFor(() => expect(api.post).toHaveBeenCalled(), { timeout: 4000 })
    expect(api.post).toHaveBeenCalledWith(
      '/milk-records',
      expect.objectContaining({ litres: 11, milk_use: 'used', milk_discarded: false }),
      expect.anything()
    )
  })

  it('litres without pressing anything go to the calf', async () => {
    await useHerd([cow('c1', { last_calving_date: TODAY })])
    api.post.mockImplementation(async (_url, body) => ({ data: body }))
    await mountView()
    cardOf(wrapper, 'c1').vm.$emit('update', 4)
    await vi.waitFor(() => expect(api.post).toHaveBeenCalled(), { timeout: 4000 })
    expect(api.post).toHaveBeenCalledWith(
      '/milk-records',
      expect.objectContaining({ milk_use: 'calf', milk_discarded: true }),
      expect.anything()
    )
  })

  it('a milking saved before the calving was logged shows as Use and is not changed', async () => {
    await useHerd([cow('c1', { last_calving_date: TODAY })])
    session = [
      {
        id: 'r1',
        animal_id: 'c1',
        session: 'morning',
        recording_date: TODAY,
        litres: 8,
        milk_use: null,
        milk_discarded: false,
      },
    ]
    await mountView()
    expect(cardOf(wrapper, 'c1').props('milkUse')).toBe('used')
    expect(api.put).not.toHaveBeenCalled()
  })

  it('a litres edit of milk the server marked as withdrawal keeps it withdrawal', async () => {
    await useHerd([cow('c1')])
    session = [
      {
        id: 'r1',
        animal_id: 'c1',
        session: 'morning',
        recording_date: TODAY,
        litres: 8,
        milk_use: 'withdrawal',
        milk_discarded: true,
        updated_at: '2026-12-17T09:00:00Z',
      },
    ]
    api.put.mockImplementation(async (_url, body) => ({ data: { ...session[0], ...body } }))
    await mountView()
    cardOf(wrapper, 'c1').vm.$emit('update', 9)
    await vi.waitFor(() => expect(api.put).toHaveBeenCalled(), { timeout: 4000 })
    expect(api.put).toHaveBeenCalledWith(
      '/milk-records/r1',
      expect.objectContaining({ litres: 9, milk_use: 'withdrawal', milk_discarded: true }),
      expect.anything()
    )
  })

  it('the footer names milk given, withdrawal, calf and usable milk', async () => {
    await useHerd([cow('c1', { last_calving_date: TODAY }), cow('c2'), cow('c3'), cow('c4')])
    withdrawals = [{ animal_id: 'c3', withdrawal_end_milk: future }]
    const row = (id: string, animal_id: string, litres: number, milk_use: string | null) => ({
      id,
      animal_id,
      session: 'morning',
      recording_date: TODAY,
      litres,
      milk_use,
      milk_discarded: milk_use === 'calf' || milk_use === 'withdrawal',
    })
    session = [
      row('r1', 'c1', 4, 'calf'),
      row('r2', 'c2', 10, null),
      row('r3', 'c3', 3, 'withdrawal'),
    ]
    await mountView()

    expect(wrapper.vm.summary).toEqual({
      recorded: 3,
      given: 17,
      withdrawal: 3,
      calf: 4,
      takenOut: 0,
      usableBeforeTakenOut: 10,
      usable: 10,
    })
    expect(wrapper.find('[data-summary-litres]').text()).toBe(
      'milkRecording.summaryGiven • milkRecording.summaryWithdrawal • milkRecording.summaryCalf • milkRecording.summaryUsable'
    )
  })

  it('milk taken out of the session leaves the usable total (part B), not clamped', async () => {
    await useHerd([cow('c1')])
    session = [
      {
        id: 'r1',
        animal_id: 'c1',
        session: 'morning',
        recording_date: TODAY,
        litres: 6,
        milk_use: null,
        milk_discarded: false,
      },
    ]
    api.get.mockImplementation((url: string, config: any) => {
      if (url === '/milk-taken-out') {
        const p = config?.params ?? {}
        return Promise.resolve({
          data: [
            {
              id: 't1',
              recording_date: p.date,
              session: p.session,
              litres: '8.50',
              reason: 'calves',
              recorded_by: 'u2',
              created_at: '2026-12-23T05:00:00Z',
              updated_at: '2026-12-23T05:00:00Z',
            },
          ],
        })
      }
      if (url === '/milk-records/withdrawals') return Promise.resolve({ data: [] })
      if (url === '/animals') return Promise.resolve({ data: herd, headers: {} })
      if (url === '/milk-records') return Promise.resolve({ data: session })
      return Promise.resolve({ data: [] })
    })
    await mountView()
    await vi.waitFor(() => expect(wrapper.vm.summary.takenOut).toBe(8.5))
    expect(wrapper.vm.summary).toMatchObject({ given: 6, usableBeforeTakenOut: 6, usable: -2.5 })
    expect(wrapper.find('[data-summary-litres]').text()).toBe(
      'milkRecording.summaryGiven • milkRecording.summaryTakenOut • milkRecording.summaryUsable'
    )
  })
})
