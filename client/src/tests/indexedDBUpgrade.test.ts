// A phone that already has the v13 database must get the treatments.batch_id
// index when the app opens it as v14 (undo + offline batch size query by it).
import 'fake-indexeddb/auto'
import { describe, it, expect } from 'vitest'
import Dexie from 'dexie'
import db, { initDb } from '../db/indexedDB'

describe('IndexedDB v13 → v14 upgrade', () => {
  it('adds the batch_id index to an existing treatments table and keeps its rows', async () => {
    const farmId = 'upgrade-farm'
    const old = new Dexie(`myherder_db_${farmId}`)
    old.version(13).stores({
      treatments: 'id, animal_id, medication_id, treatment_date, withdrawal_end_milk, updated_at',
    })
    await old.open()
    await old.table('treatments').bulkPut([
      { id: 't1', animal_id: 'a1', batch_id: 'b1' },
      { id: 't2', animal_id: 'a2', batch_id: 'b1' },
      { id: 't3', animal_id: 'a3', batch_id: null },
    ])
    old.close()

    await initDb(farmId)

    expect(db.verno).toBe(14)
    const inBatch = await db.treatments.where('batch_id').equals('b1').toArray()
    expect(inBatch.map((t) => t.id).sort()).toEqual(['t1', 't2'])
    expect(await db.treatments.count()).toBe(3)
  })
})
