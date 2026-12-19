// ── Phone-first reads of one animal's rows, or one row ───────────
//
// Health issues and treatments are read the same two ways: all rows of one animal (a
// complete answer) and a single row (a detail screen). Both show the phone's copy at once
// and let the server's answer follow quietly (services/offlineRead.ts). What this phone
// changed while the request was out is never put back by that answer: the caller's change
// log (utils/changeLog.ts) and the unsent queue say which rows those are.
import db from '../db/indexedDB'
import { cacheServerRows } from './syncManager'
import { readLocalFirst, sameFarmDb, watchQueued, type ReadOutcome } from './offlineRead'
import { mergeHerd } from '../utils/localFirstMerge'
import { phoneFinishedPull } from '../utils/phoneRead'
import type { createChangeLog } from '../utils/changeLog'

type ChangeLog = ReturnType<typeof createChangeLog>

/** The server's clock and the phone's may differ: a row saved this much after the request began is kept. */
const SNAPSHOT_MARGIN_MS = 5 * 60_000

type Table = 'healthIssues' | 'treatments'

const SKIPPED: ReadOutcome = {
  source: 'none',
  skipped: true,
  error: null,
  noAnswer: false,
  stale: false,
}

/**
 * Remove this animal's local rows the server no longer lists (deleted elsewhere), except
 * rows with unsent changes, rows this phone touched since the request started, and rows
 * saved after it started. Only for a complete answer, never a filtered or paged one.
 */
async function removeVanishedRows(
  table: Table,
  animalId: string,
  serverIds: Set<string>,
  { skip, startedAt }: { skip: Set<string>; startedAt: number }
) {
  await db.transaction('rw', db.table(table), db.syncQueue, async () => {
    const rows = await db.table(table).where('animal_id').equals(animalId).toArray()
    const gone = rows.filter(
      (r) => !serverIds.has(r.id) && !skip.has(r.id) && !(Date.parse(r.updated_at) >= startedAt)
    )
    if (!gone.length) return
    const queued = new Set(
      (
        await db.syncQueue
          .where('id')
          .anyOf(gone.map((r) => r.id))
          .toArray()
      ).map((e) => e.id)
    )
    await db.table(table).bulkDelete(gone.filter((r) => !queued.has(r.id)).map((r) => r.id))
  })
}

export interface AnimalRowsRead {
  table: Table
  animalId: string
  /** False: the server would refuse this user; nothing is read, asked or shown. */
  allowed: boolean
  log: ChangeLog
  isLatest: () => boolean
  /** This animal's rows on screen now. */
  shown: () => any[]
  show: (rows: any[]) => void
  /** Called the first time something is on screen. */
  onShown: () => void
  /** Joined names for rows the phone holds without them (copies, display only). */
  fill: (rows: any[]) => Promise<any[]>
  remote: (config: { timeout: number }) => Promise<any[]>
  sort: (a: any, b: any) => number
}

/** All rows of one animal: the phone's first, then the server's complete answer. */
export async function readAnimalRows(o: AnimalRowsRead) {
  const sameDb = sameFarmDb()
  if (!o.allowed) {
    o.show([])
    return { outcome: SKIPPED, whole: true }
  }
  const mark = o.log.mark()
  const startedAt = Date.now() - SNAPSHOT_MARGIN_MS
  const whole = await phoneFinishedPull()
  let queuedNow: Awaited<ReturnType<typeof watchQueued>> | null = null

  async function applyServer(rows: any[]) {
    const queued = await queuedNow!()
    const protectedIds = new Set([...queued.ids, ...mark.touched()])
    const removedIds = new Set([...queued.deleted, ...mark.removed()])
    const skip = new Set([...protectedIds, ...removedIds])
    // Best-effort: a caching failure must not hide what the server sent
    await cacheServerRows(
      o.table,
      rows.filter((r) => !skip.has(r.id)),
      { onlyNewer: true }
    )
      .then(() =>
        removeVanishedRows(o.table, o.animalId, new Set(rows.map((r) => r.id)), { skip, startedAt })
      )
      .catch((e) => console.warn(`[${o.table}] offline cache failed`, e))
    if (!o.isLatest() || !sameDb()) return

    // Rows this phone changed or made: its own version, read fresh from the database
    const current = o.shown()
    const wanted = new Set(
      [...rows, ...current].map((r) => r.id).filter((id) => protectedIds.has(id))
    )
    for (const id of mark.touched()) wanted.add(id)
    for (const id of removedIds) wanted.delete(id)
    const fresh = wanted.size
      ? await o.fill((await db.table(o.table).bulkGet([...wanted])).filter(Boolean))
      : []
    if (!o.isLatest() || !sameDb()) return
    const freshIds = new Set(fresh.map((r) => r.id))
    const { rows: merged, phoneOnly } = mergeHerd({
      server: rows,
      current: [...current.filter((r) => !freshIds.has(r.id)), ...fresh],
      protectedIds,
      removedIds,
    })
    o.show([...phoneOnly, ...merged].sort(o.sort))
    o.onShown()
  }

  const outcome = await readLocalFirst<any[]>({
    isLatest: o.isLatest,
    tryServerWithoutLocal: true,
    local: async () => {
      const rows = await db.table(o.table).where('animal_id').equals(o.animalId).toArray()
      // A phone that never finished downloading can't say "none": wait for the server
      if (!whole && !rows.length) return null
      return o.fill(rows)
    },
    remote: async (config) => {
      queuedNow = await watchQueued(o.table)
      return o.remote(config)
    },
    apply: async (rows, { fromCache }) => {
      if (!fromCache) return applyServer(rows)
      o.show([...rows].sort(o.sort))
      o.onShown()
    },
  })
  return { outcome, whole }
}

export interface OneRowRead {
  table: Table
  id: string
  allowed: boolean
  log: ChangeLog
  isLatest: () => boolean
  /** The phone's row with names filled in; null when it can't be shown (animal gone). */
  fill: (row: any) => Promise<any | null>
  remote: (config: { timeout: number }) => Promise<any>
  /** Called with the row each time a better version is on screen. */
  show: (row: any) => void
}

/** One row: the phone's copy at once, the server's answer after unless this phone changed it. */
export async function readOneRow(o: OneRowRead) {
  const sameDb = sameFarmDb()
  if (!o.allowed) return { outcome: SKIPPED, whole: true }
  const mark = o.log.mark()
  const whole = await phoneFinishedPull()
  let queuedNow: Awaited<ReturnType<typeof watchQueued>> | null = null

  const outcome = await readLocalFirst<any>({
    isLatest: o.isLatest,
    tryServerWithoutLocal: true,
    local: async () => {
      const row = await db.table(o.table).get(o.id)
      return row ? o.fill(row) : null
    },
    remote: async (config) => {
      queuedNow = await watchQueued(o.table)
      return o.remote(config)
    },
    apply: async (row, { fromCache }) => {
      if (fromCache) return o.show(row)
      const queued = await queuedNow!()
      // Changed or deleted here since: the phone's version is the newer one
      if (queued.ids.has(o.id) || mark.touched().has(o.id) || mark.removed().has(o.id)) return
      await cacheServerRows(o.table, [row], { onlyNewer: true }).catch((e) =>
        console.warn(`[${o.table}] offline cache failed`, e)
      )
      if (!o.isLatest() || !sameDb()) return
      const filled = await o.fill(row)
      if (filled && o.isLatest() && sameDb()) o.show(filled)
    },
  })
  return { outcome, whole }
}
