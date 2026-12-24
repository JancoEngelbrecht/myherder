import { ref } from 'vue'
import { defineStore } from 'pinia'
import { v4 as uuidv4 } from 'uuid'
import api from '../services/api'
import db from '../db/indexedDB'
import { writeThrough } from '../services/offlineWrite'
import { cacheServerRows, connection, offlineWindowFrom } from '../services/syncManager'
import { readLocalFirst, sameFarmDb, watchQueued } from '../services/offlineRead'
import { useAuthStore } from './auth'
import { createChangeLog } from '../utils/changeLog'
import { addDays, farmDate } from '../utils/farmTime'
import { phoneFinishedPull } from '../utils/phoneRead'
import { DERIVED_SESSIONS } from '../utils/milkSession'

/** Why milk was taken out of the usable milk (server: TAKEN_OUT_REASONS). */
export const TAKEN_OUT_REASONS = ['calves', 'household', 'spoiled', 'other'] as const
export type TakenOutReason = (typeof TAKEN_OUT_REASONS)[number]

export interface TakenOutFields {
  litres: number
  reason: TakenOutReason
  note?: string | null
}

const ENTITY = 'milkTakenOut'
// The server's clock and the phone's may differ: a row saved this long after the read
// began is never taken for "deleted elsewhere"
const SNAPSHOT_MARGIN_MS = 5 * 60_000

/** A date as YYYY-MM-DD: SQLite answers with a full timestamp, MariaDB without. */
const day = (value: unknown) => String(value ?? '').slice(0, 10)
const normalise = (row: any) => ({ ...row, recording_date: day(row.recording_date) })
const sessionRank = (s: string) => DERIVED_SESSIONS.indexOf(s as any)
/** Newest first: later day, later session, added later. */
const newestFirst = (a: any, b: any) =>
  String(b.recording_date).localeCompare(String(a.recording_date)) ||
  sessionRank(b.session) - sessionRank(a.session) ||
  String(b.created_at).localeCompare(String(a.created_at)) ||
  String(b.id).localeCompare(String(a.id))
const KEPT_DAYS = 90
const byAdded = (a: any, b: any) =>
  String(a.created_at).localeCompare(String(b.created_at)) || String(a.id).localeCompare(b.id)

/**
 * Milk taken out of a session's usable milk (Phase 29 part B): bigger calves, household
 * use, spilled or spoiled, other. Not tied to a cow, several per session. The phone's
 * rows show at once (readLocalFirst); saves go through writeThrough, so without signal
 * they queue and nothing is lost.
 */
export const useMilkTakenOutStore = defineStore('milkTakenOut', () => {
  /** The rows of the session on screen, oldest first. */
  const rows = ref<any[]>([])
  /** Milk History's list: every entry of a date range, newest first (apart from `rows`). */
  const rangeRows = ref<any[]>([])
  let rangeSeq = 0
  // What this device deleted while a range was out: a late answer must not bring it back
  const changes = createChangeLog()
  let shown: { date: string; session: string } | null = null
  let seq = 0
  // Entries with a save or delete still out: a server answer read before it must not
  // put the old row back (nor take a new one away)
  const busy = new Set<string>()

  const isShown = (date: string, session: string) =>
    shown?.date === date && shown?.session === session

  async function localRows(date: string, session: string): Promise<any[]> {
    const list = await db.milkTakenOut.where('recording_date').equals(date).toArray()
    return list.filter((r) => r.session === session).sort(byAdded)
  }

  async function pulledOnce(): Promise<boolean> {
    try {
      return !!(await db.syncMeta.get('lastPullTimestamp'))?.value
    } catch {
      return false
    }
  }

  /**
   * The server's rows for a session or date range are complete: local rows in it that it
   * no longer has were deleted elsewhere, except rows with unsent changes and rows saved
   * since the read began.
   */
  async function removeVanishedIn(
    read: () => Promise<any[]>,
    serverIds: Set<string>,
    queued: Set<string>,
    startedAt: number
  ) {
    await db.transaction('rw', db.milkTakenOut, db.syncQueue, async () => {
      const gone = (await read()).filter(
        (r) =>
          !serverIds.has(r.id) &&
          !queued.has(r.id) &&
          !(Date.parse(r.updated_at) >= startedAt - SNAPSHOT_MARGIN_MS)
      )
      if (!gone.length) return
      const pending = new Set(
        (
          await db.syncQueue
            .where('id')
            .anyOf(gone.map((r) => r.id))
            .toArray()
        ).map((e) => e.id)
      )
      await db.milkTakenOut.bulkDelete(gone.filter((r) => !pending.has(r.id)).map((r) => r.id))
    })
  }

  /** Show one session: the phone's rows at once, the server's answer after (`force`: Retry). */
  async function load(date: string, session: string, opts: { force?: boolean } = {}) {
    const mine = ++seq
    const isLatest = () => mine === seq
    const sameDb = sameFarmDb()
    if (!isShown(date, session)) rows.value = []
    const startedAt = Date.now()
    let queuedNow: Awaited<ReturnType<typeof watchQueued>> | null = null
    await readLocalFirst<any[]>({
      isLatest,
      force: opts.force,
      local: async () => ((await pulledOnce()) ? localRows(date, session) : null),
      remote: async (config) => {
        queuedNow = await watchQueued(ENTITY)
        const { data } = await api.get('/milk-taken-out', { params: { date, session }, ...config })
        return data
      },
      apply: async (list, { fromCache }) => {
        let next = list
        if (!fromCache) {
          const queued = await queuedNow!()
          if (!isLatest() || !sameDb()) return
          const server = list.map(normalise).filter((r) => !busy.has(r.id))
          // Queue-safe: a row with unsent changes keeps the phone's version
          await cacheServerRows(ENTITY, server, { onlyNewer: true })
          await removeVanishedIn(
            () => localRows(date, session),
            new Set(server.map((r) => r.id)),
            new Set([...queued.ids, ...busy]),
            startedAt
          )
          next = await localRows(date, session)
        }
        if (!isLatest() || !sameDb()) return
        rows.value = next
        shown = { date, session }
      },
    }).catch((err) => {
      // The list is extra information on the milk screen: a refusal leaves it empty
      console.warn('[milkTakenOut] could not load', err)
    })
  }

  async function localRange(from: string, to: string, session?: string): Promise<any[]> {
    const list = await db.milkTakenOut
      .where('recording_date')
      .between(from, to, true, true)
      .toArray()
    return (session ? list.filter((r) => r.session === session) : list).sort(newestFirst)
  }

  /**
   * Milk History: every entry from `from` to `to` (empty = no limit, so the start of what
   * this device keeps, and today). Device first, like the milkings: before the first
   * download finished, or for dates older than the kept window, the server answers first.
   */
  async function loadRange(
    fromInput: string,
    toInput: string,
    opts: { session?: string; force?: boolean } = {}
  ) {
    const mine = ++rangeSeq
    const isLatest = () => mine === rangeSeq
    const sameDb = sameFarmDb()
    const startedAt = Date.now()
    const mark = changes.mark()
    const keptFrom = await offlineWindowFrom('milkTakenOut')
    const to = toInput || farmDate()
    const from = fromInput || keptFrom || addDays(farmDate(), -KEPT_DAYS)
    const session = opts.session || undefined
    const whole = await phoneFinishedPull()
    let queuedNow: Awaited<ReturnType<typeof watchQueued>> | null = null
    const outcome = await readLocalFirst<any[]>({
      isLatest,
      force: opts.force,
      tryServerWithoutLocal: true,
      // Dates before the kept window: online the server answers first; without signal the
      // device's rows (all it has for them) are better than no card
      local: async () =>
        !whole || (!!keptFrom && from < keptFrom && connection.value === 'online')
          ? null
          : localRange(from, to, session),
      remote: async (config) => {
        queuedNow = await watchQueued(ENTITY)
        const { data } = await api.get('/milk-taken-out', {
          params: { from, to, ...(session ? { session } : {}) },
          ...config,
        })
        return data
      },
      apply: async (list, { fromCache }) => {
        if (fromCache) {
          if (isLatest() && sameDb()) rangeRows.value = list
          return
        }
        const queued = await queuedNow!()
        if (!isLatest() || !sameDb()) return
        const removed = mark.removed()
        const server = list
          .map(normalise)
          .filter((r) => !busy.has(r.id) && !removed.has(r.id) && !queued.deleted.has(r.id))
        // Queue-safe; only rows inside the kept window are kept (older ones would be pruned)
        await cacheServerRows(
          ENTITY,
          server.filter((r) => !keptFrom || r.recording_date >= keptFrom),
          { onlyNewer: true }
        )
        await removeVanishedIn(
          () => localRange(from, to, session),
          new Set(list.map((r) => r.id)),
          new Set([...queued.ids, ...busy]),
          startedAt
        )
        const local = await localRange(from, to, session)
        if (!isLatest() || !sameDb()) return
        // The phone's version wins; older rows it does not keep come from the server alone
        const have = new Set(local.map((r) => r.id))
        rangeRows.value = [...local, ...server.filter((r) => !have.has(r.id))].sort(newestFirst)
      },
    }).catch((err) => {
      console.warn('[milkTakenOut] could not load the range', err)
      return null
    })
    // No answer and nothing on the device for these dates: never keep another range's rows
    if (isLatest() && sameDb() && (!outcome || outcome.source === 'none')) rangeRows.value = []
  }

  /** A sync changed the phone's rows: show them again (never touches a half-typed form). */
  async function refreshFromPhone() {
    if (!shown) return
    const { date, session } = shown
    const sameDb = sameFarmDb()
    const list = await localRows(date, session)
    if (sameDb() && isShown(date, session)) rows.value = list
  }

  async function showIfOnScreen(date: string, session: string) {
    if (isShown(date, session)) rows.value = await localRows(date, session)
  }

  /** Add an entry to the session it was typed for. Validation errors are thrown. */
  async function add(date: string, session: string, fields: TakenOutFields) {
    const auth = useAuthStore()
    const id = uuidv4()
    const now = new Date().toISOString()
    const data = {
      id,
      recording_date: date,
      session,
      litres: fields.litres,
      reason: fields.reason,
      note: fields.note?.trim() || null,
    }
    const local = {
      ...data,
      recorded_by: auth.user?.id ?? null,
      recorded_by_name: auth.user?.full_name ?? null,
      created_at: now,
      updated_at: now,
      // Made here, not yet answered by the server: its updated_at is this device's clock
      _local: true,
    }
    await db.milkTakenOut.put(local)
    await showIfOnScreen(date, session)
    busy.add(id)
    try {
      const { result } = await writeThrough<any>({
        entityType: ENTITY,
        action: 'create',
        id,
        data,
        request: async (config) => (await api.post('/milk-taken-out', data, config)).data,
      })
      if (result) await cacheServerRows(ENTITY, [normalise(result)])
    } catch (err) {
      // Refused (validation, permission): nothing was saved
      await db.milkTakenOut.delete(id)
      await showIfOnScreen(date, session)
      throw err
    } finally {
      busy.delete(id)
    }
    await showIfOnScreen(date, session)
  }

  /** Change litres, reason or note; only the changed fields are sent. */
  async function update(id: string, fields: Partial<TakenOutFields>) {
    const existing = await db.milkTakenOut.get(id)
    if (!existing) return
    const changes: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(fields)) {
      const v = key === 'note' ? (value as string | null)?.trim() || null : value
      if (v === undefined) continue
      // Litres come back from the server as text ("5.00")
      const same = key === 'litres' ? Number(v) === Number(existing.litres) : v === existing[key]
      if (!same) changes[key] = v
    }
    if (!Object.keys(changes).length) return
    await db.milkTakenOut.put({ ...existing, ...changes })
    await showIfOnScreen(existing.recording_date, existing.session)
    busy.add(id)
    try {
      const { result } = await writeThrough<any>({
        entityType: ENTITY,
        action: 'update',
        id,
        data: changes,
        // A row only this device has seen has no server version to clash with
        baseUpdatedAt: existing._local ? null : (existing.updated_at ?? null),
        request: async (config) => (await api.put(`/milk-taken-out/${id}`, changes, config)).data,
      })
      if (result) await cacheServerRows(ENTITY, [normalise(result)])
    } catch (err) {
      await db.milkTakenOut.put(existing)
      await showIfOnScreen(existing.recording_date, existing.session)
      throw err
    } finally {
      busy.delete(id)
    }
    await showIfOnScreen(existing.recording_date, existing.session)
  }

  /** Delete an entry (asked first with ConfirmDialog). An unsent add is simply dropped. */
  async function remove(id: string) {
    const existing = await db.milkTakenOut.get(id)
    // An older entry shown in Milk History may not be on the device at all
    const shownInRange = rangeRows.value.find((r) => r.id === id)
    const row = existing ?? shownInRange
    if (!row) return
    changes.remove(id)
    rangeRows.value = rangeRows.value.filter((r) => r.id !== id)
    if (existing) await db.milkTakenOut.delete(id)
    await showIfOnScreen(row.recording_date, row.session)
    busy.add(id)
    try {
      await writeThrough({
        entityType: ENTITY,
        action: 'delete',
        id,
        data: { id },
        request: async (config) => (await api.delete(`/milk-taken-out/${id}`, config)).data,
      })
    } catch (err) {
      changes.restore(id)
      if (existing) await db.milkTakenOut.put(existing)
      await showIfOnScreen(row.recording_date, row.session)
      // A refused delete puts the row back in Milk History too
      if (shownInRange && !rangeRows.value.some((r) => r.id === id)) {
        rangeRows.value = [...rangeRows.value, shownInRange].sort(newestFirst)
      }
      throw err
    } finally {
      busy.delete(id)
    }
  }

  return { rows, rangeRows, load, loadRange, refreshFromPhone, add, update, remove }
})
