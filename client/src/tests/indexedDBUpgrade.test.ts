// A phone that already has the v13 database must get the treatments.batch_id
// index when the app opens it (undo + offline batch size query by it); one on v14
// must get the alert mutes table and a full pull (mutes made before it upgraded); one on
// v15 must get the milk taken out table and a full pull, keeping the queue and unsent milk.
import 'fake-indexeddb/auto'
import { describe, it, expect } from 'vitest'
import Dexie from 'dexie'
import db, { initDb, closeDb, APP_VERSION_KEY } from '../db/indexedDB'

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

    expect(db.verno).toBe(16)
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

describe('IndexedDB v15 → v16 upgrade', () => {
  it('adds milkTakenOut, keeps the queue, unsent milk and pull time, and asks for the new table whole', async () => {
    const farmId = 'upgrade-farm-16'
    const old = new Dexie(`myherder_db_${farmId}`)
    old.version(15).stores({
      syncMeta: 'key',
      milkRecords: 'id, animal_id, session, recording_date, updated_at',
      syncQueue: '++autoId, id, entityType, action, createdAt, attempts, [entityType+id]',
    })
    await old.open()
    await old.table('syncMeta').put({ key: 'lastPullTimestamp', value: '2026-12-22T10:00:00Z' })
    const milking = { id: 'm1', animal_id: 'a1', session: 'morning', litres: 12.5 }
    await old.table('milkRecords').put({ ...milking, recording_date: '2026-12-23' })
    await old.table('syncQueue').put({
      id: 'm1',
      entityType: 'milkRecords',
      action: 'create',
      data: milking,
      createdAt: '2026-12-23T05:00:00Z',
      attempts: 0,
    })
    old.close()

    await initDb(farmId)

    expect(db.verno).toBe(16)
    expect((await db.syncMeta.get('lastPullTimestamp'))?.value).toBe('2026-12-22T10:00:00Z')
    expect((await db.syncMeta.get('freshTables'))?.value).toEqual(['milkTakenOut'])
    expect((await db.milkRecords.get('m1'))?.litres).toBe(12.5)
    const queue = await db.syncQueue.toArray()
    expect(queue).toHaveLength(1)
    expect(queue[0]).toMatchObject({ id: 'm1', entityType: 'milkRecords', action: 'create' })
    await db.milkTakenOut.put({ id: 't1', recording_date: '2026-12-23', session: 'morning' })
    expect(await db.milkTakenOut.where('recording_date').equals('2026-12-23').count()).toBe(1)
  })
})

// Phase 35 slice 4: the service worker sends this as X-App-Version
describe('app version for the service worker', () => {
  it('is saved in syncMeta whenever a farm database opens, also after a farm switch', async () => {
    await initDb('version-farm-a')
    // The write runs right after open: wait for it
    await new Promise((r) => setTimeout(r, 0))
    expect((await db.syncMeta.get(APP_VERSION_KEY))?.value).toBe(__APP_VERSION__)

    await initDb('version-farm-b')
    await new Promise((r) => setTimeout(r, 0))
    expect(db.name).toBe('myherder_db_version-farm-b')
    expect((await db.syncMeta.get(APP_VERSION_KEY))?.value).toBe(__APP_VERSION__)
  })

  it('is saved again when the same database is reopened (logout, then login to the same farm)', async () => {
    await initDb('version-farm-c')
    await new Promise((r) => setTimeout(r, 0))
    // Logout with nothing queued deletes the farm database but keeps the Dexie instance
    await closeDb()
    await initDb('version-farm-c')
    await new Promise((r) => setTimeout(r, 0))
    expect((await db.syncMeta.get(APP_VERSION_KEY))?.value).toBe(__APP_VERSION__)
  })
})
