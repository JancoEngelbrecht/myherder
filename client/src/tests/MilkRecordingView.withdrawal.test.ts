// A cow on withdrawal never looks clean (tank safety), also when the server's list is
// older than the phone, fails, or answers out of order. Real IndexedDB, sync queue and
// stores; only the API is mocked (reviewer round 1, C1).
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
import { useMilkRecordsStore } from '../stores/milkRecords'
import { readMilkWithdrawals, saveMilkWithdrawals } from '../services/milkWithdrawals'
import { connection, enqueue, milkVersion, destroyListeners } from '../services/syncManager'

const api = _api as unknown as MockedApi

const stubs = {
  AppHeader: { template: '<div class="app-header"><slot /></div>' },
  SearchInput: { template: '<input class="search-input" />' },
  MilkEntryCard: {
    template: '<div class="milk-entry-card" />',
    props: ['cow', 'record', 'syncStatus', 'onWithdrawal', 'withdrawalUntil', 'duplicateSample'],
  },
}

const cow = {
  id: 'cow-2',
  tag_number: '002',
  sex: 'female',
  status: 'active',
  life_phase_override: 'cow',
}
const future = new Date(Date.now() + 86400000 * 5).toISOString()
const treatment = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  animal_id: 'cow-2',
  withdrawal_end_milk: future,
  ...extra,
})

function defer<T = any>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Each GET of the withdrawal list takes the next entry; the rest of the API answers empty. */
function serverAnswers(list: Array<ReturnType<typeof defer>>) {
  let n = 0
  api.get.mockImplementation((url: string) => {
    if (url === '/milk-records/withdrawals') return (list[n++] ?? defer()).promise
    if (url === '/animals') return Promise.resolve({ data: [cow], headers: {} })
    return Promise.resolve({ data: [] })
  })
  return () => n
}
const answerWith = (rows: unknown[]) => {
  const d = defer()
  d.resolve({ data: rows })
  return d
}

const card = (wrapper: any) => wrapper.findComponent(stubs.MilkEntryCard)
const flushed = async () => {
  // The card comes from IndexedDB: on a busy machine that takes longer than the 30 ms below
  await vi.waitFor(() => expect(card(wrapper).exists()).toBe(true), { timeout: 5000 })
  await new Promise((r) => setTimeout(r, 30))
  await flushPromises()
}

let wrapper: any

beforeEach(async () => {
  vi.clearAllMocks()
  api.get.mockReset()
  setActivePinia(createPinia())
  connection.value = 'online'
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
  await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-12-17T10:00:00Z' })
  await db.animals.put(cow)
})

afterEach(() => {
  wrapper?.unmount()
  destroyListeners()
})

describe('MilkRecordingView withdrawal, real phone data', () => {
  it('a treatment still queued on this phone stays flagged when the server list lacks it', async () => {
    await db.treatments.put(treatment('t1'))
    await enqueue('treatments', 'create', 't1', { id: 't1', animal_id: 'cow-2' })
    serverAnswers([answerWith([])])

    wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushed()

    expect(card(wrapper).props('onWithdrawal')).toBe(true)
  })

  it('a treatment deleted on the server and not queued clears after a good answer', async () => {
    await db.treatments.put(treatment('t1'))
    serverAnswers([answerWith([])])

    wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushed()

    expect(card(wrapper).props('onWithdrawal')).toBe(false)
  })

  it('a treatment pushed while the request was out stays flagged until the list is read again', async () => {
    await db.treatments.put(treatment('t1'))
    await enqueue('treatments', 'create', 't1', { id: 't1', animal_id: 'cow-2' })
    const first = defer()
    const second = defer()
    const asked = serverAnswers([first, second])
    wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushed()

    await db.syncQueue.clear() // the push landed meanwhile
    first.resolve({ data: [] }) // read before it
    await flushed()
    expect(card(wrapper).props('onWithdrawal')).toBe(true)

    milkVersion.value++ // the sync ended: the list is read again
    await flushed()
    expect(asked()).toBe(2)
    second.resolve({ data: [{ animal_id: 'cow-2', withdrawal_end_milk: future }] })
    await flushed()
    expect(card(wrapper).props('onWithdrawal')).toBe(true)
  })

  it('a failed request keeps the last good list', async () => {
    const second = defer()
    serverAnswers([answerWith([{ animal_id: 'cow-2', withdrawal_end_milk: future }]), second])
    wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushed()
    expect(card(wrapper).props('onWithdrawal')).toBe(true)

    milkVersion.value++
    await flushed()
    second.reject(Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' }))
    await flushed()

    expect(card(wrapper).props('onWithdrawal')).toBe(true)
  })

  it('an older load that answers last does not overwrite the newest list', async () => {
    const older = defer()
    const newest = defer()
    serverAnswers([older, newest])
    wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushed()

    milkVersion.value++ // a second load starts while the first still waits
    await flushed()
    newest.resolve({ data: [{ animal_id: 'cow-2', withdrawal_end_milk: future }] })
    await flushed()
    expect(card(wrapper).props('onWithdrawal')).toBe(true)

    older.resolve({ data: [] })
    await flushed()
    expect(card(wrapper).props('onWithdrawal')).toBe(true)
  })

  it('C1a: reopening the screen with no answer keeps the list it last got', async () => {
    serverAnswers([answerWith([{ animal_id: 'cow-2', withdrawal_end_milk: future }])])
    wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushed()
    expect(card(wrapper).props('onWithdrawal')).toBe(true)
    wrapper.unmount()

    const failing = defer()
    serverAnswers([failing])
    wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushed()
    failing.reject(Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' }))
    await flushed()

    expect(card(wrapper).props('onWithdrawal')).toBe(true)
  })

  it('C1b: a good newest answer is kept although an older load failed meanwhile', async () => {
    const first = defer()
    const second = defer()
    serverAnswers([first, second])
    wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushed()
    milkVersion.value++
    await flushed()

    first.reject(Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }))
    await flushed()
    second.resolve({ data: [{ animal_id: 'cow-2', withdrawal_end_milk: future }] })
    await flushed()

    expect(card(wrapper).props('onWithdrawal')).toBe(true)
  })

  it('a newest load that fails after an older one succeeded keeps the flag', async () => {
    const first = defer()
    const second = defer()
    serverAnswers([first, second])
    wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushed()
    milkVersion.value++
    await flushed()

    first.resolve({ data: [{ animal_id: 'cow-2', withdrawal_end_milk: future }] })
    await flushed()
    second.reject(Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' }))
    await flushed()

    expect(card(wrapper).props('onWithdrawal')).toBe(true)
  })

  it('a sync that touched milk records or treatments re-reads the session from the phone once', async () => {
    serverAnswers([answerWith([]), answerWith([])])
    wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushed()
    const refresh = vi.spyOn(useMilkRecordsStore(), 'refreshFromPhone')

    milkVersion.value++
    await flushed()

    expect(refresh).toHaveBeenCalledTimes(1)
  })

  describe('a milker without the treatment permission (the phone holds no treatments)', () => {
    const list = [{ animal_id: 'cow-2', withdrawal_end_milk: future }]

    for (const state of ['weak', 'offline'] as const) {
      it(`${state}: the list kept from the last sync flags her, and nothing is asked`, async () => {
        await saveMilkWithdrawals(list, Date.now())
        connection.value = state
        const asked = serverAnswers([])
        wrapper = mount(MilkRecordingView, { global: { stubs } })
        await flushed()

        expect(asked()).toBe(0)
        expect(card(wrapper).props('onWithdrawal')).toBe(true)
        expect(card(wrapper).props('withdrawalUntil')).toBe(future)
      })
    }

    it('a hanging or refused request never lifts the kept warning, a good answer does', async () => {
      await saveMilkWithdrawals(list, Date.now())
      const refused = defer()
      serverAnswers([refused, answerWith([])])
      wrapper = mount(MilkRecordingView, { global: { stubs } })
      await flushed()
      expect(card(wrapper).props('onWithdrawal')).toBe(true) // still out

      refused.reject({ response: { status: 404 } }) // e.g. a server that is being updated
      await flushed()
      expect(card(wrapper).props('onWithdrawal')).toBe(true)

      milkVersion.value++
      await flushed()
      expect(card(wrapper).props('onWithdrawal')).toBe(false)
      expect(await readMilkWithdrawals()).toEqual([])
    })

    it('an answer that is not a list lifts nothing', async () => {
      await saveMilkWithdrawals(list, Date.now())
      const odd = defer()
      serverAnswers([odd])
      wrapper = mount(MilkRecordingView, { global: { stubs } })
      await flushed()
      odd.resolve({ data: '<html>proxy page</html>' })
      await flushed()
      expect(card(wrapper).props('onWithdrawal')).toBe(true)
    })

    it('an expired entry of the kept list does not flag her', async () => {
      await saveMilkWithdrawals(
        [{ animal_id: 'cow-2', withdrawal_end_milk: new Date(Date.now() - 1000).toISOString() }],
        Date.now()
      )
      connection.value = 'offline'
      serverAnswers([])
      wrapper = mount(MilkRecordingView, { global: { stubs } })
      await flushed()
      expect(card(wrapper).props('onWithdrawal')).toBe(false)
    })

    it('never asks for the treatment list, which the server would refuse', async () => {
      serverAnswers([answerWith([])])
      wrapper = mount(MilkRecordingView, { global: { stubs } })
      await flushed()
      expect(api.get.mock.calls.map(([url]: [string]) => url)).not.toContain(
        '/treatments/withdrawal'
      )
    })
  })

  it('N6: the withdrawals are asked again when the signal returns after only that request failed', async () => {
    const failing = defer()
    const asked = serverAnswers([failing, answerWith([])])
    wrapper = mount(MilkRecordingView, { global: { stubs } })
    await flushed()
    failing.reject(Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' }))
    await flushed()
    expect(asked()).toBe(1)

    connection.value = 'weak'
    await flushed()
    connection.value = 'online'
    await flushed()

    expect(asked()).toBe(2)
  })
})
