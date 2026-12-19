// The phone's breeding events list must answer like GET /api/breeding-events
// (server/routes/breedingEvents.ts): same filters, order, paging and animal join.
import { describe, it, expect } from 'vitest'
import { filterBreedingEvents, withJoinedNames } from '../utils/breedingEventListFilter'

const animals = [
  { id: 'a1', tag_number: 'T-1', name: 'Daisy', status: 'active' },
  { id: 'a2', tag_number: 'T-2', name: null, status: 'pregnant' },
  { id: 'a3', tag_number: 'T-3', name: 'Dry one', status: 'dry' },
  { id: 'bull', tag_number: 'B-1', name: 'Max', status: 'active' },
  { id: 'gone', tag_number: 'T-9', name: 'Gone', status: 'active', deleted_at: '2026-01-01' },
]

const ev = (id: string, animal_id: string, event_type: string, event_date: string, extra = {}) => ({
  id,
  animal_id,
  event_type,
  event_date,
  ...extra,
})

const events = [
  ev('e1', 'a1', 'heat_observed', '2026-03-01T08:00:00.000Z'),
  ev('e2', 'a1', 'ai_insemination', '2026-03-02T08:00:00.000Z', { sire_id: 'bull' }),
  ev('e3', 'a2', 'bull_service', '2026-03-02T08:00:00.000Z'),
  ev('e4', 'a2', 'calving', '2026-03-10T08:00:00.000Z'),
  ev('e5', 'a3', 'dry_off', '2026-03-05T08:00:00.000Z'),
  ev('e6', 'gone', 'heat_observed', '2026-03-06T08:00:00.000Z'),
  ev('e7', 'unknown', 'heat_observed', '2026-03-07T08:00:00.000Z'),
]

const ids = (r: { rows: any[] }) => r.rows.map((e) => e.id)

describe('filterBreedingEvents', () => {
  it('lists newest first with the id as tie-break, as the server orders', () => {
    const r = filterBreedingEvents(events, animals, { page: 1, limit: 20 })
    // e2 and e3 share a date: the larger id first
    expect(ids(r)).toEqual(['e4', 'e5', 'e3', 'e2', 'e1'])
    expect(r.total).toBe(5)
    expect(r.plain).toBe(false)
  })

  it('leaves out events of deleted or unknown animals (the server joins on the animal)', () => {
    const r = filterBreedingEvents(events, animals, {})
    expect(ids(r)).not.toContain('e6')
    expect(ids(r)).not.toContain('e7')
  })

  it('event_type takes one value or a comma list', () => {
    expect(ids(filterBreedingEvents(events, animals, { event_type: 'calving' }))).toEqual(['e4'])
    const both = filterBreedingEvents(events, animals, {
      event_type: 'ai_insemination,bull_service',
    })
    expect(ids(both)).toEqual(['e3', 'e2'])
  })

  it('animal_id (or the legacy cow_id) keeps one animal', () => {
    expect(ids(filterBreedingEvents(events, animals, { animal_id: 'a2', page: 1 }))).toEqual([
      'e4',
      'e3',
    ])
    expect(ids(filterBreedingEvents(events, animals, { cow_id: 'a2', page: 1 }))).toEqual([
      'e4',
      'e3',
    ])
  })

  it('animal_status (or cow_status) matches the animal, not the event', () => {
    expect(ids(filterBreedingEvents(events, animals, { animal_status: 'pregnant' }))).toEqual([
      'e4',
      'e3',
    ])
    expect(ids(filterBreedingEvents(events, animals, { cow_status: 'dry' }))).toEqual(['e5'])
  })

  it('date_from / date_to compare the date text, as the server does', () => {
    const from = filterBreedingEvents(events, animals, { date_from: '2026-03-05' })
    expect(ids(from)).toEqual(['e4', 'e5'])
    const to = filterBreedingEvents(events, animals, { date_to: '2026-03-02' })
    // 2026-03-02T08:00 is after the bare date 2026-03-02, so that day is not included
    expect(ids(to)).toEqual(['e1'])
    const range = filterBreedingEvents(events, animals, {
      date_from: '2026-03-02',
      date_to: '2026-03-06',
    })
    expect(ids(range)).toEqual(['e5', 'e3', 'e2'])
  })

  it('pages with the real total; limit is clamped to 1..100, page to 1+', () => {
    const r = filterBreedingEvents(events, animals, { page: 2, limit: 2 })
    expect(ids(r)).toEqual(['e3', 'e2'])
    expect(r.total).toBe(5)
    expect(filterBreedingEvents(events, animals, { page: 0, limit: 500 }).rows).toHaveLength(5)
    // Default page size is 20
    const many = Array.from({ length: 25 }, (_, i) =>
      ev(`m${i}`, 'a1', 'heat_observed', `2026-04-${String(i + 1).padStart(2, '0')}T08:00:00.000Z`)
    )
    expect(filterBreedingEvents(many, animals, { page: 1 }).rows).toHaveLength(20)
  })

  it('one animal without page/limit is a plain, complete list', () => {
    const r = filterBreedingEvents(events, animals, { animal_id: 'a1' })
    expect(r.plain).toBe(true)
    expect(ids(r)).toEqual(['e2', 'e1'])
    // With a limit it is paged again
    expect(filterBreedingEvents(events, animals, { animal_id: 'a1', limit: 1 }).plain).toBe(false)
  })

  it('orders rows with mixed date formats by instant', () => {
    const mixed = [
      ev('x1', 'a1', 'heat_observed', '2026-03-01T10:00'),
      ev('x2', 'a1', 'heat_observed', '2026-03-01T09:00:00.000Z'),
    ]
    const asUtc = (s: string) => Date.parse(s)
    const r = filterBreedingEvents(mixed, animals, { animal_id: 'a1' })
    expect(ids(r)).toEqual(
      asUtc('2026-03-01T10:00') > asUtc('2026-03-01T09:00:00.000Z') ? ['x1', 'x2'] : ['x2', 'x1']
    )
  })

  it('fills the joined names from the animals, sire included', () => {
    const [row] = filterBreedingEvents(events, animals, { event_type: 'ai_insemination' }).rows
    expect(row).toMatchObject({
      tag_number: 'T-1',
      animal_name: 'Daisy',
      animal_status: 'active',
      sire_tag: 'B-1',
      sire_name: 'Max',
    })
  })
})

describe('withJoinedNames', () => {
  it('prefers the animal as it is on the phone now over names stored on the row', () => {
    const map = new Map([['a1', { id: 'a1', tag_number: 'NEW', name: null, status: 'dry' }]])
    const row = withJoinedNames(
      { id: 'e', animal_id: 'a1', tag_number: 'OLD', animal_name: 'Old' },
      map
    )
    expect(row).toMatchObject({ tag_number: 'NEW', animal_name: null, animal_status: 'dry' })
  })

  it('keeps the row’s own names when the animal is not on the phone', () => {
    const row = withJoinedNames(
      { id: 'e', animal_id: 'zz', tag_number: 'T-5', animal_name: 'Fifi', sire_tag: 'S' },
      new Map()
    )
    expect(row).toMatchObject({ tag_number: 'T-5', animal_name: 'Fifi', sire_tag: 'S' })
  })
})
