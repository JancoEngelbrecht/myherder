import { describe, it, expect } from 'vitest'
import { mergeHerd, planSessionMerge } from '../utils/localFirstMerge'

const rec = (cow: string, extra: Record<string, unknown> = {}) => ({
  id: `r-${cow}`,
  animal_id: cow,
  litres: 10,
  ...extra,
})
const never = () => false

describe('planSessionMerge', () => {
  it('takes the server row for an unprotected cow, adds one the phone lacks', () => {
    const plan = planSessionMerge({
      shown: { c1: rec('c1', { litres: 9 }) },
      server: [rec('c1'), rec('c2')],
      isProtected: never,
      isDraft: never,
    })
    expect(plan.take.map((r) => r.animal_id)).toEqual(['c1', 'c2'])
    expect(plan.remove).toEqual([])
  })

  it("keeps the phone's version of a protected cow, and checks both record ids", () => {
    const seen: string[][] = []
    const plan = planSessionMerge({
      shown: { c1: rec('c1', { id: 'mine' }) },
      server: [rec('c1')],
      isProtected: (_cow, ids) => {
        seen.push(ids)
        return true
      },
      isDraft: never,
    })
    expect(plan.take).toEqual([])
    expect(seen[0]).toEqual(['r-c1', 'mine'])
  })

  it('removes a shown row the server no longer has, unless protected', () => {
    const plan = planSessionMerge({
      shown: { c1: rec('c1'), c2: rec('c2') },
      server: [],
      isProtected: (cow) => cow === 'c1',
      isDraft: never,
    })
    expect(plan.remove).toEqual(['c2'])
  })

  it('a Calf/Use choice without litres is a draft too, attached with its choice', () => {
    const draft = { id: 'draft', animal_id: 'c1', milk_use: 'used' }
    const plan = planSessionMerge({
      shown: { c1: draft },
      server: [rec('c1')],
      isProtected: () => true,
      isDraft: (cow) => cow === 'c1',
    })
    expect(plan.attach).toEqual([{ animalId: 'c1', row: rec('c1'), sample: null, use: 'used' }])
  })

  it('a draft (sample only) is attached to the server record, never removed', () => {
    const draft = { id: 'draft', animal_id: 'c1', sample_number: 'AB1' }
    const attach = planSessionMerge({
      shown: { c1: draft },
      server: [rec('c1')],
      isProtected: () => true,
      isDraft: (cow) => cow === 'c1',
    })
    expect(attach.attach).toEqual([{ animalId: 'c1', row: rec('c1'), sample: 'AB1', use: null }])
    expect(attach.take).toEqual([])

    const kept = planSessionMerge({
      shown: { c1: draft },
      server: [],
      isProtected: never,
      isDraft: (cow) => cow === 'c1',
    })
    expect(kept.remove).toEqual([])
  })
})

describe('mergeHerd', () => {
  const a = (id: string, name = id) => ({ id, name })

  it("keeps the phone's version of a protected animal, takes the server's for the rest", () => {
    const { rows } = mergeHerd({
      server: [a('1', 'server'), a('2', 'server')],
      current: [a('1', 'phone'), a('2', 'phone')],
      protectedIds: new Set(['1']),
      removedIds: new Set(),
    })
    expect(rows).toEqual([a('1', 'phone'), a('2', 'server')])
  })

  it('a removed animal stays gone; an animal made here is returned as phoneOnly', () => {
    const { rows, phoneOnly } = mergeHerd({
      server: [a('1'), a('gone')],
      current: [a('1'), a('new')],
      protectedIds: new Set(['new']),
      removedIds: new Set(['gone']),
    })
    expect(rows).toEqual([a('1')])
    expect(phoneOnly).toEqual([a('new')])
  })

  it('an unprotected animal the server lacks is dropped (deleted elsewhere)', () => {
    const { rows, phoneOnly } = mergeHerd({
      server: [a('1')],
      current: [a('1'), a('old')],
      protectedIds: new Set(),
      removedIds: new Set(),
    })
    expect(rows).toEqual([a('1')])
    expect(phoneOnly).toEqual([])
  })
})
