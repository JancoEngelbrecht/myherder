// Custom service-worker logic injected into Workbox-generated SW
// Background Sync: when browser fires the 'sync' event, push pending changes

// Farm-scoped DB name — updated via postMessage from the main thread
let currentDbName = 'myherder_db'

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SET_DB_NAME' && event.data.dbName) {
    currentDbName = event.data.dbName
  }
})

// Claim all open tabs immediately when this SW activates (enables seamless updates)
self.addEventListener('activate', (event) => {
  event.waitUntil(clients.claim())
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

  const readTx = db.transaction(['syncMeta', 'auth'], 'readonly')
  const deviceId = (await idbGet(readTx.objectStore('syncMeta'), 'deviceId'))?.value
  const session = await idbGet(readTx.objectStore('auth'), 'session')
  if (!deviceId || !session?.token) return

  // Snapshot + mark in flight in one transaction so the app, if opened now,
  // neither merges new edits into these entries nor pushes them twice.
  const markTx = db.transaction('syncQueue', 'readwrite')
  const queue = markTx.objectStore('syncQueue')
  const batch = (await idbGetAll(queue))
    .filter((e) => e.attempts < MAX_ATTEMPTS && !isInFlight(e))
    .sort((x, y) => (x.createdAt < y.createdAt ? -1 : x.createdAt > y.createdAt ? 1 : 0))
    .slice(0, MAX_BATCH)
  if (!batch.length) return
  const stamp = new Date().toISOString()
  for (const e of batch) queue.put({ ...e, pushingSince: stamp })
  await idbDone(markTx)

  let results = null
  let failure = null
  try {
    const resp = await fetch('/api/sync/push', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.token}`,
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
    else failure = `Push failed (${resp.status})`
  } catch {
    // Network error — entries stay queued unchanged for the next sync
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
  batch.forEach((entry, i) => {
    const base = { ...entry }
    delete base.pushingSince
    const result = results?.[i]
    if (!result) {
      // No answer for this entry: release it; count a server error as an attempt
      store.put(failure ? { ...base, attempts: entry.attempts + 1, lastError: failure } : base)
      return
    }
    const tableName = tableFor(entry.entityType)
    const table = tables.includes(tableName) ? tx.objectStore(tableName) : null
    if (result.status === 'applied') {
      if (entry.action === 'delete') table?.delete(entry.id)
      else if (result.serverData) table?.put(result.serverData)
      store.delete(entry.autoId)
    } else if (result.status === 'conflict') {
      if (result.serverData) table?.put(result.serverData)
      store.delete(entry.autoId)
      if (hasConflicts && !alreadyApplied(entry.data, result.serverData)) {
        tx.objectStore('syncConflicts').add({
          entityType: entry.entityType,
          entityId: entry.id,
          action: entry.action,
          data: entry.data,
          serverData: result.serverData || null,
          error: result.error || null,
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
  })
  await idbDone(tx)
}

/** True when the server copy already holds every value this change sent. */
function alreadyApplied(data, serverData) {
  if (!serverData) return false
  return Object.entries(data || {}).every(
    ([key, value]) =>
      !(key in serverData) || JSON.stringify(serverData[key]) === JSON.stringify(value)
  )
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
