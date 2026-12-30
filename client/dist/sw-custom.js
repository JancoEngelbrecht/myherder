// Custom service-worker logic injected into Workbox-generated SW
// Background Sync: when browser fires the 'sync' event, push pending changes

// Farm-scoped DB name — updated via postMessage from the main thread
let currentDbName = 'myherder_db'

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SET_DB_NAME' && event.data.dbName) {
    currentDbName = event.data.dbName
  }
})

// Take control of pages opened before the first install, so they work offline.
// No skipWaiting here: an update waits until the app sends SKIP_WAITING (farmer
// taps Update or leaves a form screen — see src/composables/useAppUpdate.ts).
self.addEventListener('activate', (event) => {
  event.waitUntil(clients.claim())
})

// One-time switch from the old auto-update builds. Those builds precached
// registerSW.js; prompt builds do not. If it is still cached, the worker being
// replaced is an old one whose pages have no Update banner, so take over now
// (old pages reload themselves, as they always did). On activate Workbox drops
// registerSW.js from the precache, so every later update waits for the banner.
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .match('registerSW.js', { ignoreSearch: true })
      .then((oldBuild) => (oldBuild ? self.skipWaiting() : undefined))
      .catch(() => {})
  )
})

self.addEventListener('sync', (event) => {
  if (event.tag === 'myherder-sync') {
    event.waitUntil(runBackgroundSync())
  }
})

// ── Background push ──────────────────────────────────────────────
// Mirrors pushChanges()/applyResult() in src/services/syncManager.ts — keep the
// rules in step. If the app is open it does the push itself (one implementation,
// no double push); this path only runs when every tab is closed.

const MAX_ATTEMPTS = 5 // syncManager MAX_ATTEMPTS
const IN_FLIGHT_STALE_MS = 2 * 60_000 // syncManager IN_FLIGHT_STALE_MS
const MAX_BATCH = 100 // server limit per push
const tableFor = (entityType) => (entityType === 'cows' ? 'animals' : entityType)
const isInFlight = (e) =>
  !!e.pushingSince && Date.now() - Date.parse(e.pushingSince) < IN_FLIGHT_STALE_MS

async function runBackgroundSync() {
  const windows = await clients.matchAll({ type: 'window' })
  if (windows.length) {
    windows[0].postMessage({ type: 'RUN_SYNC' })
    return
  }
  await pushPendingChanges()
}

async function pushPendingChanges() {
  // Open IndexedDB directly (Dexie is not available in SW context)
  const db = await idbOpen(currentDbName)
  try {
    await pushWith(db)
  } finally {
    db.close()
  }
}

async function pushWith(db) {
  const readTx = db.transaction(['syncMeta', 'auth'], 'readonly')
  const deviceId = (await idbGet(readTx.objectStore('syncMeta'), 'deviceId'))?.value
  // The app's build stamp, saved by the app on every DB open (X-App-Version: a server
  // with MIN_APP_VERSION set refuses pushes without it, with a 429 that keeps them queued)
  const appVersion = (await idbGet(readTx.objectStore('syncMeta'), 'appVersion'))?.value
  const session = await idbGet(readTx.objectStore('auth'), 'session')
  if (!deviceId || !session?.token) return

  // Snapshot + mark in flight in one transaction so the app, if opened now,
  // neither merges new edits into these entries nor pushes them twice.
  const markTx = db.transaction('syncQueue', 'readwrite')
  const queue = markTx.objectStore('syncQueue')
  const batch = inOrderBatch(
    (await idbGetAll(queue))
      // Only the logged-in worker's own entries (others wait for their login)
      .filter((e) => e.attempts < MAX_ATTEMPTS && (!e.userId || e.userId === session.user?.id))
      // Queue order = the order they were saved in (autoId), not the phone clock
      .sort((x, y) => x.autoId - y.autoId)
  )
  if (!batch.length) return
  const stamp = new Date().toISOString()
  for (const e of batch) queue.put({ ...e, pushingSince: stamp })
  await idbDone(markTx)

  let results = null
  let failure = null
  let noAnswer = false
  try {
    const resp = await fetch('/api/sync/push', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.token}`,
        ...(typeof appVersion === 'string' && appVersion ? { 'X-App-Version': appVersion } : {}),
      },
      body: JSON.stringify({
        deviceId,
        changes: batch.map((e) => ({
          id: e.id,
          entityType: e.entityType,
          action: e.action,
          data: e.data,
          baseUpdatedAt: e.baseUpdatedAt ?? null,
        })),
      }),
    })
    if (resp.ok) results = (await resp.json()).results || []
    // Only a push rejected as malformed counts against the entries; 401 (login
    // expired), 429 (rate limit) and 5xx leave them queued untouched
    else if (isBatchFault(resp.status)) failure = `Push failed (${resp.status})`
    // The server is down (a restart): like no answer
    else if (resp.status >= 500) noAnswer = await isServerDown(resp)
  } catch {
    // No answer: the server may have applied them. They stay queued, marked sent,
    // so later edits are never folded into them
    noAnswer = true
  }

  const tables = [...new Set(batch.map((e) => tableFor(e.entityType)))].filter((t) =>
    db.objectStoreNames.contains(t)
  )
  const hasConflicts = db.objectStoreNames.contains('syncConflicts')
  const tx = db.transaction(
    ['syncQueue', ...(hasConflicts ? ['syncConflicts'] : []), ...tables],
    'readwrite'
  )
  const store = tx.objectStore('syncQueue')
  const queued = await idbGetAll(store)
  for (const [i, entry] of batch.entries()) {
    const base = { ...entry }
    delete base.pushingSince
    const result = results?.[i]
    if (!result) {
      // No answer for this entry: release it; count a rejected push as an attempt
      if (failure) store.put({ ...base, attempts: entry.attempts + 1, lastError: failure })
      else store.put(noAnswer ? { ...base, sent: true } : base)
      continue
    }
    const tableName = tableFor(entry.entityType)
    const table = tables.includes(tableName) ? tx.objectStore(tableName) : null
    if (result.status === 'applied') {
      if (entry.action === 'delete') table?.delete(entry.id)
      else if (result.serverData && table) {
        const later = laterChanges(queued, entry)
        // Merge: offline rows carry display fields the bare server row lacks
        const local = await idbGet(table, result.serverData.id)
        if (later.some((e) => e.action === 'delete')) {
          // A later delete is queued: the row stays gone
        } else if (later.length) table.put(rowAfterPush(local, result.serverData, later))
        else table.put(local ? { ...local, ...result.serverData } : result.serverData)
      }
      store.delete(entry.autoId)
      rebasePending(store, queued, entry, result.serverData)
    } else if (result.status === 'conflict') {
      // A clashing create leaves its own local row behind — remove it
      let typed = entry.data
      if (entry.action === 'create' && result.serverData?.id !== entry.id) {
        table?.delete(entry.id)
        // Later edits of it can never be saved: drop them, keep their values for the notice
        // (mirrors dropEditsOfClashed() in syncManager.ts)
        if (result.serverData?.id) {
          const edits = laterChanges(queued, entry).filter((e) => e.action === 'update')
          for (const e of edits) store.delete(e.autoId)
          typed = Object.assign({}, entry.data, ...edits.map((e) => e.data))
        }
      }
      if (result.serverData && table) {
        // Another worker's record answered the clash: my later changes are not for it
        const later = result.serverData.id === entry.id ? laterChanges(queued, entry) : []
        if (later.some((e) => e.action === 'delete')) {
          // A later delete is queued: the row stays gone
        } else if (later.length) {
          table.put(
            rowAfterPush(await idbGet(table, result.serverData.id), result.serverData, later)
          )
        } else table.put(result.serverData)
      }
      store.delete(entry.autoId)
      // Another record answered: nothing of mine is left to rebase (a put would bring it back)
      if (result.serverData?.id === entry.id) rebasePending(store, queued, entry, result.serverData)
      if (hasConflicts && !alreadyApplied(typed, result.serverData)) {
        tx.objectStore('syncConflicts').add({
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
    } else {
      store.put({
        ...base,
        attempts: result.retryable === false ? MAX_ATTEMPTS : entry.attempts + 1,
        lastError: result.error || 'Unknown error',
      })
    }
  }
  await idbDone(tx)
}

/**
 * Mirrors inOrderBatch() in syncManager.ts: queue order, one change per record (stop
 * before a record's second change: it goes after the answer, on the server's
 * version), and stop at an entry another push is sending (nothing overtakes it).
 */
function inOrderBatch(entries) {
  const seen = new Set()
  const batch = []
  for (const entry of entries) {
    const key = `${entry.entityType}:${entry.id}`
    if (isInFlight(entry) || seen.has(key) || batch.length === MAX_BATCH) break
    seen.add(key)
    batch.push(entry)
  }
  return batch
}

/** Mirrors isServerDown() in syncManager.ts: a 5xx without the app's own JSON `error`. */
async function isServerDown(resp) {
  try {
    const data = JSON.parse(await resp.text())
    return [502, 503, 504].includes(resp.status) && !data?.error
  } catch {
    return true
  }
}

function isBatchFault(status) {
  return status >= 400 && status < 500 && status !== 401 && status !== 429
}

/** Queued changes of the same record saved after this entry, in queue order. */
function laterChanges(queued, entry) {
  return queued
    .filter(
      (e) => e.entityType === entry.entityType && e.id === entry.id && e.autoId > entry.autoId
    )
    .sort((a, b) => a.autoId - b.autoId)
}

/**
 * Mirrors rowAfterPush() in syncManager.ts: the phone's row, the server's data, then
 * the later queued patches on top; the server's updated_at stays (the clash base).
 */
function rowAfterPush(local, serverData, later) {
  const row = { ...local, ...serverData }
  for (const change of later) Object.assign(row, change.data)
  if (serverData?.updated_at) row.updated_at = serverData.updated_at
  return row
}

/** Later edits of the same record were based on the old copy — move their clash base. */
function rebasePending(store, queued, entry, serverData) {
  if (!serverData?.updated_at) return
  for (const e of queued) {
    if (
      e.autoId !== entry.autoId &&
      e.entityType === entry.entityType &&
      e.id === entry.id &&
      e.action === 'update'
    ) {
      store.put({ ...e, baseUpdatedAt: serverData.updated_at })
    }
  }
}

/** True when the server copy already holds every value this change sent. */
function alreadyApplied(data, serverData) {
  if (!serverData) return false
  return Object.entries(data || {}).every(
    ([key, value]) =>
      !(key in serverData) || JSON.stringify(serverData[key]) === JSON.stringify(value)
  )
}

// ── Push alerts (breeding) ───────────────────────────────────────
// A push ALWAYS ends in showNotification: browsers revoke a subscription whose
// pushes show nothing. Payload: { title, body, url, type, delivery_id, farm_id }.

const PUSH_ICON = '/icons/icon-192.png'
const PUSH_FALLBACK_URL = '/breed/notifications'

self.addEventListener('push', (event) => {
  event.waitUntil(showPushAlert(event))
})

async function showPushAlert(event) {
  let data = {}
  try {
    data = event.data ? event.data.json() : {}
  } catch {
    // Malformed payload: still show something
  }
  if (!data || typeof data !== 'object') data = {}
  await self.registration.showNotification(String(data.title || 'MyHerder'), {
    body: String(data.body || ''),
    icon: PUSH_ICON,
    badge: PUSH_ICON,
    // Same type = replaces the earlier alert instead of stacking
    tag: String(data.type || 'myherder-breeding'),
    renotify: true,
    data: { url: typeof data.url === 'string' ? data.url : PUSH_FALLBACK_URL },
  })
  if (data.delivery_id) await reportShown(data).catch(() => {})
}

// Tell the server this phone showed the alert. Best effort: no session, expired
// login or no network just means no receipt.
async function reportShown(data) {
  const session = await findSession(data.farm_id ? `myherder_db_${data.farm_id}` : null)
  if (!session) return
  await fetch('/api/push/shown', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
    body: JSON.stringify({ delivery_id: data.delivery_id }),
  })
}

// The farm database is named per farm and the worker may have restarted since it
// was told which one is open, so look for a stored login (preferred name first).
async function findSession(preferredName) {
  const names = []
  if (preferredName) names.push(preferredName)
  try {
    for (const info of (await indexedDB.databases?.()) || []) {
      if (info.name?.startsWith('myherder_db') && !names.includes(info.name)) names.push(info.name)
    }
  } catch {
    // databases() unsupported: preferred name only
  }
  for (const name of names) {
    let db
    try {
      db = await idbOpen(name)
      if (!db.objectStoreNames.contains('auth')) continue
      const session = await idbGet(
        db.transaction('auth', 'readonly').objectStore('auth'),
        'session'
      )
      if (session?.token) return session
    } catch {
      // Try the next database
    } finally {
      db?.close()
    }
  }
  return null
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const url = event.notification.data?.url || PUSH_FALLBACK_URL
  event.waitUntil(openAlertPage(url))
})

async function openAlertPage(url) {
  const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true })
  for (const win of windows) {
    if ('focus' in win) {
      await win.focus()
      // Never win.navigate(): that reloads the page and would wipe a form being
      // typed. The app decides (src/composables/usePushNavigation.ts).
      win.postMessage({ type: 'NAVIGATE', url })
      return
    }
  }
  await clients.openWindow(url)
}

// The browser replaced this phone's subscription: register the new one so alerts
// keep coming without the user opening the app.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(resubscribePush(event.oldSubscription))
})

async function resubscribePush(oldSubscription) {
  const options = oldSubscription?.options
  if (!options?.applicationServerKey) return
  // Only the user who turned alerts on here may get the new subscription, and
  // only when that user's login can be found. Otherwise skip: the app registers
  // the new subscription the next time its owner opens it.
  const session = await findOwnerSession()
  if (!session) return
  const subscription = await self.registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: options.applicationServerKey,
  })
  const json = subscription.toJSON()
  await fetch('/api/push/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
    body: JSON.stringify({ endpoint: json.endpoint, keys: json.keys }),
  })
}

// The login of the user who turned alerts on for this phone: the app records that
// user in syncMeta ('pushOwner') of the same farm database as the login.
async function findOwnerSession() {
  let infos = []
  try {
    infos = (await indexedDB.databases?.()) || []
  } catch {
    return null
  }
  for (const info of infos) {
    if (!info.name?.startsWith('myherder_db')) continue
    let db
    try {
      db = await idbOpen(info.name)
      if (!db.objectStoreNames.contains('auth') || !db.objectStoreNames.contains('syncMeta'))
        continue
      const tx = db.transaction(['auth', 'syncMeta'], 'readonly')
      const session = await idbGet(tx.objectStore('auth'), 'session')
      const owner = await idbGet(tx.objectStore('syncMeta'), 'pushOwner')
      if (session?.token && owner?.value && session.user?.id === owner.value) return session
    } catch {
      // Try the next database
    } finally {
      db?.close()
    }
  }
  return null
}

// ── IDB helpers (Promise wrappers) ───────────────────────────────

function idbOpen(name) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function idbDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}

function idbGetAll(store) {
  return new Promise((resolve, reject) => {
    const req = store.getAll()
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function idbGet(store, key) {
  return new Promise((resolve, reject) => {
    const req = store.get(key)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}
