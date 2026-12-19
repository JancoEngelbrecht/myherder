// The phone's open-issues list must answer like GET /api/health-issues (server/routes/healthIssues.ts).
import { describe, it, expect } from 'vitest'
import { filterHealthIssues } from '../utils/healthIssueListFilter'

const animals = new Map<string, any>([
  ['a1', { id: 'a1', tag_number: 'T-001', name: 'Bessie' }],
  ['a2', { id: 'a2', tag_number: 'T-002', name: 'Daisy' }],
  ['gone', { id: 'gone', tag_number: 'T-009', name: 'Old', deleted_at: '2026-01-01' }],
])

const issue = (id: string, extra: Record<string, any> = {}) => ({
  id,
  animal_id: 'a1',
  status: 'open',
  observed_at: '2026-03-01T08:00:00.000Z',
  reported_by: 'u1',
  ...extra,
})

describe('filterHealthIssues', () => {
  it('fills tag, name and reporter from the phone for display, leaving the input alone', () => {
    const input = issue('i1')
    const { rows } = filterHealthIssues([input], {}, animals, { u1: 'Sipho' })
    expect(rows[0]).toMatchObject({
      tag_number: 'T-001',
      animal_name: 'Bessie',
      reported_by_name: 'Sipho',
    })
    expect(input).not.toHaveProperty('tag_number')
  })

  it('leaves out issues of deleted animals and of animals the phone does not have', () => {
    const { rows, total } = filterHealthIssues(
      [issue('i1'), issue('i2', { animal_id: 'gone' }), issue('i3', { animal_id: 'unknown' })],
      {},
      animals
    )
    expect(rows.map((r) => r.id)).toEqual(['i1'])
    expect(total).toBe(1)
  })

  it('filters by status, animal and search on tag or name, letter case ignored', () => {
    const all = [
      issue('i1'),
      issue('i2', { status: 'resolved' }),
      issue('i3', { animal_id: 'a2', status: 'treating' }),
    ]
    expect(filterHealthIssues(all, { status: 'open' }, animals).rows.map((r) => r.id)).toEqual([
      'i1',
    ])
    expect(filterHealthIssues(all, { animal_id: 'a2' }, animals).rows.map((r) => r.id)).toEqual([
      'i3',
    ])
    expect(filterHealthIssues(all, { search: 'dAiSy' }, animals).rows.map((r) => r.id)).toEqual([
      'i3',
    ])
    expect(filterHealthIssues(all, { search: 't-001' }, animals).rows).toHaveLength(2)
  })

  it('orders newest first, then by id descending, like the server', () => {
    const { rows } = filterHealthIssues(
      [
        issue('a', { observed_at: '2026-03-01T08:00:00.000Z' }),
        issue('b', { observed_at: '2026-03-02T08:00:00.000Z' }),
        issue('c', { observed_at: '2026-03-01T08:00:00.000Z' }),
      ],
      {},
      animals
    )
    expect(rows.map((r) => r.id)).toEqual(['b', 'c', 'a'])
  })

  it('pages only when page is sent, and reports the total before paging', () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      issue(`i${String(i).padStart(2, '0')}`, {
        observed_at: `2026-03-${String(i + 1).padStart(2, '0')}T08:00:00.000Z`,
      })
    )
    const everything = filterHealthIssues(many, { limit: 5 }, animals)
    expect(everything.rows).toHaveLength(30)

    const page2 = filterHealthIssues(many, { page: 2, limit: 10 }, animals)
    expect(page2.total).toBe(30)
    expect(page2.rows).toHaveLength(10)
    expect(page2.rows[0].id).toBe('i19')

    // default page size is the server's 25, the limit is capped at 100
    expect(filterHealthIssues(many, { page: 1 }, animals).rows).toHaveLength(25)
    expect(filterHealthIssues(many, { page: 1, limit: 500 }, animals).rows).toHaveLength(30)
  })
})
