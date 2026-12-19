// The kept list of milk withdrawals: from a sync pull or its own request, the newest wins.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../services/api', () => ({ default: { get: vi.fn(), post: vi.fn() } }))

import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db from '../db/indexedDB'
import { pullChanges, milkVersion } from '../services/syncManager'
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
