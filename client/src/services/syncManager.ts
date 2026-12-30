import { computed, ref } from 'vue'
import { v4 as uuidv4 } from 'uuid'
import axios from 'axios'
import db, { ensureDeviceId, openDb } from '../db/indexedDB'
import { farmDbName } from '../db/dbName'
import api from './api'
import { startStallGuard, type StallGuard } from './stallGuard'
import { saveMilkWithdrawals } from './milkWithdrawals'

// ── Reactive State ──────────────────────────────────────────────

/**
 * What the app may expect from the network:
 *   online  — requests get answers
 *   weak    — the device says it is connected, but a request timed out or got no
 *             answer (dropping signal, Wi-Fi without internet). Treated as offline.
 *   offline — the device has no network (navigator.onLine false)
 */
type Connection = 'online' | 'weak' | 'offline'

/** After a failed request the connection counts as weak at least this long. */
const WEAK_HOLD_MS = 120_000
/** A health probe slower than this counts as no answer. */
const PROBE_TIMEOUT_MS = 4000
/** Push carries a lot on a slow link: its own, longer timeout. */
const SYNC_TIMEOUT_MS = 60_000
/**
 * A pull gives up only when it stops making progress (Phase 31): a big first download on a
 * slow link keeps going while bytes arrive. First answer: the server building it plus the
 * link's latency. Stall: nothing new for this long after the last bytes. Total: stops an
 * endless trickle.
 */
const PULL_FIRST_ANSWER_MS = 60_000
const PULL_STALL_MS = 30_000
const PULL_TOTAL_MS = 20 * 60_000
/** A save that has no answer by then is kept on the phone (sync queue) instead. */
const WRITE_TIMEOUT_MS = 8000
const POLL_INTERVAL_MS = 30_000

/** localStorage: when the connection last went weak, so a reload keeps the hold. */
const WEAK_SINCE_KEY = 'weak_since'

/** A weak spell from before a reload that is still within its hold, else 0. */
function restoredWeakSince(): number {
  try {
    const at = Number(localStorage.getItem(WEAK_SINCE_KEY))
    return at && Date.now() - at < WEAK_HOLD_MS ? at : 0
  } catch {
    return 0
  }
}

let weakSince = restoredWeakSince()
const connection = ref<Connection>(
  navigator.onLine === false ? 'offline' : weakSince ? 'weak' : 'online'
)
/** Read-only for callers: only this module decides the connection state. */
const isOnline = computed(() => connection.value === 'online')
const pendingCount = ref(0)
const isSyncing = ref(false)
const lastSyncTime = ref(null)
// Goes up after a pull that changed animals, so screens holding the herd reload it
// (a pull runs every 30 s; most change nothing, and those must not cause reloads)
const animalsVersion = ref(0)
// Same for what the milk screen shows (milk records and treatments, whose withdrawals flag
// cows): goes up after a sync that pushed or pulled some, so the screen shows what the phone
// holds now (the surviving record of a clash, a withdrawal the server set)
const milkVersion = ref(0)
/** A push stored a milk record or treatment answer; the sync raises milkVersion once when it ends. */
let milkPushed = false
const MILK_SCREEN_TABLES = new Set(['milkRecords', 'treatments', 'milkTakenOut'])
const failedItems = ref([])
/** Offline changes the server kept its own version for (someone else edited the record). */
const conflicts = ref([])
/** Unsent changes made by another worker on this phone — only their login sends them. */
const waitingItems = ref([])
/**
 * The server refused this build as too old to sync (MIN_APP_VERSION, Phase 35 slice 4).
 * Unsent changes stay queued untouched; UpdateBanner starts the update. Cleared by the
 * next sync that gets through.
 */
const updateRequired = ref(false)

/** Queue entries at or above this many attempts are "failed" and wait for the user. */
const MAX_ATTEMPTS = 5

/** Sync entity type → IndexedDB table (legacy 'cows' queue items). */
const tableFor = (entityType: string) => (entityType === 'cows' ? 'animals' : entityType)

// An entry marked in flight longer than this was abandoned (app closed mid-push,
// service worker killed) and may be sent again. The service worker uses the same value.
const IN_FLIGHT_STALE_MS = 2 * 60_000
const isInFlight = (entry) =>
  !!entry.pushingSince && Date.now() - Date.parse(entry.pushingSince) < IN_FLIGHT_STALE_MS

/** Strip Vue proxies / Dates so IndexedDB and the API get plain JSON. */
const plain = (value: unknown) => (value == null ? value : JSON.parse(JSON.stringify(value)))

// ── Queue Operations ────────────────────────────────────────────

/**
 * Queue a change for /api/sync/push, compacting with unsent entries for the
 * same record so the server sees one coherent change:
 *   create + update → create (merged data)   update + update → merged patch
 *   create + delete → nothing (never reached the server)
 *   update + delete → delete
 * Entries already being pushed (pushingSince) are never merged into, and neither
 * are entries the server may already hold (`sent`: their request got no answer). A
 * later edit of such a record is queued as its own change, sent after it, and a
 * delete is always sent: dropping it would leave the record on the server.
 *
 * `data` for an update is a patch (only changed fields); `baseUpdatedAt` is the
 * server updated_at this edit was based on — the server reports a clash if the
 * record changed since.
 */
/** The logged-in user — queue entries are sent only under the login that made them. */
async function currentUser(): Promise<{ id: string; full_name?: string } | null> {
  return (await db.auth.get('session'))?.user ?? null
}

/** Entries without a user (queued before Phase 19.5) are sent by whoever is logged in. */
const isOwnEntry = (entry, userId) => !entry.userId || entry.userId === userId

interface QueueOptions {
  baseUpdatedAt?: string | null
  /** The REST request for this change was sent and got no answer: the server may have it. */
  sent?: boolean
  /**
   * delete only: the server copy is taken care of elsewhere (e.g. a batch delete), so
   * this record's queued changes are dropped even if the server may have them.
   */
  dropSent?: boolean
}

async function enqueue(entityType, action, id, data, options: QueueOptions = {}) {
  const user = await currentUser()
  await db.transaction('rw', db.syncQueue, () =>
    queueOne(user, entityType, action, id, data, options)
  )
  await fillLabels(entityType, [{ id, data }])
  await refreshPendingCount()
  requestBackgroundSync()
}

/**
 * Many changes of one kind in ONE transaction (all queued or none), with the same
 * folding rules as enqueue() and one count refresh: "treat a group" queues up to 500.
 */
async function enqueueMany(
  entityType,
  action,
  items: Array<{ id: string; data: Record<string, unknown>; baseUpdatedAt?: string | null }>,
  options: { sent?: boolean; dropSent?: boolean } = {}
) {
  if (!items.length) return
  const user = await currentUser()
  await db.transaction('rw', db.syncQueue, async () => {
    for (const item of items) {
      await queueOne(user, entityType, action, item.id, item.data, { ...item, ...options })
    }
  })
  await fillLabels(entityType, items)
  await refreshPendingCount()
  requestBackgroundSync()
}

/**
 * Tag number of the animal each change concerns, keyed by record id. Only for
 * display (a failed entry names its cow, even once the cow is gone), so any
 * read error just leaves the labels out. At most two reads: the records' local
 * rows (for changes that carry no animal_id) and the animals.
 */
async function labelsFor(
  entityType: string,
  items: Array<{ id: string; data?: Record<string, any> | null }>
): Promise<Map<string, string | null>> {
  const labels = new Map<string, string | null>()
  try {
    const tableName = tableFor(entityType)
    const isAnimal = tableName === 'animals'
    const known = (item) => (isAnimal ? item.data?.tag_number : item.data?.animal_id)
    const needRow = items.filter((item) => known(item) == null)
    const hasTable = db.tables.some((t) => t.name === tableName)
    const rows =
      needRow.length && hasTable
        ? await db.table(tableName).bulkGet(needRow.map((item) => item.id))
        : []
    const rowOf = new Map(needRow.map((item, i) => [item.id, rows[i]]))
    if (isAnimal) {
      for (const item of items) {
        labels.set(item.id, known(item) ?? rowOf.get(item.id)?.tag_number ?? null)
      }
      return labels
    }
    const animalOf = (item) => known(item) ?? rowOf.get(item.id)?.animal_id ?? null
    const animalIds = [...new Set(items.map(animalOf).filter(Boolean))] as string[]
    const animals = animalIds.length ? await db.animals.bulkGet(animalIds) : []
    const tagOf = new Map(animalIds.map((aid, i) => [aid, animals[i]?.tag_number ?? null]))
    for (const item of items) {
      const aid = animalOf(item)
      labels.set(item.id, aid ? (tagOf.get(aid) ?? null) : null)
    }
  } catch {
    labels.clear()
  }
  return labels
}

/**
 * Give freshly queued entries their label. Runs AFTER queueing, never before: reading
 * the record tables could wait for a pull chunk being written, and a change queued
 * late is a change a later chunk would overwrite. Entries that already have a label
 * keep it (the cow may be gone from the phone by now).
 */
async function fillLabels(
  entityType: string,
  items: Array<{ id: string; data?: Record<string, any> | null }>
) {
  const labels = await labelsFor(entityType, items)
  if (![...labels.values()].some(Boolean)) return
  try {
    await db.transaction('rw', db.syncQueue, async () => {
      for (const [id, label] of labels) {
        if (!label) continue
        await db.syncQueue
          .where({ entityType, id })
          .filter((e) => e.label == null)
          .modify({ label })
      }
    })
  } catch (e) {
    console.warn('[sync] queue labels not saved', e)
  }
}

/** Queue one change inside the caller's syncQueue transaction (see enqueue). */
async function queueOne(user, entityType, action, id, data, options: QueueOptions = {}) {
  const payload = plain(data) || {}
  // Only changes the server has surely not seen may be merged or dropped: not one
  // being sent, not one whose push was cut off (a reload mid-push), not one sent
  // without an answer
  const open = (await db.syncQueue.where({ entityType, id }).toArray()).filter(
    (e) => !e.pushingSince && (!e.sent || (action === 'delete' && options.dropSent))
  )
  const pendingCreate = open.find((e) => e.action === 'create')
  const pendingUpdate = open.find((e) => e.action === 'update')
  // An edit folds only into this worker's own waiting change, so it is
  // never sent under another worker's name
  const ownCreate = pendingCreate && isOwnEntry(pendingCreate, user?.id)
  const ownUpdate = pendingUpdate && isOwnEntry(pendingUpdate, user?.id)

  if (action === 'update' && (ownCreate || ownUpdate)) {
    const target = ownCreate ? pendingCreate : pendingUpdate
    await db.syncQueue.update(target.autoId, {
      data: { ...target.data, ...payload },
      attempts: 0,
      lastError: null,
    })
    return
  }
  if (action === 'delete' && pendingCreate) {
    await db.syncQueue.bulkDelete(open.map((e) => e.autoId))
    return
  }
  if (action === 'delete' && pendingUpdate) {
    await db.syncQueue.bulkDelete(open.filter((e) => e.action === 'update').map((e) => e.autoId))
  }
  await db.syncQueue.add({
    id,
    entityType,
    action,
    data: payload,
    baseUpdatedAt: action === 'update' ? (options.baseUpdatedAt ?? null) : null,
    userId: user?.id ?? null,
    userName: user?.full_name ?? null,
    createdAt: new Date().toISOString(),
    attempts: 0,
    lastError: null,
    label: null,
    ...(options.sent ? { sent: true } : {}),
  })
}

/** Whether this record still has unsent local changes (they must reach the server first). */
async function hasPending(entityType, id) {
  return (await db.syncQueue.where({ entityType, id }).count()) > 0
}

// ── Background Sync ──────────────────────────────────────────────

function requestBackgroundSync() {
  if ('serviceWorker' in navigator && 'SyncManager' in window) {
    navigator.serviceWorker.ready
      .then((reg) =>
        (
          reg as ServiceWorkerRegistration & { sync: { register(tag: string): Promise<void> } }
        ).sync.register('myherder-sync')
      )
      .catch(() => {
        // Background Sync not supported or denied — polling handles it
      })
  }
}

async function dequeue(autoId) {
  await db.syncQueue.delete(autoId)
}

async function getPending() {
  return db.syncQueue.orderBy('createdAt').toArray()
}

async function getPendingCount() {
  return db.syncQueue.count()
}

async function refreshPendingCount() {
  const me = (await currentUser())?.id
  waitingItems.value = (await db.syncQueue.toArray()).filter((e) => !isOwnEntry(e, me))
  pendingCount.value = await getPendingCount()
  failedItems.value = await db.syncQueue.where('attempts').aboveOrEqual(MAX_ATTEMPTS).toArray()
  conflicts.value = await db.syncConflicts.orderBy('at').reverse().toArray()
}

async function dismissConflict(autoId) {
  await db.syncConflicts.delete(autoId)
  await refreshPendingCount()
}

async function clearConflicts() {
  await db.syncConflicts.clear()
  await refreshPendingCount()
}

// ── Periodic Pull State ─────────────────────────────────────────

let lastPullMs = 0
const PULL_INTERVAL_MS = 5 * 60_000 // Pull every 5 minutes even with no pending items
/** What a pull of this build brings; a phone last synced by an older build lacks some of it. */
const PULL_FORMAT = 2 // 2: milk withdrawals, all medicines of a treatment
const PULL_FORMAT_KEY = 'pullFormat'
const OPEN_SYNC_DELAY_MS = 2000

// ── Which farm and login a sync works for ───────────────────────
// `db` always points at the farm that is open now. A sync that started for another farm
// or login must write nothing more: its answer would land in the wrong database.

/** Goes up at every logout, so a new login on the same farm is told apart too. */
let loginCount = 0
const openFarm = () => `${loginCount}|${db.name}`

/** The farm this sync worked for was left: its answer is thrown away. */
class FarmLeftError extends Error {
  constructor() {
    super('The farm was left while it synced')
    this.name = 'FarmLeftError'
  }
}

/** The sync running now: for which farm, how to stop its request, and its end. */
let running: { farm: string; controller: AbortController; ended: Promise<void> } | null = null

/** Marks a sync as running; call the returned function when it ended. */
function beginSync(): () => void {
  isSyncing.value = true
  let end: () => void
  const ended = new Promise<void>((resolve) => (end = resolve))
  running = { farm: openFarm(), controller: new AbortController(), ended }
  return () => {
    isSyncing.value = false
    running = null
    end()
  }
}

// ── Sync Operations ─────────────────────────────────────────────

/** True when the server copy already holds every value this change sent. */
function alreadyApplied(data, serverData) {
  if (!serverData) return false
  return Object.entries(data || {}).every(
    ([key, value]) =>
      !(key in serverData) || JSON.stringify(serverData[key]) === JSON.stringify(value)
  )
}

/**
 * Store the server's copy over the local row. Merged, not replaced: offline
 * rows carry display fields the bare server row lacks (e.g. a treatment's
 * medication_name / tag_number); the next pull refreshes them anyway.
 */
async function putServerRow(table, serverData) {
  const local = await table.get(serverData.id)
  await table.put(local ? { ...local, ...serverData } : serverData)
}

/**
 * Edits queued while this entry was in flight were based on the copy before
 * it. Move their clash base to the version the server just saved, so the
 * farmer's second edit is not rejected as a clash with their own first edit.
 */
async function rebasePending(entry, serverData) {
  if (!serverData?.updated_at) return
  await db.syncQueue
    .where({ entityType: entry.entityType, id: entry.id })
    .filter((e) => e.autoId !== entry.autoId && e.action === 'update')
    .modify({ baseUpdatedAt: serverData.updated_at })
}

/**
 * The row to store after the server answered an entry, when later changes of the same
 * record are still queued: the phone's row, the server's data, then the queued patches
 * in queue order (the farmer's newer values win). The server's updated_at is kept: it
 * is the clash base of those queued changes. Mirrored in public/sw-custom.js (swParity).
 */
function rowAfterPush(local, serverData, later) {
  const row = { ...local, ...serverData }
  for (const change of later) Object.assign(row, change.data)
  if (serverData?.updated_at) row.updated_at = serverData.updated_at
  return row
}

/** Queued changes of the same record saved after this entry, in queue order. */
async function laterChanges(entry) {
  return (await db.syncQueue.where({ entityType: entry.entityType, id: entry.id }).toArray())
    .filter((e) => e.autoId > entry.autoId)
    .sort((a, b) => a.autoId - b.autoId)
}

/**
 * A create that clashed with another record (the same cow and session recorded elsewhere):
 * later edits of it can never be saved, its id never exists on the server. Drop them, so they
 * don't end up as failed changes that hide the surviving record, and return what the farmer
 * had in the end, for the clash notice. Mirrored in public/sw-custom.js.
 */
async function dropEditsOfClashed(entry) {
  const edits = (await laterChanges(entry)).filter((e) => e.action === 'update')
  await db.syncQueue.bulkDelete(edits.map((e) => e.autoId))
  return Object.assign({}, entry.data, ...edits.map((e) => e.data))
}

/**
 * Store the server's row after an applied/conflicting push. With later changes still
 * queued, the phone's newer values stay on top of it; a queued delete keeps the row gone.
 */
async function storeAnswerRow(table, entry, serverData, replace: boolean) {
  // A clash that answers with another record (the same cow and session recorded elsewhere):
  // the later changes belong to my own record, not to that one
  const later = serverData.id === entry.id ? await laterChanges(entry) : []
  if (later.some((e) => e.action === 'delete')) return
  if (!later.length) {
    if (replace) await table.put(serverData)
    else await putServerRow(table, serverData)
    return
  }
  await table.put(rowAfterPush(await table.get(serverData.id), serverData, later))
}

async function applyResult(entry, result) {
  const table = db.table(tableFor(entry.entityType))
  if (MILK_SCREEN_TABLES.has(table.name) && result.status !== 'error') milkPushed = true
  // One transaction with the queue: a change queued at this moment is seen, never missed
  await db.transaction('rw', table, db.syncQueue, db.syncConflicts, async () => {
    if (result.status === 'applied') {
      if (entry.action === 'delete') await table.delete(entry.id)
      else if (result.serverData) await storeAnswerRow(table, entry, result.serverData, false)
      await dequeue(entry.autoId)
      await rebasePending(entry, result.serverData)
      return
    }
    if (result.status === 'conflict') {
      // A create that clashed with an existing record (e.g. the same cow/session/
      // day milk recorded on another phone) leaves its own local row behind
      let typed = entry.data
      if (entry.action === 'create' && result.serverData?.id !== entry.id) {
        await table.delete(entry.id)
        if (result.serverData?.id) typed = await dropEditsOfClashed(entry)
      }
      if (result.serverData) await storeAnswerRow(table, entry, result.serverData, true)
      await dequeue(entry.autoId)
      await rebasePending(entry, result.serverData)
      // A retry of a change the server already applied (e.g. a timed-out request)
      // is not a real clash — only record it when the farmer's values were not kept.
      if (!alreadyApplied(typed, result.serverData)) {
        await db.syncConflicts.add({
          entityType: entry.entityType,
          entityId: entry.id,
          action: entry.action,
          data: typed,
          serverData: result.serverData || null,
          error: result.error || null,
          code: result.code || null,
          at: new Date().toISOString(),
        })
      }
      return
    }
    // A create refused because the record was deleted, while this phone itself has a
    // delete for it queued (e.g. an undo tapped while the create was being sent):
    // nothing was lost, so drop the create quietly instead of reporting a failure
    if (entry.action === 'create' && result.code === 'DELETED') {
      const ownDelete = await db.syncQueue
        .where({ entityType: entry.entityType, id: entry.id })
        .filter((e) => e.action === 'delete')
        .count()
      if (ownDelete) {
        await table.delete(entry.id)
        await dequeue(entry.autoId)
        return
      }
    }
    // Permanent errors (validation, permission) go straight to the failed list
    // with their reason; only transient ones are retried automatically.
    await db.syncQueue.update(entry.autoId, {
      attempts: result.retryable === false ? MAX_ATTEMPTS : entry.attempts + 1,
      lastError: result.error || 'Unknown error',
      lastCode: result.code ?? null,
    })
  })
}

/**
 * Only a push the server rejected as malformed counts against the entries.
 * 401 (login expired), 429 (rate limit) and 5xx say nothing about the data.
 */
function isBatchFault(err) {
  const status = err?.response?.status
  return status === undefined || (status >= 400 && status < 500 && status !== 401 && status !== 429)
}

/**
 * The server refused this build as too old (429, code APP_UPDATE_REQUIRED): it answered,
 * so the connection is fine; the queue waits untouched until the update applies.
 * The push rate limiter's own 429 has no code and is not this.
 */
function isUpdateRequired(err): boolean {
  return err?.response?.status === 429 && err.response.data?.code === 'APP_UPDATE_REQUIRED'
}

function noteUpdateRequired() {
  updateRequired.value = true
  markOnline()
}

const PUSH_LIMIT = 100 // server limit per push
const MAX_PUSH_ROUNDS = 20

/**
 * Send the queue. A push carries one change per record and keeps the queue's order:
 * it stops before the second change of a record, which goes in the next round,
 * after the server answered the first one (rebasePending moves its base to the
 * version the server saved). So a change that was already on the server never
 * makes its follow-up look like a clash, and nothing overtakes a change it depends
 * on (a retyped milking's create never reaches the server before the delete of
 * the one it replaces).
 */
async function pushChanges() {
  const tried = new Set<number>()
  for (let round = 0; round < MAX_PUSH_ROUNDS; round++) {
    const { more } = await pushRound(tried)
    if (!more) return
  }
}

/** One push. `more`: it stopped early and got an answer, so another round may go now. */
async function pushRound(tried: Set<number>): Promise<{ more: boolean }> {
  const farm = openFarm()
  // This sync was stopped for another farm: no further round
  if (running?.controller.signal.aborted) throw new FarmLeftError()
  // Snapshot + mark in one transaction so enqueue() never merges into an entry
  // whose data is already on its way to the server.
  const me = (await currentUser())?.id
  const { batch, cut } = await db.transaction('rw', db.syncQueue, async () => {
    // Queue order = the order they were saved in (autoId), not the phone clock
    const eligible = (await db.syncQueue.toArray())
      // Failed entries wait for the farmer; other workers' entries are sent when
      // they log in again
      .filter((e) => e.attempts < MAX_ATTEMPTS && isOwnEntry(e, me))
    const picked = inOrderBatch(eligible, tried)
    const stamp = new Date().toISOString()
    for (const e of picked.batch) await db.syncQueue.update(e.autoId, { pushingSince: stamp })
    return picked
  })
  if (!batch.length) return { more: false }
  for (const e of batch) tried.add(e.autoId)
  let answered = false

  try {
    const deviceId = await ensureDeviceId()
    // The login (token) may already be the next farm's: never send this farm's changes with it
    if (openFarm() !== farm) throw new FarmLeftError()
    const { data: response } = await api.post(
      '/sync/push',
      {
        deviceId,
        changes: batch.map((entry) => ({
          id: entry.id,
          entityType: entry.entityType,
          action: entry.action,
          data: entry.data,
          baseUpdatedAt: entry.baseUpdatedAt ?? null,
        })),
      },
      { timeout: SYNC_TIMEOUT_MS, signal: running?.controller.signal }
    )
    // Results come back in the same order as the changes
    for (let i = 0; i < batch.length; i++) {
      // Queue numbers start at 1 in every farm: the rest would hit the other farm's entries
      if (openFarm() !== farm) break
      const result = response.results?.[i]
      if (result) await applyResult(batch[i], result)
    }
    answered = true
  } catch (err) {
    if (err instanceof FarmLeftError || openFarm() !== farm) {
      // Left the farm: its entries stay in its own queue, in flight, and are sent again later
      throw new FarmLeftError()
    } else if (axios.isCancel(err)) {
      // Stopped by the app: it may have reached the server, but says nothing about the signal
      await db.syncQueue
        .where('autoId')
        .anyOf(batch.map((e) => e.autoId))
        .modify({ sent: true })
      throw new FarmLeftError()
    } else if (isOfflineError(err)) {
      // No answer: the server may have applied them. Later edits must not fold in.
      await db.syncQueue
        .where('autoId')
        .anyOf(batch.map((e) => e.autoId))
        .modify({ sent: true })
      noteUnreachable()
    } else if (isUpdateRequired(err)) {
      // Too old to sync: keep them queued untouched, they go after the update
      noteUpdateRequired()
    } else if (!isBatchFault(err)) {
      // Not about these entries (expired login, rate limit, server down):
      // keep them queued untouched; the next sync retries
      console.warn('[sync] push deferred:', err.response?.status ?? err.message)
    } else {
      for (const entry of batch) {
        await db.syncQueue.update(entry.autoId, {
          attempts: entry.attempts + 1,
          lastError: err.message || 'Push failed',
        })
      }
    }
  } finally {
    if (openFarm() === farm) {
      await clearInFlight(batch.map((e) => e.autoId))
      await refreshPendingCount()
    }
  }
  return { more: answered && cut && openFarm() === farm }
}

/** Clear in-flight marks: of the given entries, or (no ids) every abandoned one. */
async function clearInFlight(autoIds?: number[]) {
  if (autoIds) {
    await db.syncQueue
      .where('autoId')
      .anyOf(autoIds)
      .modify((entry) => {
        delete entry.pushingSince
      })
    return
  }
  // A push abandoned mid-way (app closed) may have reached the server
  await db.syncQueue
    .filter((e) => !!e.pushingSince && !isInFlight(e))
    .modify((entry) => {
      delete entry.pushingSince
      entry.sent = true
    })
}

/**
 * The next push, in queue order: stops at the second change of a record or at the
 * server limit (`cut`: entries were left for another round). It also stops at an
 * entry another push (the service worker) is sending: nothing may overtake it, and
 * the next sync goes on from there. A change this sync already sent and the server
 * refused stays for the farmer to see; the rest of its record waits behind it while
 * other records go on (a refused change is not on the server, so nothing can clash
 * with it).
 */
function inOrderBatch(entries, tried: Set<number>) {
  const inBatch = new Set<string>()
  const refused = new Set<string>()
  const batch = []
  for (const entry of entries) {
    const key = `${entry.entityType}:${entry.id}`
    if (isInFlight(entry)) return { batch, cut: false }
    if (refused.has(key) || tried.has(entry.autoId)) {
      refused.add(key)
      continue
    }
    if (inBatch.has(key) || batch.length === PUSH_LIMIT) return { batch, cut: true }
    inBatch.add(key)
    batch.push(entry)
  }
  return { batch, cut: false }
}

const PULL_TABLES = [
  'animals',
  'medications',
  'treatments',
  'healthIssues',
  'milkRecords',
  'milkTakenOut',
  'breedingEvents',
  'breedTypes',
  'issueTypes',
  'breedingAlertMutes',
]

/**
 * Rows per IndexedDB transaction when storing a pull. Each chunk is its own
 * short transaction: one huge write blocks opening the DB, so a reload mid-sync
 * left the app blank for minutes (plans/sync-blank-reload-fix.md).
 */
const PULL_CHUNK_SIZE = 2000

type PullWindow = { column: string; from: string }

async function inChunks<T>(items: T[], write: (chunk: T[]) => Promise<unknown>) {
  for (let i = 0; i < items.length; i += PULL_CHUNK_SIZE) {
    await write(items.slice(i, i + PULL_CHUNK_SIZE))
  }
}

/** Of `ids`, those with unsent local changes. Call inside a transaction that includes syncQueue. */
async function pendingAmong(tableName: string, ids: string[]): Promise<Set<string>> {
  const entries = await db.syncQueue.where('id').anyOf(ids).toArray()
  return new Set(entries.filter((e) => tableFor(e.entityType) === tableName).map((e) => e.id))
}

/**
 * Store one chunk of server rows. The queue is checked in the same transaction,
 * so an edit made while the pull is being written is never overwritten.
 */
async function putChunk(tableName: string, rows: any[], onlyNewer = false) {
  const table = db.table(tableName)
  await db.transaction('rw', table, db.syncQueue, async () => {
    const pending = await pendingAmong(
      tableName,
      rows.map((r) => r.id)
    )
    let fresh = pending.size ? rows.filter((row) => !pending.has(row.id)) : rows
    if (onlyNewer && fresh.length) {
      // A row saved here while a screen's request was out is newer than its answer
      const local = await table.bulkGet(fresh.map((r) => r.id))
      fresh = fresh.filter((row, i) => !isNotNewer(row, local[i]))
    }
    if (fresh.length) await table.bulkPut(fresh)
  })
}

/**
 * The phone's row is newer than the server's (compared by updated_at). The same version
 * is not newer: the answer may carry joined fields (a detail's parent names) the phone lacks.
 */
function isNotNewer(serverRow, localRow): boolean {
  const have = Date.parse(localRow?.updated_at)
  const sent = Date.parse(serverRow?.updated_at)
  return !Number.isNaN(have) && !Number.isNaN(sent) && have > sent
}

/**
 * Delete one chunk of local rows, keeping any that have unsent changes by now.
 * `keep` (checked in the same transaction) spares rows that changed since they were picked.
 */
async function deleteChunk(tableName: string, ids: string[], keep?: (row: any) => boolean) {
  const table = db.table(tableName)
  await db.transaction('rw', table, db.syncQueue, async () => {
    const pending = await pendingAmong(tableName, ids)
    let gone = pending.size ? ids.filter((id) => !pending.has(id)) : ids
    if (keep && gone.length) {
      const rows = await table.bulkGet(gone)
      gone = gone.filter((_, i) => !(rows[i] && keep(rows[i])))
    }
    if (gone.length) await table.bulkDelete(gone)
  })
}

/**
 * Cache rows a screen read from the server, in queue-safe chunks so unsent
 * local edits are not replaced. Rows older than the pull window are pruned by
 * the next pull (old milk sessions are read-only offline anyway).
 */
async function cacheServerRows(
  tableName: string,
  rows: any[],
  options: { onlyNewer?: boolean } = {}
) {
  await inChunks(rows, (chunk) => putChunk(tableName, chunk, options.onlyNewer))
}

/**
 * Ids of `tableName` with unsent changes, and those among them with a queued delete.
 * A screen takes it before a read and again when the answer arrives: a change queued
 * or pushed in between means the answer is older than the phone.
 */
async function queuedChanges(
  tableName: string
): Promise<{ ids: Set<string>; deleted: Set<string> }> {
  const entries = (await db.syncQueue.toArray()).filter((e) => tableFor(e.entityType) === tableName)
  return {
    ids: new Set(entries.map((e) => e.id)),
    deleted: new Set(entries.filter((e) => e.action === 'delete').map((e) => e.id)),
  }
}

/** Start date (YYYY-MM-DD) of the history this phone keeps for a table, or null if unlimited. */
async function offlineWindowFrom(tableName: string): Promise<string | null> {
  return (await db.syncMeta.get('pullWindows'))?.value?.[tableName]?.from ?? null
}

/**
 * Remove local rows older than the pull window (milk history): the server only
 * sends recent rows, older history stays online-only. Runs on every pull, so
 * rows cached by history screens do not pile up again.
 */
async function pruneOutsideWindow(tableName: string, window: PullWindow, stay?: () => void) {
  const table = db.table(tableName)
  // Only an indexed column can be range-queried; anything else would fail every pull
  if (!table.schema.indexes.some((idx) => idx.name === window.column)) {
    console.warn(`[sync] pull window on unindexed ${tableName}.${window.column} — not pruned`)
    return
  }
  const ids = (await table.where(window.column).below(window.from).primaryKeys()) as string[]
  await inChunks(ids, (chunk) => {
    stay?.()
    return deleteChunk(tableName, chunk)
  })
}

/**
 * After a full pull, remove local rows the server no longer has (deleted
 * elsewhere while this phone was away) — except rows with unsent local changes.
 * Walks the table a page at a time so no read transaction stays open for long.
 */
async function reconcileTable(
  tableName: string,
  records: any[],
  snapshotAt: string,
  window?: PullWindow,
  /** Throws once the farm this pull is for was left (see pullChanges). */
  stay?: () => void
) {
  const table = db.table(tableName)
  const serverIds = new Set(records.map((r) => r.id))
  const snapshotMs = Date.parse(snapshotAt)
  const stale: string[] = []
  let lastId: string | undefined
  for (;;) {
    const page = await (
      lastId === undefined ? table.orderBy(':id') : table.where(':id').above(lastId)
    )
      .limit(PULL_CHUNK_SIZE)
      .toArray()
    if (!page.length) break
    lastId = page[page.length - 1].id
    for (const row of page) {
      if (serverIds.has(row.id)) continue
      // Older than the window: the server did not send it on purpose (pruneOutsideWindow decides)
      const windowValue = window && row[window.column]
      if (windowValue && String(windowValue) < window.from) continue
      // Saved online after the server took its snapshot — not deleted, just newer
      if (!(Date.parse(row.updated_at) >= snapshotMs)) stale.push(row.id)
    }
  }
  await inChunks(stale, (chunk) => {
    stay?.()
    return deleteChunk(tableName, chunk, (row) => Date.parse(row.updated_at) >= snapshotMs)
  })
  return stale.length
}

/**
 * Make a local table match a COMPLETE server list of it (never a filtered or
 * paged one): rows the server no longer has are removed, the rest cached. Rows
 * with unsent changes, or saved at/after `snapshotAt`, are left alone.
 * Used by screens that load a whole table over REST (the herd).
 * `skip`: ids the phone changed since the request started. The server listed them, so
 * they are not removed, but their rows are not written (the phone's copy is newer).
 * `onlyNewer`: a row saved on the phone while this writes is not overwritten.
 */
async function replaceFromServer(
  tableName: string,
  rows: any[],
  snapshotAt: string,
  options: { skip?: Set<string>; onlyNewer?: boolean } = {}
) {
  await reconcileTable(tableName, rows, snapshotAt)
  const { skip, onlyNewer } = options
  await cacheServerRows(tableName, skip ? rows.filter((r) => !skip.has(r.id)) : rows, {
    onlyNewer,
  })
}

/** syncMeta key: the next pull must be a full one (see requestFullPull). */
const FORCE_FULL_PULL_KEY = 'forceFullPull'

/**
 * Make the next pull a full one, which puts the server copy back over local rows
 * without unsent changes. Kept until a full pull succeeds, so it also works when
 * asked for offline. (lastPullTimestamp stays: clearing it would read as "never synced".)
 */
async function requestFullPull() {
  // A fresh token each time, so a full pull clears only the request it served
  await db.syncMeta.put({ key: FORCE_FULL_PULL_KEY, value: uuidv4() })
}

/** syncMeta key: tables an app update just added, asked for whole on the next pull. */
const FRESH_TABLES_KEY = 'freshTables'

async function pullChanges(fullPull = false) {
  const farm = openFarm()
  let guard: StallGuard | null = null
  /** Call right before each write, with nothing awaited in between. */
  const stay = () => {
    if (openFarm() !== farm) throw new FarmLeftError()
  }
  try {
    // windowed: this build prunes by the reported window (older builds get full history)
    const params: Record<string, unknown> = { windowed: 1 }
    // The request this pull serves: one made while it runs is kept for the next pull
    const fullRequest = (await db.syncMeta.get(FORCE_FULL_PULL_KEY))?.value ?? null
    if (fullPull || fullRequest) {
      params.full = 1
    } else {
      const meta = await db.syncMeta.get('lastPullTimestamp')
      if (meta?.value) {
        params.since = meta.value
      } else {
        params.full = 1
      }
    }

    // A full pull covers new tables too; an incremental one asks for them whole
    const freshTables: string[] = (await db.syncMeta.get(FRESH_TABLES_KEY))?.value ?? []
    if (!params.full && freshTables.length > 0) params.fresh = freshTables.join(',')

    // So the server logs this pull against the device (Phase 35). Unreadable: pull without it
    const deviceId = await Promise.resolve()
      .then(() => ensureDeviceId())
      .catch(() => null)
    if (typeof deviceId === 'string') params.deviceId = deviceId

    stay()
    const askedAt = Date.now()
    guard = startStallGuard({
      firstMs: PULL_FIRST_ANSWER_MS,
      stallMs: PULL_STALL_MS,
      totalMs: PULL_TOTAL_MS,
      parent: running?.controller.signal,
    })
    const { data } = await api.get('/sync/pull', {
      params,
      timeout: 0, // the guard decides when to give up
      signal: guard.signal,
      onDownloadProgress: guard.onProgress,
    })
    guard.done()
    stay()
    const isFull = !!params.full || data.fullPull === true

    // Saved before anything is pruned, so a pull that fails midway still leaves
    // screens knowing which dates the phone no longer holds. Only tables in this
    // response change: a pull without milk (worker without milk permission on a
    // shared phone) must not wipe the milk window the earlier prune relied on.
    const storedWindows = (await db.syncMeta.get('pullWindows'))?.value ?? {}
    const nextWindows = { ...storedWindows }
    for (const tableName of PULL_TABLES) {
      if (!Array.isArray(data[tableName])) continue
      if (data.windows?.[tableName]) nextWindows[tableName] = data.windows[tableName]
      else delete nextWindows[tableName]
    }
    stay()
    await db.syncMeta.put({ key: 'pullWindows', value: nextWindows })

    let animalsChanged = false
    let milkChanged = false
    for (const tableName of PULL_TABLES) {
      const records = data[tableName]
      // Entities the user may not read are omitted entirely — leave those tables alone
      if (!Array.isArray(records)) continue
      const window: PullWindow | undefined = data.windows?.[tableName]
      stay()
      if (window) await pruneOutsideWindow(tableName, window, stay)
      let removed = 0
      if (isFull) {
        stay()
        removed = await reconcileTable(
          tableName,
          records,
          data.syncedAt || new Date().toISOString(),
          window,
          stay
        )
      }
      await inChunks(records, (chunk) => {
        stay()
        return putChunk(tableName, chunk)
      })
      if (tableName === 'animals' && (records.length > 0 || removed > 0)) animalsChanged = true
      if (MILK_SCREEN_TABLES.has(tableName) && (records.length > 0 || removed > 0)) {
        milkChanged = true
      }
    }

    // Deletions made elsewhere since the last pull, per table and in chunks
    const deletedByTable = new Map<string, string[]>()
    for (const { entityType, id } of data.deleted || []) {
      const table = tableFor(entityType)
      if (!deletedByTable.has(table)) deletedByTable.set(table, [])
      deletedByTable.get(table).push(id)
    }
    const localTables = new Set(db.tables.map((t) => t.name))
    for (const [tableName, ids] of deletedByTable) {
      // Unknown entity types have no local table — skip them. Real write errors
      // propagate, so lastPullTimestamp is not advanced past unapplied deletions.
      if (!localTables.has(tableName)) continue
      await inChunks(ids, (chunk) => {
        stay()
        return db.table(tableName).bulkDelete(chunk)
      })
      if (tableName === 'animals') animalsChanged = true
      if (MILK_SCREEN_TABLES.has(tableName)) milkChanged = true
    }

    // Left out for a user who may not record milk: the kept list stays
    stay()
    if (Array.isArray(data.milkWithdrawals)) {
      if (await saveMilkWithdrawals(data.milkWithdrawals, askedAt)) milkChanged = true
    }

    const syncedAt = data.syncedAt || new Date().toISOString()
    stay()
    await db.syncMeta.put({ key: 'lastPullTimestamp', value: syncedAt })
    stay()
    await db.syncMeta.put({ key: PULL_FORMAT_KEY, value: PULL_FORMAT })
    stay()
    if (freshTables.length > 0) await db.syncMeta.delete(FRESH_TABLES_KEY)
    stay()
    if (isFull && fullRequest) {
      await db.transaction('rw', db.syncMeta, async () => {
        const current = (await db.syncMeta.get(FORCE_FULL_PULL_KEY))?.value
        if (current === fullRequest) await db.syncMeta.delete(FORCE_FULL_PULL_KEY)
      })
    }
    stay()
    lastSyncTime.value = syncedAt
    if (animalsChanged) animalsVersion.value++
    if (milkChanged) milkVersion.value++
  } catch (err) {
    // A farm switch cancels the request itself: that says nothing about the signal
    if (openFarm() !== farm) throw new FarmLeftError()
    // The guard gave up (nothing arrived): that is no answer, like a timeout
    if (guard?.stalled()) {
      noteUnreachable()
      throw Object.assign(new Error('The download stalled'), { code: 'ECONNABORTED' })
    }
    if (axios.isCancel(err)) throw new FarmLeftError()
    if (isUpdateRequired(err)) noteUpdateRequired()
    else if (isOfflineError(err)) noteUnreachable()
    throw err
  } finally {
    guard?.done()
  }
}

/**
 * Push, then pull. Always tries, whatever the connection state: this is also
 * "Sync now". A sync that gets through proves the connection is good again.
 * Automatic triggers go through autoSync(), which waits for a good connection.
 */
async function sync() {
  if (isSyncing.value) return
  const end = beginSync()

  try {
    const misses = unreachableCount
    await pushChanges()
    // The push got no answer: a pull on the same link would only wait another minute
    if (unreachableCount !== misses) return
    await pullChanges()
    markOnline()
    updateRequired.value = false
    lastPullMs = Date.now()
  } catch (err) {
    // Offline errors set the connection state inside push/pull.
    // Other failures (5xx, malformed response, IndexedDB quota) would otherwise
    // vanish — log them so they are visible in DevTools / frontend telemetry.
    if (!(err instanceof FarmLeftError) && !isOfflineError(err) && !isUpdateRequired(err)) {
      console.error('[sync] unexpected failure:', err)
    }
  } finally {
    end()
    if (milkPushed) {
      milkPushed = false
      milkVersion.value++
    }
    await refreshPendingCount()
  }
}

// ── Connectivity ────────────────────────────────────────────────

let holdTimer: ReturnType<typeof setTimeout> | null = null
let probing = false
/** Requests without an answer so far (sync compares it around a push). */
let unreachableCount = 0
/** Between init() and destroyListeners(): only then may timers probe or sync. */
let listening = false

function clearHoldTimer() {
  if (holdTimer) {
    clearTimeout(holdTimer)
    holdTimer = null
  }
}

/**
 * A request got no answer (timeout, dropped connection). The device's own
 * offline flag tells "offline" from "weak". Each failure restarts the weak hold,
 * so a dropping signal is not retried on every poll.
 */
function noteUnreachable() {
  unreachableCount++
  if (navigator.onLine === false) {
    connection.value = 'offline'
    clearHoldTimer()
    return
  }
  connection.value = 'weak'
  weakSince = Date.now()
  try {
    localStorage.setItem(WEAK_SINCE_KEY, String(weakSince))
  } catch {
    // storage full or blocked: the hold just doesn't survive a reload
  }
  scheduleRecheck(WEAK_HOLD_MS)
}

/** Check again the moment the hold ends, not up to a poll later. */
function scheduleRecheck(delayMs: number) {
  clearHoldTimer()
  // After logout nothing may probe or sync (no user, the farm DB is closed)
  if (!listening) return
  holdTimer = setTimeout(() => {
    holdTimer = null
    checkConnection()
  }, delayMs)
}

function markOnline() {
  connection.value = 'online'
  clearHoldTimer()
  try {
    localStorage.removeItem(WEAK_SINCE_KEY)
  } catch {
    // nothing kept
  }
}

async function probe(): Promise<boolean> {
  try {
    await api.get('/sync/health', { timeout: PROBE_TIMEOUT_MS })
    return true
  } catch {
    return false
  }
}

/**
 * Not online: two quick health answers in a row bring the connection back, and
 * then sync (one lucky answer on a dropping signal is not enough). While the weak
 * hold runs nothing is tried.
 */
async function checkConnection() {
  if (!listening || connection.value === 'online' || probing) return
  if (connection.value === 'weak' && Date.now() - weakSince < WEAK_HOLD_MS) return
  probing = true
  let ok = false
  try {
    ok = (await probe()) && (await probe())
  } finally {
    probing = false
  }
  if (!listening) return // logged out while probing
  if (!ok) {
    noteUnreachable()
    return
  }
  markOnline()
  await sync()
}

/** Automatic sync: only on a good connection (a weak one would just time out again). */
function autoSync() {
  if (isOnline.value) return sync()
}

const hasFarmDb = () => db.name !== farmDbName(null)

let openSyncTimer: ReturnType<typeof setTimeout> | null = null

/**
 * Sync soon after the app opens when the phone's data is old, or was last pulled by an
 * older build: the signal may be gone before the 5-minute poll, and the phone would go to
 * the milking shed without new withdrawals. Also when the first download never finished (the
 * app was closed or reloaded meanwhile). The short delay lets the login's own download
 * (initialSync), or the first screen, go first.
 */
function scheduleOpenSync() {
  clearOpenSync()
  openSyncTimer = setTimeout(async () => {
    openSyncTimer = null
    const last = (await db.syncMeta.get('lastPullTimestamp'))?.value
    if (!listening) return
    // Nothing downloaded yet; a super admin without a farm has nothing to download
    if (!last) {
      if (hasFarmDb()) await autoSync()
      return
    }
    const format = (await db.syncMeta.get(PULL_FORMAT_KEY))?.value ?? 1
    const old = !(Date.now() - Date.parse(last) < PULL_INTERVAL_MS)
    if (old || format < PULL_FORMAT) await autoSync()
  }, OPEN_SYNC_DELAY_MS)
}

function clearOpenSync() {
  if (openSyncTimer) clearTimeout(openSyncTimer)
  openSyncTimer = null
}

let pollIntervalId = null

function startPolling() {
  stopPolling()
  lastPullMs = Date.now()
  pollIntervalId = setInterval(async () => {
    if (!isOnline.value) {
      // Not online — only probe; checkConnection syncs once the link is good
      await checkConnection()
    } else if (pendingCount.value > 0) {
      // Online with pending items — push + pull
      await sync()
    } else if (Date.now() - lastPullMs >= PULL_INTERVAL_MS) {
      // Online, no pending items — periodic pull to catch server-side changes
      await sync()
    }
  }, POLL_INTERVAL_MS)
}

function stopPolling() {
  if (pollIntervalId) {
    clearInterval(pollIntervalId)
    pollIntervalId = null
  }
}

function handleOnline() {
  // Back from no network at all. Coming from weak, the hold decides (the device
  // was connected all along, so this event says nothing new about the signal).
  if (connection.value !== 'offline') return
  markOnline()
  sync()
}

function handleOffline() {
  connection.value = 'offline'
  clearHoldTimer()
}

const VISIBILITY_DEBOUNCE_MS = 30_000

function handleVisibilityChange() {
  if (document.visibilityState !== 'visible') return
  // Timers of a hidden app are slowed down: a weak hold may have ended meanwhile
  if (!isOnline.value) checkConnection()
  else if (Date.now() - lastPullMs >= VISIBILITY_DEBOUNCE_MS) autoSync()
}

// The service worker asks an open page to sync instead of pushing itself,
// so there is one push implementation and no double push.
function handleSwMessage(event) {
  if (event.data?.type === 'RUN_SYNC') autoSync()
}

declare module 'axios' {
  interface AxiosRequestConfig {
    /** Slow by nature (reports, exports): a timeout says nothing about the signal. */
    noConnectionCheck?: boolean
  }
}

// Every request without an answer (any screen, any store) marks the connection
// weak, so the next save is kept on the phone at once instead of waiting too.
let interceptorId: number | null = null

function watchRequests() {
  if (interceptorId !== null || !api.interceptors) return
  interceptorId = api.interceptors.response.use(undefined, (err) => {
    // A request the app cancelled itself says nothing about the signal
    const optedOut = (err as { config?: { noConnectionCheck?: boolean } })?.config
      ?.noConnectionCheck
    if (!axios.isCancel(err) && !optedOut && isOfflineError(err)) noteUnreachable()
    return Promise.reject(err)
  })
}

function initListeners() {
  listening = true
  // A weak spell from before a reload: recheck when its hold ends
  if (connection.value === 'weak') {
    scheduleRecheck(Math.max(0, WEAK_HOLD_MS - (Date.now() - weakSince)))
  }
  navigator.serviceWorker?.addEventListener('message', handleSwMessage)
  window.addEventListener('online', handleOnline)
  window.addEventListener('offline', handleOffline)
  document.addEventListener('visibilitychange', handleVisibilityChange)
  watchRequests()
  startPolling()
}

function destroyListeners() {
  listening = false
  loginCount++
  navigator.serviceWorker?.removeEventListener('message', handleSwMessage)
  window.removeEventListener('online', handleOnline)
  window.removeEventListener('offline', handleOffline)
  document.removeEventListener('visibilitychange', handleVisibilityChange)
  if (interceptorId !== null) {
    api.interceptors.response.eject(interceptorId)
    interceptorId = null
  }
  clearHoldTimer()
  clearOpenSync()
  stopPolling()
}

// ── Helpers ─────────────────────────────────────────────────────

function isOfflineError(err) {
  return (
    !navigator.onLine ||
    err?.code === 'ECONNABORTED' ||
    !err?.response ||
    isServerDown(err.response)
  )
}

/**
 * The web server answered because the app behind it is down (a deploy, a restart): a bare
 * 5xx page. The app's own errors always carry a JSON `error`, so those stay refusals.
 * Treated like no answer: a save is kept on the phone and sent once the server is back.
 * Mirrored in public/sw-custom.js.
 */
function isServerDown({ status, data }: { status?: number; data?: any }): boolean {
  if (!(status >= 500)) return false
  if (typeof data === 'string') return true
  return [502, 503, 504].includes(status) && !data?.error
}

// ── Initial Sync (called after login) ───────────────────────────

const initialSyncProgress = ref(null) // null = not syncing, string = current step

async function initialSync(forceFull = false) {
  if (isSyncing.value) {
    if (!running || running.farm === openFarm()) return
    // Still busy for the farm or login that was just left: stop it, this one needs its data
    running.controller.abort()
    await running.ended
    if (isSyncing.value) return
  }
  const end = beginSync()

  try {
    // The time of the farm open now, not of the one shown before it
    lastSyncTime.value = (await db.syncMeta.get('lastPullTimestamp'))?.value ?? null
    initialSyncProgress.value = 'pushing'
    const misses = unreachableCount
    await pushChanges()
    if (unreachableCount !== misses) {
      initialSyncProgress.value = null
      return
    }

    initialSyncProgress.value = 'pulling'
    await pullChanges(forceFull)

    markOnline()
    updateRequired.value = false
    initialSyncProgress.value = null
  } catch {
    // Offline — allow app to continue with cached data
    initialSyncProgress.value = null
  } finally {
    end()
    await refreshPendingCount()
  }
}

// ── Initialize ──────────────────────────────────────────────────

async function init() {
  await openDb()
  // A push interrupted by closing the app leaves in-flight marks behind
  await clearInFlight()
  await refreshPendingCount()
  const meta = await db.syncMeta.get('lastPullTimestamp')
  if (meta?.value) {
    lastSyncTime.value = meta.value
  }
  initListeners()
  scheduleOpenSync()
}

// ── Exports ─────────────────────────────────────────────────────

export {
  // Reactive state (readonly)
  connection,
  isOnline,
  pendingCount,
  isSyncing,
  lastSyncTime,
  animalsVersion,
  milkVersion,
  failedItems,
  conflicts,
  waitingItems,
  initialSyncProgress,
  updateRequired,

  // Queue operations
  enqueue,
  enqueueMany,
  hasPending,
  tableFor,
  requestFullPull,
  getPending,
  getPendingCount,
  dismissConflict,
  clearConflicts,
  MAX_ATTEMPTS,
  IN_FLIGHT_STALE_MS,
  isBatchFault,

  // Sync operations
  pushChanges,
  pullChanges,
  sync,
  initialSync,

  // Lifecycle
  init,
  destroyListeners,

  // Helpers
  isOfflineError,
  noteUnreachable,
  checkConnection,

  // Helpers for stores
  cacheServerRows,
  queuedChanges,
  replaceFromServer,
  rowAfterPush,
  offlineWindowFrom,

  // Constants
  WEAK_HOLD_MS,
  WRITE_TIMEOUT_MS,
  PULL_INTERVAL_MS,
  PULL_CHUNK_SIZE,
}
