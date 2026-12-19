// Treatments are read phone-first: per cow, one detail, and the withdrawal list.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useTreatmentsStore } from '../stores/treatments'
import { useAuthStore } from '../stores/auth'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db from '../db/indexedDB'
import { connection, destroyListeners } from '../services/syncManager'
import { NotOnPhoneError } from '../utils/phoneRead'

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))
const api = _api as unknown as MockedApi

const noAnswer = () => Object.assign(new Error('timeout'), { code: 'ECONNABORTED' })
const later = (hours: number) => new Date(Date.now() + hours * 3600_000).toISOString()
const earlier = (hours: number) => later(-hours)

/** An unsent change, put in the queue directly (enqueue would also start a background sync). */
const queueUnsent = (entityType: string, action: string, id: string, data: Record<string, any>) =>
  db.syncQueue.add({
    id,
    entityType,
    action,
    data,
    createdAt: new Date().toISOString(),
    attempts: 0,
  })

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

const treatment = (id: string, extra: Record<string, any> = {}) => ({
  id,
  animal_id: 'cow-1',
  medication_id: 'med-1',
  treatment_date: earlier(10),
  withdrawal_end_milk: null,
  withdrawal_end_meat: null,
  administered_by: 'u1',
  updated_at: earlier(10),
  ...extra,
})

beforeEach(async () => {
  vi.clearAllMocks()
  api.get.mockReset()
  connection.value = 'online'
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
  await db.syncMeta.put({ key: 'lastPullTimestamp', value: earlier(5) })
  await db.animals.bulkPut([
    {
      id: 'cow-1',
      tag_number: 'T-001',
      name: 'Bessie',
      sex: 'female',
      status: 'active',
      life_phase_override: 'cow',
      updated_at: 'x',
    },
    { id: 'bull', tag_number: 'B-1', sex: 'male', status: 'active', updated_at: 'x' },
    {
      id: 'sold-cow',
      tag_number: 'S-1',
      sex: 'female',
      status: 'sold',
      life_phase_override: 'cow',
      updated_at: 'x',
    },
  ])
  await db.medications.bulkPut([
    { id: 'med-1', name: 'Penicillin', updated_at: 'x' },
    { id: 'med-2', name: 'Ivermectin', updated_at: 'x' },
  ])
  useAuthStore().user = { id: 'u1', full_name: 'Sipho', role: 'admin', permissions: [] } as any
})

afterEach(() => destroyListeners())

describe('treatments of one cow (fetchByCow)', () => {
  it('shows the phone first with names a pull does not carry, then the server answer', async () => {
    await db.treatments.put(
      treatment('t1', { medications: [{ medication_id: 'med-2', dosage: '5ml' }] })
    )
    const request = deferred<any>()
    api.get.mockReturnValue(request.promise)

    const store = useTreatmentsStore()
    const rows = await store.fetchByCow('cow-1')

    expect(rows[0]).toMatchObject({
      tag_number: 'T-001',
      animal_name: 'Bessie',
      administered_by_name: 'Sipho',
      medication_name: 'Ivermectin',
    })
    expect(rows[0].medications[0]).toMatchObject({ medication_name: 'Ivermectin', dosage: '5ml' })
    // display only: the stored row has no filled names
    expect(await db.treatments.get('t1')).not.toHaveProperty('tag_number')

    request.resolve({ data: [treatment('t1'), treatment('t2')] })
    await vi.waitFor(() => expect(store.getCowTreatments('cow-1')).toHaveLength(2))
  })

  it('a single medicine row shows its medicine from the phone', async () => {
    connection.value = 'offline'
    await db.treatments.put(treatment('t1'))
    const store = useTreatmentsStore()
    const [row] = await store.fetchByCow('cow-1')
    expect(row.medication_name).toBe('Penicillin')
    expect(api.get).not.toHaveBeenCalled()
  })

  it('without the permission: nothing asked, none of the phone rows, no error', async () => {
    useAuthStore().user = { id: 'u2', role: 'worker', permissions: ['can_record_milk'] } as any
    await db.treatments.put(treatment('t1'))
    const store = useTreatmentsStore()
    await store.fetchByCow('cow-1')
    await expect(store.fetchOne('t1')).rejects.toBeTruthy()
    await store.fetchWithdrawal()
    expect(api.get).not.toHaveBeenCalled()
    expect(store.treatments).toEqual([])
    expect(store.withdrawalCows).toEqual([])
    expect(store.error).toBeNull()
  })

  it('removes rows deleted elsewhere after the complete answer, keeps unsent ones', async () => {
    await db.treatments.bulkPut([treatment('keep'), treatment('gone'), treatment('unsent')])
    await queueUnsent('treatments', 'create', 'unsent', { id: 'unsent' })
    api.get.mockResolvedValue({ data: [treatment('keep')] })

    const store = useTreatmentsStore()
    await store.fetchByCow('cow-1')
    await vi.waitFor(async () => expect(await db.treatments.get('gone')).toBeUndefined())
    expect(await db.treatments.get('unsent')).toBeTruthy()
    expect(
      store
        .getCowTreatments('cow-1')
        .map((t) => t.id)
        .sort()
    ).toEqual(['keep', 'unsent'])
  })

  it('a treatment deleted here while the request was out stays gone', async () => {
    await db.treatments.bulkPut([treatment('t1'), treatment('t2')])
    const request = deferred<any>()
    api.get.mockReturnValue(request.promise)
    api.delete.mockResolvedValue({})

    const store = useTreatmentsStore()
    await store.fetchByCow('cow-1')
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled())
    await store.remove('t1')
    request.resolve({ data: [treatment('t1'), treatment('t2')] })
    await new Promise((r) => setTimeout(r, 30))

    expect(store.getCowTreatments('cow-1').map((t) => t.id)).toEqual(['t2'])
    expect(await db.treatments.get('t1')).toBeUndefined()
  })

  it('an unfinished download with no answer says "not on this phone yet", not "no treatments"', async () => {
    await db.syncMeta.clear()
    api.get.mockRejectedValue(noAnswer())
    const store = useTreatmentsStore()
    await store.fetchByCow('cow-1')
    expect(store.cowNotOnPhone).toBe(true)
    expect(store.error).toBeNull()
  })
})

describe('one treatment (fetchOne)', () => {
  it('opens from the phone after a reload without signal, with the batch counted locally', async () => {
    connection.value = 'offline'
    await db.treatments.bulkPut([
      treatment('t1', { batch_id: 'b1' }),
      treatment('t2', { batch_id: 'b1' }),
      treatment('t3', { batch_id: 'b1' }),
    ])
    const store = useTreatmentsStore()
    const row = await store.fetchOne('t1')
    expect(row).toMatchObject({ id: 't1', batch_size: 3, tag_number: 'T-001' })
    expect(api.get).not.toHaveBeenCalled()
  })

  it('the server answer follows, and a batch row still unsent here counts too', async () => {
    await db.treatments.bulkPut([
      treatment('t1', { batch_id: 'b1' }),
      treatment('t2', { batch_id: 'b1' }),
    ])
    api.get.mockResolvedValue({
      data: { ...treatment('t1', { batch_id: 'b1', cost: 9 }), batch_size: 1 },
    })
    const store = useTreatmentsStore()
    expect((await store.fetchOne('t1')).batch_size).toBe(2)
    await vi.waitFor(() => expect(store.getById('t1').cost).toBe(9))
    expect(store.getById('t1').batch_size).toBe(2)
  })

  it('a treatment of a deleted animal is not shown from the phone, as the server leaves it out', async () => {
    connection.value = 'offline'
    await db.animals.put({
      id: 'cow-1',
      tag_number: 'T-001',
      deleted_at: '2026-01-01',
      updated_at: 'x',
    })
    await db.treatments.put(treatment('t1'))
    const store = useTreatmentsStore()
    await expect(store.fetchOne('t1')).rejects.toBeInstanceOf(NotOnPhoneError)
  })

  it('not on the phone and no answer: NotOnPhoneError; refusal 404: the server error', async () => {
    api.get.mockRejectedValue(noAnswer())
    const store = useTreatmentsStore()
    await expect(store.fetchOne('nope')).rejects.toBeInstanceOf(NotOnPhoneError)

    api.get.mockRejectedValue(
      Object.assign(new Error('x'), {
        response: { status: 404, data: { error: 'Treatment not found' } },
      })
    )
    await expect(store.fetchOne('nope')).rejects.not.toBeInstanceOf(NotOnPhoneError)
    expect(store.error).toBe('Treatment not found')
  })
})

describe('withdrawal list (fetchWithdrawal)', () => {
  const onWithdrawal = (id: string, animal: string, extra: Record<string, any> = {}) =>
    treatment(id, { animal_id: animal, withdrawal_end_meat: later(100), ...extra })

  it('works the list out from the phone at once, with the server rules', async () => {
    await db.treatments.bulkPut([
      onWithdrawal('t1', 'cow-1', { withdrawal_end_milk: later(24) }),
      onWithdrawal('t2', 'sold-cow'),
      onWithdrawal('t3', 'bull'),
      onWithdrawal('t4', 'ghost'),
      treatment('t5', { withdrawal_end_milk: earlier(1) }),
    ])
    const request = deferred<any>()
    api.get.mockReturnValue(request.promise)

    const store = useTreatmentsStore()
    await store.fetchWithdrawal()

    // sold, deleted/unknown and ended withdrawals are left out
    expect(store.withdrawalCows.map((c) => c.animal_id).sort()).toEqual(['bull', 'cow-1'])
    expect(store.withdrawalCows.find((c) => c.animal_id === 'cow-1')).toMatchObject({
      tag_number: 'T-001',
      medication_name: 'Penicillin',
      sex: 'female',
    })
    // only the phone has answered: no warning may be lifted on this list
    expect(store.withdrawalSource).toBe('phone')
    expect(store.loadingWithdrawal).toBe(false)

    // let the request end inside this test (a late call would meet the next test's mocks)
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled())
    request.resolve({ data: [] })
    await vi.waitFor(() => expect(store.withdrawalSource).toBe('server'))
  })

  it('the server list replaces it, and a treatment still unsent here is added', async () => {
    await db.treatments.bulkPut([
      onWithdrawal('t1', 'cow-1'),
      onWithdrawal('unsent', 'bull', { withdrawal_end_meat: later(300) }),
    ])
    await queueUnsent('treatments', 'create', 'unsent', { id: 'unsent' })
    api.get.mockResolvedValue({
      data: [{ animal_id: 'cow-1', withdrawal_end_meat: later(100), withdrawal_end_milk: null }],
    })

    const store = useTreatmentsStore()
    await store.fetchWithdrawal()
    await vi.waitFor(() => expect(store.withdrawalSource).toBe('server'))
    expect(store.withdrawalCows.map((c) => c.animal_id).sort()).toEqual(['bull', 'cow-1'])
    expect(api.get).toHaveBeenCalledWith(
      '/treatments/withdrawal',
      expect.objectContaining({ timeout: 8000 })
    )
  })

  it('the server is the truth: a phone entry the server does not list goes away', async () => {
    await db.treatments.put(onWithdrawal('t1', 'cow-1'))
    api.get.mockResolvedValue({ data: [] })
    const store = useTreatmentsStore()
    await store.fetchWithdrawal()
    await vi.waitFor(() => expect(store.withdrawalSource).toBe('server'))
    expect(store.withdrawalCows).toEqual([])
  })

  it('a treatment deleted here while the request was out stays out of the list', async () => {
    await db.treatments.put(onWithdrawal('t1', 'cow-1'))
    const request = deferred<any>()
    api.get.mockReturnValue(request.promise)
    api.delete.mockResolvedValue({})

    const store = useTreatmentsStore()
    await store.fetchWithdrawal()
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled())
    await store.remove('t1')
    request.resolve({
      data: [{ animal_id: 'cow-1', withdrawal_end_meat: later(100), withdrawal_end_milk: null }],
    })
    await vi.waitFor(() => expect(store.withdrawalSource).toBe('server'))
    expect(store.withdrawalCows).toEqual([])
  })

  it('an unfinished download is not "all clear": nothing, flagged, after a failed request', async () => {
    await db.syncMeta.clear()
    api.get.mockRejectedValue(noAnswer())
    const store = useTreatmentsStore()
    await store.fetchWithdrawal()
    expect(store.withdrawalCows).toEqual([])
    expect(store.withdrawalNotOnPhone).toBe(true)
    expect(store.withdrawalSource).toBe('none')
    expect(store.error).toBeNull()
  })

  it('a phone that finished downloading and has none says all clear without a request when not online', async () => {
    connection.value = 'weak'
    const store = useTreatmentsStore()
    await store.fetchWithdrawal()
    expect(store.withdrawalNotOnPhone).toBe(false)
    expect(store.withdrawalCows).toEqual([])
    expect(api.get).not.toHaveBeenCalled()
  })

  it('a refusal (4xx) shows as the store error', async () => {
    api.get.mockRejectedValue(
      Object.assign(new Error('no'), {
        response: { status: 403, data: { error: 'No permission' } },
      })
    )
    const store = useTreatmentsStore()
    await store.fetchWithdrawal()
    await vi.waitFor(() => expect(store.error).toBe('No permission'))
  })
})
