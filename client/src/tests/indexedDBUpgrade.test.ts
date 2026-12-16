// A phone that already has the v13 database must get the treatments.batch_id
// index when the app opens it (undo + offline batch size query by it); one on v14
// must get the alert mutes table and a full pull (mutes made before it upgraded).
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

    expect(db.verno).toBe(15)
    const inBatch = await db.treatments.where('batch_id').equals('b1').toArray()
    expect(inBatch.map((t) => t.id).sort()).toEqual(['t1', 't2'])
    expect(await db.treatments.count()).toBe(3)
  })
})

describe('IndexedDB v14 → v15 upgrade', () => {
  it('adds the breedingAlertMutes table and forgets the last pull so the next one is full', async () => {
    const farmId = 'upgrade-farm-15'
    const old = new Dexie(`myherder_db_${farmId}`)
    old.version(14).stores({
      syncMeta: 'key',
      treatments:
        'id, animal_id, medication_id, treatment_date, withdrawal_end_milk, batch_id, updated_at',
    })
    await old.open()
    await old.table('syncMeta').bulkPut([
      { key: 'lastPullTimestamp', value: '2026-12-15T10:00:00.000Z' },
      { key: 'deviceId', value: 'device-1' },
    ])
    await old.table('treatments').put({ id: 't1', animal_id: 'a1', batch_id: null })
    old.close()

    await initDb(farmId)

    expect(await db.syncMeta.get('lastPullTimestamp')).toBeUndefined()
    expect((await db.syncMeta.get('deviceId'))?.value).toBe('device-1')
    expect(await db.treatments.count()).toBe(1)
    await db.breedingAlertMutes.put({ id: 'm1', animal_id: 'a1', event_type: 'heat' })
    expect(await db.breedingAlertMutes.where('animal_id').equals('a1').count()).toBe(1)
  })
})
