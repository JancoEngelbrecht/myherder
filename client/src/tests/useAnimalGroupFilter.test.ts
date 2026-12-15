import { describe, it, expect } from 'vitest'
import {
  chipCounts,
  classifyAnimals,
  groupIds,
  inGroup,
  phaseChipCodes,
  phaseFor,
  reconcileManual,
  resolveSelection,
} from '../composables/useAnimalGroupFilter'

const monthsAgo = (m: number) =>
  new Date(Date.now() - m * 30.44 * 86400e3).toISOString().slice(0, 10)

const CATTLE_PHASES = {
  female: [
    { code: 'calf', maxMonths: 6 },
    { code: 'heifer', minMonths: 6 },
    { code: 'cow', minMonths: 15 },
  ],
  male: [
    { code: 'calf', maxMonths: 6 },
    { code: 'young_bull', minMonths: 6 },
    { code: 'bull', minMonths: 15 },
  ],
}
const SHEEP_PHASES = {
  female: [
    { code: 'lamb', maxMonths: 6 },
    { code: 'ewe', minMonths: 6 },
  ],
  male: [
    { code: 'lamb', maxMonths: 6 },
    { code: 'ram', minMonths: 6 },
  ],
}

const a = (id: string, o: Record<string, unknown>) => ({
  id,
  tag_number: id,
  status: 'active',
  sex: 'female',
  ...o,
})

const cattle = [
  a('calf', { dob: monthsAgo(3) }),
  a('heifer', { dob: monthsAgo(20) }), // old enough, but never calved → heifer
  a('cow', { dob: monthsAgo(40), life_phase_override: 'cow' }),
  a('cow-preg', { dob: monthsAgo(40), life_phase_override: 'cow', status: 'pregnant' }),
  a('cow-dry', { dob: monthsAgo(40), life_phase_override: 'cow', status: 'dry' }),
  a('cow-sick', { dob: monthsAgo(40), life_phase_override: 'cow', status: 'sick' }),
  a('heifer-preg', { dob: monthsAgo(20), status: 'pregnant' }),
  a('young-bull', { sex: 'male', dob: monthsAgo(10) }),
  a('bull', { sex: 'male', dob: monthsAgo(40) }),
  a('cow-sold', { life_phase_override: 'cow', status: 'sold' }),
  a('cow-dead', { life_phase_override: 'cow', status: 'dead' }),
]
const entries = classifyAnimals(cattle, (x) => phaseFor(x, null, CATTLE_PHASES))
const ids = (phases: string[], statuses: any[] = []) =>
  groupIds(entries, new Set(phases), new Set(statuses)).sort()

describe('phaseChipCodes', () => {
  it('lists cattle phases once, female first', () => {
    expect(phaseChipCodes(CATTLE_PHASES)).toEqual(['calf', 'heifer', 'cow', 'young_bull', 'bull'])
  })
  it('lists sheep phases', () => {
    expect(phaseChipCodes(SHEEP_PHASES)).toEqual(['lamb', 'ewe', 'ram'])
  })
  it('copes with no config', () => {
    expect(phaseChipCodes(undefined)).toEqual([])
  })
})

describe('classifyAnimals', () => {
  it('leaves out sold and dead animals', () => {
    const got = entries.map((e) => e.animal.id)
    expect(got).not.toContain('cow-sold')
    expect(got).not.toContain('cow-dead')
  })
})

describe('groupIds truth table', () => {
  it('selects nothing when no chip is ticked', () => {
    expect(ids([])).toEqual([])
  })
  it('one phase chip', () => {
    expect(ids(['calf'])).toEqual(['calf'])
    expect(ids(['heifer'])).toEqual(['heifer', 'heifer-preg'])
    expect(ids(['bull'])).toEqual(['bull'])
  })
  it('ticks within the phase row add up: Young bulls + Bulls', () => {
    expect(ids(['young_bull', 'bull'])).toEqual(['bull', 'young-bull'])
  })
  it('Cows = every cow that is not sold or dead', () => {
    expect(ids(['cow'])).toEqual(['cow', 'cow-dry', 'cow-preg', 'cow-sick'])
  })
  it('status chip alone spans phases', () => {
    expect(ids([], ['pregnant'])).toEqual(['cow-preg', 'heifer-preg'])
    expect(ids([], ['dry'])).toEqual(['cow-dry'])
  })
  it('Melk = females in a milking phase that are active, pregnant or sick', () => {
    expect(ids([], ['milk'])).toEqual(['cow', 'cow-preg', 'cow-sick'])
  })
  it('across rows it narrows: Cows + Droog = dry cows only', () => {
    expect(ids(['cow'], ['dry'])).toEqual(['cow-dry'])
  })
  it('across rows it narrows: Cows + Dragtig leaves out the pregnant heifer', () => {
    expect(ids(['cow'], ['pregnant'])).toEqual(['cow-preg'])
    expect(ids(['heifer'], ['pregnant'])).toEqual(['heifer-preg'])
  })
  it('ticks within the status row add up: Melk + Droog', () => {
    expect(ids([], ['milk', 'dry'])).toEqual(['cow', 'cow-dry', 'cow-preg', 'cow-sick'])
  })
  it('Heifers + Melk is empty (an uncalved heifer is not in milk)', () => {
    expect(ids(['heifer'], ['milk'])).toEqual([])
  })
})

describe('sheep', () => {
  const sheep = [
    a('lamb', { dob: monthsAgo(3) }),
    a('ewe', { dob: monthsAgo(30) }),
    a('ewe-preg', { dob: monthsAgo(30), status: 'pregnant' }),
    a('ewe-dry', { dob: monthsAgo(30), status: 'dry' }),
    a('ram', { sex: 'male', dob: monthsAgo(30) }),
  ]
  const sheepEntries = classifyAnimals(sheep, (x) => phaseFor(x, null, SHEEP_PHASES))
  const pick = (phases: string[], statuses: any[] = []) =>
    groupIds(sheepEntries, new Set(phases), new Set(statuses)).sort()

  it('Ewes + Melk = ewes in milk (adult ewes are milked as before)', () => {
    expect(pick(['ewe'], ['milk'])).toEqual(['ewe', 'ewe-preg'])
  })
  it('Ewes + Droog / Dragtig', () => {
    expect(pick(['ewe'], ['dry'])).toEqual(['ewe-dry'])
    expect(pick(['ewe'], ['pregnant'])).toEqual(['ewe-preg'])
  })
  it('Lambs and Rams', () => {
    expect(pick(['lamb'])).toEqual(['lamb'])
    expect(pick(['ram'])).toEqual(['ram'])
  })
})

describe('inGroup', () => {
  it('is false for everything when nothing is ticked', () => {
    expect(inGroup(entries[0], new Set(), new Set())).toBe(false)
  })
})

describe('chipCounts', () => {
  it('counts each chip with the other row applied', () => {
    const none = chipCounts(entries, phaseChipCodes(CATTLE_PHASES), new Set(), new Set())
    expect(none.phase).toMatchObject({ calf: 1, heifer: 2, cow: 4, young_bull: 1, bull: 1 })
    expect(none.status).toEqual({ milk: 3, dry: 1, pregnant: 2 })

    const cows = chipCounts(entries, phaseChipCodes(CATTLE_PHASES), new Set(['cow']), new Set())
    expect(cows.status).toEqual({ milk: 3, dry: 1, pregnant: 1 })
  })
})

describe('resolveSelection / reconcileManual', () => {
  it('group minus hand-unticked plus hand-ticked', () => {
    expect(resolveSelection(['a', 'b', 'c'], new Set(['b']), new Set(['z']))).toEqual([
      'a',
      'c',
      'z',
    ])
  })
  it('hand-unticks survive only for animals still in the group', () => {
    const next = reconcileManual(['a', 'c'], new Set(['a', 'b']), new Set(['c', 'z']))
    expect([...next.excluded]).toEqual(['a'])
    expect([...next.added]).toEqual(['z'])
  })
})
