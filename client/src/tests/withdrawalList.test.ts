// The phone's withdrawal list must follow activeWithdrawals (server/services/treatmentReads.ts).
import { describe, it, expect } from 'vitest'
import { computeWithdrawals, mergeWithdrawals } from '../utils/withdrawalList'

const NOW = Date.parse('2026-06-01T12:00:00.000Z')
const future = (hours: number) => new Date(NOW + hours * 3600_000).toISOString()
const past = (hours: number) => new Date(NOW - hours * 3600_000).toISOString()

const animals = new Map<string, any>([
  ['cow', { id: 'cow', tag_number: 'C1', name: 'Bessie', sex: 'female', status: 'active' }],
  ['calf', { id: 'calf', tag_number: 'C2', sex: 'female', status: 'active' }],
  ['sold', { id: 'sold', tag_number: 'C3', sex: 'female', status: 'sold' }],
  ['dead', { id: 'dead', tag_number: 'C4', sex: 'female', status: 'dead' }],
  [
    'del',
    { id: 'del', tag_number: 'C5', sex: 'female', status: 'active', deleted_at: '2026-01-01' },
  ],
])

const ctx = {
  animals,
  lifePhaseOf: (a: any) => (a.id === 'calf' ? 'calf' : 'cow'),
  medicationNames: new Map([['m1', 'Penicillin']]),
  now: NOW,
}

const t = (id: string, animal_id: string, extra: Record<string, any> = {}) => ({
  id,
  animal_id,
  medication_id: 'm1',
  treatment_date: past(10),
  withdrawal_end_milk: future(24),
  withdrawal_end_meat: null,
  ...extra,
})

describe('computeWithdrawals', () => {
  it('lists animals with a running withdrawal, with tag, name and medicine filled in', () => {
    const [row] = computeWithdrawals([t('t1', 'cow')], ctx)
    expect(row).toMatchObject({
      animal_id: 'cow',
      tag_number: 'C1',
      animal_name: 'Bessie',
      medication_name: 'Penicillin',
      sex: 'female',
      life_phase: 'cow',
    })
  })

  it('leaves out sold, dead and deleted animals and ended withdrawals', () => {
    const rows = computeWithdrawals(
      [
        t('t1', 'sold'),
        t('t2', 'dead'),
        t('t3', 'del'),
        t('t4', 'cow', { withdrawal_end_milk: past(1) }),
        t('t5', 'unknown'),
      ],
      ctx
    )
    expect(rows).toEqual([])
  })

  it('never keeps milk withdrawal for a calf, but keeps its meat withdrawal', () => {
    const rows = computeWithdrawals(
      [t('t1', 'calf', { withdrawal_end_meat: future(100) }), t('t2', 'calf')],
      ctx
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].withdrawal_end_milk).toBeNull()
    expect(rows[0].withdrawal_end_meat).toBe(future(100))
    // a calf with only milk withdrawal has nothing left to list
    expect(computeWithdrawals([t('t2', 'calf')], ctx)).toEqual([])
  })

  it('one entry per animal with the latest milk and meat end dates, soonest end first', () => {
    const rows = computeWithdrawals(
      [
        t('t1', 'cow', { withdrawal_end_milk: future(24), treatment_date: past(20) }),
        t('t2', 'cow', {
          withdrawal_end_milk: future(48),
          withdrawal_end_meat: future(500),
          treatment_date: past(5),
        }),
        t('t3', 'calf', { withdrawal_end_milk: null, withdrawal_end_meat: future(10) }),
      ],
      ctx
    )
    expect(rows.map((r) => r.animal_id)).toEqual(['calf', 'cow'])
    const cow = rows[1]
    expect(cow.withdrawal_end_milk).toBe(future(48))
    expect(cow.withdrawal_end_meat).toBe(future(500))
    expect(cow.treatment_date).toBe(past(5))
  })
})

describe('mergeWithdrawals', () => {
  const server = [
    { animal_id: 'cow', withdrawal_end_milk: future(24), withdrawal_end_meat: null },
    { animal_id: 'calf', withdrawal_end_milk: null, withdrawal_end_meat: future(30) },
  ]

  it('keeps the server list and adds a treatment still unsent here', () => {
    const phone = [
      { animal_id: 'cow', withdrawal_end_milk: future(72), withdrawal_end_meat: future(200) },
      { animal_id: 'other', withdrawal_end_milk: future(5), withdrawal_end_meat: null },
    ]
    const merged = mergeWithdrawals(server, phone, {
      animalIds: new Set(['cow']),
      phoneOnly: false,
    })
    expect(merged.map((r) => r.animal_id)).toEqual(['calf', 'cow'])
    // the unsent treatment's later dates win; the animal the phone did not change is not added
    expect(merged.find((r) => r.animal_id === 'cow')).toMatchObject({
      withdrawal_end_milk: future(72),
      withdrawal_end_meat: future(200),
    })
  })

  it('a treatment deleted here: the phone list stands alone', () => {
    const phone = [
      { animal_id: 'calf', withdrawal_end_milk: null, withdrawal_end_meat: future(30) },
    ]
    expect(mergeWithdrawals(server, phone, { animalIds: new Set(), phoneOnly: true })).toEqual(
      phone
    )
  })
})
