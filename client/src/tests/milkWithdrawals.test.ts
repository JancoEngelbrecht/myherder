// The kept list of milk withdrawals: from a sync pull or its own request, the newest wins.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('../services/api', () => ({ default: { get: vi.fn(), post: vi.fn() } }))

import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db from '../db/indexedDB'
import {
  connection,
  destroyListeners,
  init,
  pullChanges,
  milkVersion,
} from '../services/syncManager'
import {
  fetchMilkWithdrawals,
  readMilkWithdrawals,
  saveMilkWithdrawals,
} from '../services/milkWithdrawals'

const api = _api as unknown as MockedApi
const cow = (id: string) => ({ animal_id: id, withdrawal_end_milk: '2030-01-01T00:00:00.000Z' })
const pullAnswer = (extra = {}) => ({
  data: { deleted: [], syncedAt: new Date().toISOString(), fullPull: false, ...extra },
})

beforeEach(async () => {
  api.get.mockReset()
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
})

describe('kept milk withdrawals', () => {
  it('keeps only the cow and the date', async () => {
    api.get.mockResolvedValue({ data: [{ ...cow('a'), notes: 'x', medication_name: 'y' }] })
    await fetchMilkWithdrawals()
    expect(await readMilkWithdrawals()).toEqual([cow('a')])
  })

  it('an answer asked for earlier does not replace a newer list', async () => {
    const now = Date.now()
    await saveMilkWithdrawals([cow('a')], now)
    expect(await saveMilkWithdrawals([], now - 5000)).toBe(false)
    expect(await readMilkWithdrawals()).toEqual([cow('a')])
  })

  it('an answer asked for earlier still adds a cow: it may have been worked out later', async () => {
    const now = Date.now()
    await saveMilkWithdrawals([cow('a')], now)
    expect(await saveMilkWithdrawals([cow('b')], now - 5000)).toBe(true)
    expect(await readMilkWithdrawals()).toEqual([cow('a'), cow('b')])
    await saveMilkWithdrawals([cow('b')], now)
    expect(await readMilkWithdrawals()).toEqual([cow('b')])
  })

  it('a phone clock that was set back does not freeze the list', async () => {
    await saveMilkWithdrawals([cow('a')], Date.now() + 86400000)
    await saveMilkWithdrawals([cow('b')], Date.now())
    expect(await readMilkWithdrawals()).toEqual([cow('b')])
  })

  it('a failed request keeps the list and rejects', async () => {
    await saveMilkWithdrawals([cow('a')], 1)
    api.get.mockRejectedValue(new Error('timeout'))
    await expect(fetchMilkWithdrawals()).rejects.toThrow()
    expect(await readMilkWithdrawals()).toEqual([cow('a')])
  })
})

describe('opening the app', () => {
  afterEach(() => {
    destroyListeners()
    vi.useRealTimers()
  })
  const pulls = () => api.get.mock.calls.filter(([url]: [string]) => url === '/sync/pull').length
  const open = async (meta: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(meta)) await db.syncMeta.put({ key, value })
    api.get.mockResolvedValue(pullAnswer({ milkWithdrawals: [cow('a')] }))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    await init()
    await vi.advanceTimersByTimeAsync(2500)
    vi.useRealTimers()
    await new Promise((r) => setTimeout(r, 100))
  }
  const justNow = () => new Date().toISOString()

  it('pulls at once when an older build did the last pull, without a full download', async () => {
    await open({ lastPullTimestamp: justNow() })
    expect(pulls()).toBe(1)
    const pull = api.get.mock.calls.find(([url]: [string]) => url === '/sync/pull')
    expect(pull[1].params.full).toBeUndefined()
    expect(await readMilkWithdrawals()).toEqual([cow('a')])
  })

  it('pulls when the last one is more than 5 minutes ago, not when it is recent', async () => {
    await open({ lastPullTimestamp: justNow(), pullFormat: 2 })
    expect(pulls()).toBe(0)
    destroyListeners()
    await open({ lastPullTimestamp: new Date(Date.now() - 6 * 60_000).toISOString() })
    expect(pulls()).toBe(1)
  })

  it('a phone that never pulled is left to the login; without signal nothing is asked', async () => {
    await open({})
    expect(pulls()).toBe(0)
    destroyListeners()
    connection.value = 'offline'
    await open({ lastPullTimestamp: justNow() })
    expect(pulls()).toBe(0)
    connection.value = 'online'
  })
})

describe('sync pull', () => {
  it('keeps the list and refreshes the milk screen only when it changed', async () => {
    const before = milkVersion.value
    api.get.mockResolvedValue(pullAnswer({ milkWithdrawals: [cow('a'), cow('b')] }))
    await pullChanges()
    expect(await readMilkWithdrawals()).toEqual([cow('a'), cow('b')])
    expect(milkVersion.value).toBe(before + 1)

    api.get.mockResolvedValue(pullAnswer({ milkWithdrawals: [cow('b'), cow('a')] }))
    await pullChanges()
    expect(milkVersion.value).toBe(before + 1)

    api.get.mockResolvedValue(pullAnswer({ milkWithdrawals: [] }))
    await pullChanges()
    expect(await readMilkWithdrawals()).toEqual([])
    expect(milkVersion.value).toBe(before + 2)
  })

  it('a pull without the list (no milk permission, or an older server) leaves it alone', async () => {
    await saveMilkWithdrawals([cow('a')], 1)
    api.get.mockResolvedValue(pullAnswer())
    await pullChanges()
    expect(await readMilkWithdrawals()).toEqual([cow('a')])
  })
})
