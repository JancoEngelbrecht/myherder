// Milk History from the phone follows GET /api/milk-records: same filters, same order (date,
// then id, newest first), same total; and merges the server's page with what was done here.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import db from '../db/indexedDB'
import {
  loadMilkHistoryContext,
  mergeServerMilkPage,
  readMilkHistoryPage,
  type MilkHistoryQuery,
} from '../utils/milkHistoryFilter'

const rec = (id: string, over: Record<string, any> = {}) => ({
  id,
  animal_id: 'a1',
  session: 'morning',
  litres: 10,
  recording_date: '2026-03-10',
  recorded_by: 'u1',
  milk_discarded: false,
  ...over,
})
const q = (over: Partial<MilkHistoryQuery> = {}): MilkHistoryQuery => ({
  page: 1,
  limit: 20,
  ...over,
})
const read = async (query: MilkHistoryQuery) =>
  readMilkHistoryPage(query, await loadMilkHistoryContext())
const ids = (r: { rows: any[] }) => r.rows.map((x) => x.id)

beforeEach(async () => {
  setActivePinia(createPinia())
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
  await db.syncMeta.put({ key: 'lastPullTimestamp', value: 'x' })
  await db.animals.bulkPut([
    { id: 'a1', tag_number: 'T-001', name: 'Bessie' },
    { id: 'a2', tag_number: 'T-002', name: 'Daisy' },
  ])
})

describe('order, total and paging', () => {
  it('newest date first and the id breaks a tie the same way as the server (descending)', async () => {
    await db.milkRecords.bulkPut([
      rec('a', { recording_date: '2026-03-09' }),
      rec('b'),
      rec('c'),
      rec('d', { recording_date: '2026-03-11' }),
    ])
    expect(ids(await read(q()))).toEqual(['d', 'c', 'b', 'a'])
  })

  it('gives the real total and the asked page', async () => {
    await db.milkRecords.bulkPut(
      Array.from({ length: 45 }, (_, i) => rec(`r${String(i).padStart(2, '0')}`))
    )
    const second = await read(q({ page: 2, limit: 20 }))
    expect(second.total).toBe(45)
    expect(second.rows).toHaveLength(20)
    const third = await read(q({ page: 3, limit: 20 }))
    expect(third.rows).toHaveLength(5)
    // No row on two pages
    const first = await read(q())
    expect(new Set([...ids(first), ...ids(second), ...ids(third)]).size).toBe(45)
  })
})

describe('filters as the server applies them', () => {
  beforeEach(async () => {
    await db.milkRecords.bulkPut([
      rec('m1', { recording_date: '2026-03-01' }),
      rec('m2', { recording_date: '2026-03-05', session: 'afternoon', animal_id: 'a2' }),
      rec('m3', { recording_date: '2026-03-10', milk_discarded: true, recorded_by: 'u2' }),
      rec('m4', { recording_date: '2026-03-12', sample_number: 'LAB-9' }),
    ])
    await db.syncMeta.put({ key: 'milkRecorders', value: { u1: 'Sipho', u2: 'Thandi' } })
  })

  it('from and to include both ends', async () => {
    expect(ids(await read(q({ from: '2026-03-05', to: '2026-03-10' })))).toEqual(['m3', 'm2'])
  })
  it('session, animal, recorder and discarded', async () => {
    expect(ids(await read(q({ session: 'afternoon' })))).toEqual(['m2'])
    expect(ids(await read(q({ animalId: 'a2' })))).toEqual(['m2'])
    expect(ids(await read(q({ recordedBy: 'u2' })))).toEqual(['m3'])
    expect(ids(await read(q({ discarded: true })))).toEqual(['m3'])
  })
  it('search finds tag, name, recorder name and sample number, any letter case', async () => {
    expect(ids(await read(q({ search: 't-002' })))).toEqual(['m2'])
    expect(ids(await read(q({ search: 'bess' })))).toEqual(['m4', 'm3', 'm1'])
    expect(ids(await read(q({ search: 'thand' })))).toEqual(['m3'])
    expect(ids(await read(q({ search: 'lab-9' })))).toEqual(['m4'])
  })
  it("% and _ are wildcards, as in the server's LIKE", async () => {
    expect(ids(await read(q({ search: 'T-0_2' })))).toEqual(['m2'])
    expect(ids(await read(q({ search: 'T%2' })))).toEqual(['m2'])
  })
  it('total counts all matches, not the page', async () => {
    const page = await read(q({ session: 'morning', limit: 1 }))
    expect(page.total).toBe(3)
    expect(page.rows).toHaveLength(1)
  })
})

describe('animals the phone does not have', () => {
  it('are left out once the whole herd is on the phone (the server joins them away)', async () => {
    await db.milkRecords.bulkPut([rec('m1'), rec('m2', { animal_id: 'gone' })])
    const page = await read(q())
    expect(ids(page)).toEqual(['m1'])
    expect(page.total).toBe(1)
  })
  it('are listed as unknown while the herd download is not finished', async () => {
    await db.syncMeta.delete('lastPullTimestamp')
    await db.milkRecords.bulkPut([rec('m2', { animal_id: 'gone' })])
    const page = await read(q())
    expect(page.rows[0].animal_unknown).toBe(true)
  })
  it('a soft-deleted animal is left out', async () => {
    await db.animals.put({ id: 'a2', tag_number: 'T-002', deleted_at: '2026-01-01' })
    await db.milkRecords.bulkPut([rec('m2', { animal_id: 'a2' })])
    expect(ids(await read(q()))).toEqual([])
  })
})

describe('9000 records on the phone', () => {
  /** Reads a page and returns the sizes of every list the read put in memory. */
  async function readWatchingMemory(query: MilkHistoryQuery) {
    const collection = Object.getPrototypeOf(db.milkRecords.toCollection())
    const original = collection.toArray
    const sizes: number[] = []
    const spy = vi.spyOn(collection, 'toArray').mockImplementation(async function (this: any) {
      const out = await original.call(this)
      sizes.push(out.length)
      return out
    })
    const ctx = await loadMilkHistoryContext()
    sizes.length = 0
    try {
      return { page: await readMilkHistoryPage(query, ctx), biggest: Math.max(0, ...sizes) }
    } finally {
      spy.mockRestore()
    }
  }

  beforeEach(async () => {
    await db.milkRecords.bulkPut(
      Array.from({ length: 9000 }, (_, i) =>
        rec(`id-${String(i).padStart(5, '0')}`, {
          recording_date: `2026-0${1 + (i % 9)}-${String(1 + (i % 28)).padStart(2, '0')}`,
          animal_id: i % 2 ? 'a1' : 'a2',
          session: i % 3 ? 'morning' : 'afternoon',
        })
      )
    )
  }, 60_000)

  it('the default view reads only its page: the range is counted by the index', async () => {
    const { page, biggest } = await readWatchingMemory(q({ page: 2, limit: 20 }))
    expect(page.total).toBe(9000)
    expect(page.rows).toHaveLength(20)
    expect(biggest).toBeLessThanOrEqual(20)
  }, 60_000)

  it('a filtered view walks the range in small chunks, never all rows at once', async () => {
    // fake-indexeddb steps a cursor one row per timer tick, so this runs on a smaller range
    const { page, biggest } = await readWatchingMemory(
      q({ session: 'afternoon', from: '2026-01-01', to: '2026-01-31' })
    )
    expect(page.total).toBe(
      await db.milkRecords
        .filter((r) => r.session === 'afternoon' && r.recording_date < '2026-02')
        .count()
    )
    expect(page.rows).toHaveLength(20)
    expect(biggest).toBeLessThanOrEqual(500)
  }, 90_000)

  it('shows in well under a second without a filter', async () => {
    const started = Date.now()
    await readMilkHistoryPage(q(), await loadMilkHistoryContext())
    expect(Date.now() - started).toBeLessThan(1000)
  })
})

describe('merging the server page with what this phone did', () => {
  const server = (rows: any[], total: number) => ({ rows, total })
  const none = { ids: new Set<string>(), deleted: new Set<string>() }
  const merge = async (
    rows: any[],
    total: number,
    over: Partial<{ queued: typeof none; removed: Set<string>; query: MilkHistoryQuery }> = {}
  ) =>
    mergeServerMilkPage({
      server: server(rows, total),
      query: over.query ?? q(),
      ctx: await loadMilkHistoryContext(),
      queued: over.queued ?? none,
      removed: over.removed ?? new Set(),
    })

  it('keeps the server order untouched when nothing was done here', async () => {
    const r = await merge([rec('1'), rec('2')], 2)
    expect(ids(r)).toEqual(['1', '2'])
  })

  it('a record deleted here (or by a queued delete) is gone and the total drops', async () => {
    const r = await merge([rec('1'), rec('2'), rec('3')], 3, {
      removed: new Set(['1']),
      queued: { ids: new Set(['2']), deleted: new Set(['2']) },
    })
    expect(ids(r)).toEqual(['3'])
    expect(r.total).toBe(1)
  })

  it("an edited record shows the phone's version", async () => {
    await db.milkRecords.put(rec('1', { litres: 99 }))
    const r = await merge([rec('1', { litres: 1, tag_number: 'T-001' })], 1, {
      queued: { ids: new Set(['1']), deleted: new Set() },
    })
    expect(r.rows[0].litres).toBe(99)
    expect(r.rows[0].tag_number).toBe('T-001')
  })

  it('an unsent create is listed where it fits on page 1 and counted', async () => {
    await db.milkRecords.put(rec('new', { recording_date: '2026-03-20' }))
    await db.syncQueue.add({ id: 'new', entityType: 'milkRecords', action: 'create' } as any)
    const r = await merge([rec('2'), rec('1')], 2)
    expect(ids(r)).toEqual(['new', '2', '1'])
    expect(r.total).toBe(3)
  })

  it('an unsent create that belongs to another page is counted, not listed', async () => {
    await db.milkRecords.put(rec('old', { recording_date: '2025-01-01' }))
    await db.syncQueue.add({ id: 'old', entityType: 'milkRecords', action: 'create' } as any)
    // Page 1 of 3 full pages: the old record sorts after this page
    const full = Array.from({ length: 20 }, (_, i) => rec(`r${String(99 - i)}`))
    const r = await merge(full, 50)
    expect(r.rows).toHaveLength(20)
    expect(ids(r)).not.toContain('old')
    expect(r.total).toBe(51)
  })

  it('an unsent create that does not match the filters is left out', async () => {
    await db.milkRecords.put(rec('new', { session: 'afternoon' }))
    await db.syncQueue.add({ id: 'new', entityType: 'milkRecords', action: 'create' } as any)
    const r = await merge([rec('1')], 1, { query: q({ session: 'morning' }) })
    expect(ids(r)).toEqual(['1'])
    expect(r.total).toBe(1)
  })
})
