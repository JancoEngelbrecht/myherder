import Dexie, { type Table } from 'dexie'
import { ref } from 'vue'
import { farmDbName } from './dbName'

/** syncMeta key holding this build's version, for the service worker (sw-custom.js). */
const APP_VERSION_KEY = 'appVersion'

// ── Schema (single source of truth) ────────────────────────────
const CURRENT_SCHEMA = {
  animals: 'id, tag_number, name, status, sex, updated_at',
  auth: 'key',
  medications: 'id, name, is_active, updated_at',
  treatments:
    'id, animal_id, medication_id, treatment_date, withdrawal_end_milk, batch_id, updated_at',
  healthIssues: 'id, animal_id, issue_type, status, observed_at, updated_at',
  milkRecords: 'id, animal_id, session, recording_date, updated_at',
  breedingEvents:
    'id, animal_id, event_type, event_date, expected_calving, expected_next_heat, updated_at',
  breedTypes: 'id, code, name, is_active, sort_order',
  issueTypes: 'id, code, is_active, sort_order',
  breedingAlertMutes: 'id, animal_id, event_type, updated_at',
  // Milk taken out of a session's usable milk (Phase 29 part B)
  milkTakenOut: 'id, recording_date, session, updated_at',
  syncQueue: '++autoId, id, entityType, action, createdAt, attempts, [entityType+id]',
  // Offline changes the server did not apply because someone else edited the record
  syncConflicts: '++autoId, entityType, entityId, at',
  syncMeta: 'key',
  featureFlags: 'key',
  species: 'id, code, is_active',
}

// Schema as of v15 (before milkTakenOut): older versions must not declare the new table,
// so the v16 upgrade sees it as new.
const { milkTakenOut: _takenOut, ...SCHEMA_V15 } = CURRENT_SCHEMA
void _takenOut

// Schema as of v14 (before breedingAlertMutes), same reason.
const { breedingAlertMutes: _mutes, ...SCHEMA_V14 } = SCHEMA_V15
void _mutes

// Schema as of v13 (before treatments.batch_id). Dexie only creates an index on upgrade
// when the previous version's declared schema lacks it, so v7–v13 must NOT see batch_id.
const SCHEMA_V13 = {
  ...SCHEMA_V14,
  treatments: 'id, animal_id, medication_id, treatment_date, withdrawal_end_milk, updated_at',
}

// Dexie instance with one typed table per schema key. Row shapes stay `any`
// for now — this only tells TypeScript which tables exist.
type AppDb = Dexie & { [K in keyof typeof CURRENT_SCHEMA]: Table<any, any> }

// ── DB Instance ────────────────────────────────────────────────

/**
 * Raised whenever the database behind `db` may hold a different deviceId: a new
 * instance (farm switch, recovery) or a close (logout deletes it). api.ts keeps the
 * deviceId in memory and reloads it when this changes.
 */
let dbGeneration = 0
let db = createDb('myherder_db')
let currentDbName = 'myherder_db'

function currentDbGeneration(): number {
  return dbGeneration
}

function createDb(dbName: string): AppDb {
  dbGeneration++
  const instance = new Dexie(dbName) as AppDb
  // Keep v7 as baseline (matches previously deployed version)
  instance.version(7).stores(SCHEMA_V13)
  // v8: added attempts index on syncQueue
  instance.version(8).stores(SCHEMA_V13)
  // v9: added featureFlags table
  instance.version(9).stores(SCHEMA_V13)
  // v10: compound index [entityType+id] on syncQueue
  instance.version(10).stores(SCHEMA_V13)
  // v11: added species table
  instance.version(11).stores(SCHEMA_V13)
  // v12: animals table (post cow-rename)
  instance.version(12).stores(SCHEMA_V13)
  // v13: syncConflicts table (visible clashes instead of silently dropped edits)
  instance.version(13).stores(SCHEMA_V13)
  // v14: batch_id index on treatments ("treat a group")
  instance.version(14).stores(SCHEMA_V14)
  // v15: breedingAlertMutes table (per-animal alert mutes). The next pull is a full
  // one, so mutes other phones made before this phone upgraded are not missed.
  instance
    .version(15)
    .stores(SCHEMA_V15)
    .upgrade((tx) => tx.table('syncMeta').delete('lastPullTimestamp'))
  // v16: milkTakenOut table. The server already sent these rows to the older app, which
  // dropped them and moved its pull time on: the next pull asks for this one table whole
  // (syncMeta freshTables), not a full download, so screens keep working without signal.
  // The queue and every unsent milking stay as they are.
  instance
    .version(16)
    .stores(CURRENT_SCHEMA)
    .upgrade((tx) => tx.table('syncMeta').put({ key: 'freshTables', value: ['milkTakenOut'] }))
  // The service worker's background push sends this as X-App-Version (it can't see the
  // build stamp itself). Written on every open: first open, farm switch, recovery.
  // Best-effort: never blocks or fails the open. Sticky (third argument): Dexie drops a
  // plain ready handler after its first run, and a logout deletes the database but
  // keeps this instance, so the next login to the same farm reopens it.
  instance.on(
    'ready',
    () => {
      instance
        .table('syncMeta')
        .put({ key: APP_VERSION_KEY, value: __APP_VERSION__ })
        .catch(() => {})
    },
    true
  )
  return instance
}

/**
 * Reinitialize the database with a farm-scoped name.
 * Call after login once farm_id is known from JWT.
 * The existing Proxy ensures all modules see the new instance.
 */
async function initDb(farmId) {
  const newName = farmDbName(farmId)
  if (newName === currentDbName && db.isOpen()) return

  // Same name but closed — just reopen without recreating
  if (newName === currentDbName) {
    await db.open()
    return
  }

  // Different name — close old instance and create new one
  if (db.isOpen()) {
    db.close()
  }

  currentDbName = newName
  db = createDb(newName)
  await db.open()

  // Notify service worker of the farm-scoped DB name for background sync
  if (navigator.serviceWorker?.controller) {
    navigator.serviceWorker.controller.postMessage({ type: 'SET_DB_NAME', dbName: newName })
  }
}

/**
 * Close and delete the current farm-scoped database (call on logout).
 * Deletes farm-scoped DBs to prevent stale data on shared devices — unless the
 * sync queue still holds unsynced work: deleting it would lose captured data,
 * so the DB is kept and syncs on the next login to this farm.
 */
async function closeDb() {
  let unsynced = 0
  try {
    if (db.isOpen()) unsynced = await db.syncQueue.count()
  } catch {
    // Table unavailable — treat as nothing pending
  }
  if (db.isOpen()) {
    db.close()
  }
  dbGeneration++
  // Delete farm-scoped DB to prevent stale data exposure; keep default DB
  if (currentDbName !== 'myherder_db' && unsynced === 0) {
    try {
      await new Promise((resolve, reject) => {
        const req = indexedDB.deleteDatabase(currentDbName)
        req.onsuccess = resolve
        req.onerror = reject
        req.onblocked = resolve
      })
    } catch {
      // Best-effort — may fail if another tab holds the DB open
    }
  }
}

// ── Resilient Open ─────────────────────────────────────────────

const dbRecovered = ref(false)

async function openDb() {
  try {
    await db.open()
  } catch (err) {
    console.warn('[IndexedDB] Failed to open database, attempting recovery:', err.message)
    try {
      await db.delete()
    } catch {
      // delete can fail if db never opened — try native API
      await new Promise((resolve, reject) => {
        const req = indexedDB.deleteDatabase(currentDbName)
        req.onsuccess = resolve
        req.onerror = reject
        req.onblocked = resolve // proceed even if blocked
      })
    }
    db = createDb(currentDbName)
    await db.open()
    dbRecovered.value = true
    console.warn('[IndexedDB] Database recovered — local cache was reset')
  }
}

function clearRecoveredFlag() {
  dbRecovered.value = false
}

// ── Helpers ────────────────────────────────────────────────────

/** The deviceId read in progress, so callers at the same moment share it. */
let deviceIdLoad: { generation: number; promise: Promise<string> } | null = null

/**
 * Ensure a deviceId exists in syncMeta. Generates one on first use.
 * Returns the deviceId string.
 *
 * On a fresh device the first API request and the first sync pull both ask at once:
 * they share one read, and the read + write run in one read-write transaction (which
 * also covers a second tab), so the device never gets two ids.
 */
function ensureDeviceId(): Promise<string> {
  if (deviceIdLoad && deviceIdLoad.generation === dbGeneration) return deviceIdLoad.promise
  const promise = Promise.resolve().then(() =>
    db.transaction('rw', db.syncMeta, async () => {
      const entry = await db.syncMeta.get('deviceId')
      if (entry) return entry.value as string
      const deviceId = crypto.randomUUID()
      await db.syncMeta.put({ key: 'deviceId', value: deviceId })
      return deviceId
    })
  )
  const load = { generation: dbGeneration, promise }
  deviceIdLoad = load
  const clear = () => {
    if (deviceIdLoad === load) deviceIdLoad = null
  }
  promise.then(clear, clear)
  return promise
}

// ── Exports ────────────────────────────────────────────────────

// Use a proxy so all modules always reference the current `db` instance
// (in case it gets recreated during recovery)
const dbProxy = new Proxy({} as AppDb, {
  get(_, prop) {
    return db[prop]
  },
  set(_, prop, value) {
    db[prop] = value
    return true
  },
})

export default dbProxy
export {
  initDb,
  closeDb,
  ensureDeviceId,
  openDb,
  dbRecovered,
  clearRecoveredFlag,
  currentDbGeneration,
  APP_VERSION_KEY,
}
