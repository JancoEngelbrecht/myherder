import { describe, it, expect } from 'vitest'
import { filterAnimals } from '../utils/animalListFilter'

// Phases are given directly here: the rules themselves are tested in lifePhase tests
const PHASE: Record<string, string> = {}
const ctx = {
  lifePhaseOf: (a: any) => PHASE[a.id] ?? 'heifer',
  breedCodeOf: (id: string) =>
    ({ 'bt-1': 'jersey', 'bt-1b': 'jersey', 'bt-2': 'holstein' })[id] ?? null,
}

const herd = [
  {
    id: 'a1',
    tag_number: '1513',
    name: '15013',
    sex: 'female',
    status: 'active',
    breed_type_id: 'bt-1',
  },
  {
    id: 'a2',
    tag_number: '1514',
    name: 'Daisy',
    sex: 'female',
    status: 'dead',
    breed_type_id: 'bt-2',
  },
  {
    id: 'a3',
    tag_number: 'B-01',
    name: 'Keyser',
    sex: 'male',
    status: 'active',
    breed_type_id: 'bt-1b',
  },
  {
    id: 'a4',
    tag_number: '2036',
    name: null,
    sex: 'female',
    status: 'pregnant',
    species_id: 'sp-1',
  },
  {
    id: 'a5',
    tag_number: '0999',
    name: 'Gone',
    sex: 'female',
    status: 'active',
    deleted_at: '2026-01-01',
  },
  { id: 'a6', tag_number: '1601', name: 'Dry one', sex: 'female', status: 'dry' },
]
PHASE.a1 = 'cow'
PHASE.a3 = 'bull'
PHASE.a4 = 'cow'
PHASE.a6 = 'cow'

const ids = (params: Record<string, any>) => filterAnimals(herd, params, ctx).rows.map((a) => a.id)

describe('filterAnimals (offline herd list = server list rules)', () => {
  it('never returns deleted animals', () => {
    expect(ids({})).not.toContain('a5')
  })

  it('searches tag or name, case-insensitive and trimmed', () => {
    expect(ids({ search: ' 151 ' })).toEqual(['a1', 'a2'])
    expect(ids({ search: 'keySER' })).toEqual(['a3'])
    expect(ids({ search: '15013' })).toEqual(['a1'])
    expect(ids({ search: 'nothing' })).toEqual([])
  })

  it('status and exclude_status', () => {
    expect(ids({ status: 'dead' })).toEqual(['a2'])
    expect(ids({ exclude_status: 'dead' })).not.toContain('a2')
  })

  it('sex, species and breed (matched by breed code, like the server)', () => {
    expect(ids({ sex: 'male' })).toEqual(['a3'])
    expect(ids({ species_id: 'sp-1' })).toEqual(['a4'])
    expect(ids({ breed_type_id: 'bt-1' })).toEqual(['a1', 'a3'])
  })

  it('life phase and in milk use the phase of each animal', () => {
    expect(ids({ life_phase: 'bull' })).toEqual(['a3'])
    expect(ids({ in_milk: 1 })).toEqual(['a1', 'a4'])
    expect(ids({ in_milk: '0' })).toEqual(['a2', 'a6', 'a3'])
  })

  it('pregnant yes / no', () => {
    expect(ids({ pregnant: 'true' })).toEqual(['a4'])
    expect(ids({ pregnant: '0' })).not.toContain('a4')
  })

  it('combines filters', () => {
    expect(ids({ search: '15', sex: 'female', exclude_status: 'dead' })).toEqual(['a1'])
  })

  it('sorts by tag (default), nulls first; desc and other columns', () => {
    expect(ids({})).toEqual(
      ['a6', 'a1', 'a2', 'a4', 'a3'].sort((x, y) => {
        const tag = (i: string) => herd.find((a) => a.id === i)!.tag_number.toLowerCase()
        return tag(x).localeCompare(tag(y))
      })
    )
    expect(ids({ sort: 'tag_number', order: 'desc' })[0]).toBe('a3')
    expect(ids({ sort: 'name' })[0]).toBe('a4') // name null first
  })

  it('pages only when page/limit are sent; total counts before paging', () => {
    const all = filterAnimals(herd, {}, ctx)
    expect(all.rows).toHaveLength(5)
    const page2 = filterAnimals(herd, { page: 2, limit: 2 }, ctx)
    expect(page2.total).toBe(5)
    expect(page2.rows.map((a) => a.id)).toEqual(all.rows.slice(2, 4).map((a) => a.id))
  })

  it('reports filters it cannot apply offline, and ignores them', () => {
    const r = filterAnimals(herd, { dim_min: 10, yield_max: '', calving_after: '2026-01-01' }, ctx)
    expect(r.skipped).toEqual(['dim_min', 'calving_after'])
    expect(r.total).toBe(5)
  })
})
