/**
 * Milk History read from the milk records kept on this phone, with the rules of
 * `GET /api/milk-records` (server/routes/milkRecords.ts): same filters (date range, session,
 * animal, recorder, discarded, search on tag, name, recorder name and sample number), same order
 * (recording_date, then id, newest first) and the same total. The server's join leaves out
 * animals that are deleted, so does this once the phone holds the whole herd.
 *
 * The rows are read through the `recording_date` index with one cursor: only the asked page is
 * kept in memory, the rest is counted on the way (a farm keeps ~9000 milkings on the phone).
 * Rows come back as copies with tag, animal name and recorder filled in (a pulled row has none):
 * for display, never written back.
 */
import db from '../db/indexedDB'
import { useAuthStore } from '../stores/auth'
import { phoneFinishedPull } from './phoneRead'

/** Same limit as the server (server/helpers/constants.ts). */
const MAX_SEARCH_LENGTH = 100
const RECORDERS_KEY = 'milkRecorders'

export interface MilkHistoryQuery {
  from?: string
  to?: string
  session?: string
  animalId?: string
  recordedBy?: string
  search?: string
  discarded?: boolean
  page: number
  limit: number
}

export interface MilkHistoryPage {
  rows: any[]
  /** Matching records before paging (the server's `total`). */
  total: number
}

interface QueuedCreate {
  userId: string | null
  userName: string | null
  /** A request went out without an answer: the server may already hold it. */
  sent: boolean
}

/** What the phone knows about names and the herd; read once per screen read. */
interface MilkHistoryContext {
  animals: Map<string, any>
  /** The phone holds the whole herd, so a row of an animal it lacks belongs to a deleted one. */
  herdKnown: boolean
  recorderNames: Record<string, string>
  queuedCreates: Map<string, QueuedCreate>
}

export async function loadMilkHistoryContext(): Promise<MilkHistoryContext> {
  const [animals, herdKnown, names, queued] = await Promise.all([
    db.animals.toArray(),
    phoneFinishedPull(),
    db.syncMeta.get(RECORDERS_KEY),
    db.syncQueue.where('entityType').equals('milkRecords').toArray(),
  ])
  const queuedCreates = new Map<string, QueuedCreate>()
  for (const e of queued) {
    if (e.action === 'create') {
      queuedCreates.set(e.id, {
        userId: e.userId ?? null,
        userName: e.userName ?? null,
        sent: !!e.sent,
      })
    }
  }
  const me = useAuthStore().user
  return {
    animals: new Map(animals.map((a: any) => [a.id, a])),
    herdKnown,
    // Who this phone's user is, plus names seen on earlier server answers
    recorderNames: {
      ...(names?.value ?? {}),
      ...(me?.id && me.full_name ? { [me.id]: me.full_name } : {}),
    },
    queuedCreates,
  }
}

/** Remember who recorded what, so a pulled row (no names) can say it later. */
export async function rememberRecorders(
  rows: Array<{ recorded_by?: string; recorded_by_name?: string }>
) {
  const known: Record<string, string> = (await db.syncMeta.get(RECORDERS_KEY))?.value ?? {}
  let changed = false
  for (const r of rows) {
    if (r.recorded_by && r.recorded_by_name && known[r.recorded_by] !== r.recorded_by_name) {
      known[r.recorded_by] = r.recorded_by_name
      changed = true
    }
  }
  if (changed) await db.syncMeta.put({ key: RECORDERS_KEY, value: known })
}

/** The recorders the phone can name, for the dropdown without signal. */
export function knownRecorders(ctx: MilkHistoryContext) {
  return Object.entries(ctx.recorderNames)
    .map(([id, full_name]) => ({ id, full_name }))
    .sort((a, b) => a.full_name.localeCompare(b.full_name))
}

/** A copy of the record with tag, animal name and recorder filled in; null when the server would leave it out. */
function shapeMilkRow(raw: any, ctx: MilkHistoryContext): any | null {
  const animal = ctx.animals.get(raw.animal_id)
  if (animal?.deleted_at || (!animal && ctx.herdKnown)) return null
  const queued = ctx.queuedCreates.get(raw.id)
  const recordedBy = raw.recorded_by || queued?.userId || undefined
  return {
    ...raw,
    tag_number: animal?.tag_number ?? raw.tag_number,
    animal_name: animal ? animal.name : raw.animal_name,
    recorded_by: recordedBy,
    recorded_by_name:
      raw.recorded_by_name ||
      (recordedBy ? ctx.recorderNames[recordedBy] : undefined) ||
      queued?.userName ||
      undefined,
    // The phone does not have this animal (yet): the screen says "Unknown cow"
    animal_unknown: !animal && !raw.tag_number,
  }
}

/** SQL LIKE '%term%' (case-insensitive, % and _ are wildcards) as the server runs it. */
function likeMatcher(term: string): RegExp {
  const body = [...term.slice(0, MAX_SEARCH_LENGTH)]
    .map((ch) =>
      ch === '%' ? '.*' : ch === '_' ? '.' : ch.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')
    )
    .join('')
  return new RegExp(body, 'is')
}

/** A shaped row against the screen's filters. */
function matchesMilkFilters(row: any, q: MilkHistoryQuery): boolean {
  const day = String(row.recording_date ?? '').slice(0, 10)
  if (q.from && day < q.from) return false
  if (q.to && day > q.to) return false
  if (q.session && row.session !== q.session) return false
  if (q.animalId && row.animal_id !== q.animalId) return false
  if (q.recordedBy && row.recorded_by !== q.recordedBy) return false
  if (q.discarded != null && !!row.milk_discarded !== q.discarded) return false
  if (q.search) {
    const like = likeMatcher(q.search)
    return [row.tag_number, row.animal_name, row.recorded_by_name, row.sample_number].some(
      (v) => v != null && like.test(String(v))
    )
  }
  return true
}

/** The server's order: newest date first, the id breaks ties the same way. */
function compareMilkNewestFirst(a: any, b: any): number {
  if (a.recording_date !== b.recording_date) return a.recording_date < b.recording_date ? 1 : -1
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0
}

/** Records read per step when every row has to be looked at (a search, a session...). */
const SCAN_CHUNK = 500

/**
 * One page of the phone's records plus the count of all that match. Without a row filter the
 * date range is counted by the index and only the page is read. Otherwise the range is walked
 * in chunks: a cursor stepping row by row is far slower on a phone than reading a few
 * hundred at a time, and a chunk is dropped as soon as it is looked at.
 */
export async function readMilkHistoryPage(
  q: MilkHistoryQuery,
  ctx: MilkHistoryContext
): Promise<MilkHistoryPage> {
  // A date key may carry a time part: the upper bound leaves room for it
  const upper = q.to ? `${q.to}\uffff` : '\uffff'
  // Reversed index order is date descending and, within a date, id descending
  const range = () =>
    db.milkRecords
      .where('recording_date')
      .between(q.from || '', upper, true, true)
      .reverse()
  const start = (q.page - 1) * q.limit

  const rowFilter = q.session || q.animalId || q.recordedBy || q.discarded != null || q.search
  if (!rowFilter && (await everyAnimalCounts(ctx))) {
    const [total, raw] = await Promise.all([
      range().count(),
      range().offset(start).limit(q.limit).toArray(),
    ])
    return { rows: raw.map((r) => shapeMilkRow(r, ctx)).filter(Boolean), total }
  }

  const rows: any[] = []
  let total = 0
  for (let at = 0; ; at += SCAN_CHUNK) {
    const chunk = await range().offset(at).limit(SCAN_CHUNK).toArray()
    for (const raw of chunk) {
      const row = shapeMilkRow(raw, ctx)
      if (!row || !matchesMilkFilters(row, q)) continue
      if (total >= start && total < start + q.limit) rows.push(row)
      total++
    }
    if (chunk.length < SCAN_CHUNK) break
  }
  return { rows, total }
}

/** True when no record belongs to an animal the server would leave out (so the index count is exact). */
async function everyAnimalCounts(ctx: MilkHistoryContext): Promise<boolean> {
  if (!ctx.herdKnown) return true
  const used = (await db.milkRecords.orderBy('animal_id').uniqueKeys()) as string[]
  return used.every((id) => {
    const animal = ctx.animals.get(id)
    return animal && !animal.deleted_at
  })
}

interface MergeInput {
  server: MilkHistoryPage
  query: MilkHistoryQuery
  ctx: MilkHistoryContext
  /** Ids with unsent changes now or when the request went out, and those with an unsent delete. */
  queued: { ids: Set<string>; deleted: Set<string> }
  /** Ids this screen deleted while the request was out. */
  removed: Set<string>
}

/**
 * The server's page plus what this phone did that the answer cannot know: deleted rows are
 * gone, edited rows are the phone's version, records not sent yet are listed where they
 * fit in the server's order, and the total follows.
 */
export async function mergeServerMilkPage(input: MergeInput): Promise<MilkHistoryPage> {
  const { server, query, ctx, queued, removed } = input
  const gone = new Set([...queued.deleted, ...removed])
  let total = server.total
  let rows: any[] = []
  const edited = server.rows.filter((r) => queued.ids.has(r.id) && !gone.has(r.id))
  const mine = new Map<string, any>(
    (await db.milkRecords.bulkGet(edited.map((r) => r.id)))
      .filter(Boolean)
      .map((r: any) => [r.id, r])
  )
  for (const row of server.rows) {
    if (gone.has(row.id)) {
      total--
      continue
    }
    const phoneRow = mine.get(row.id)
    if (!phoneRow) {
      rows.push(row)
      continue
    }
    // The phone's fields over the server's row (which keeps its joined names)
    const merged = { ...row, ...phoneRow }
    if (matchesMilkFilters(merged, query)) rows.push(merged)
    else total--
  }

  // Records saved here and not on the server yet (a create still queued)
  const shownIds = new Set(server.rows.map((r) => r.id))
  const pending = (await db.milkRecords.bulkGet([...ctx.queuedCreates.keys()]))
    .filter((r: any) => r && !shownIds.has(r.id) && !gone.has(r.id))
    .map((r: any) => shapeMilkRow(r, ctx))
    .filter((r: any) => r && matchesMilkFilters(r, query))
  const first = server.rows[0]
  const last = server.rows[server.rows.length - 1]
  const lastPage = (query.page - 1) * query.limit + server.rows.length >= server.total
  for (const row of pending) {
    // Inside the page's span, or after its last row when the page is the final one with room
    const inside = last
      ? compareMilkNewestFirst(row, last) < 0 &&
        (query.page === 1 || compareMilkNewestFirst(row, first) > 0)
      : query.page === 1 && lastPage
    const after = !!last && lastPage && compareMilkNewestFirst(row, last) > 0
    if (inside || (after && server.rows.length < query.limit)) rows.push(row)
    // A request that went unanswered may have reached the server: a row off this page is not counted twice
    if (inside || after || !ctx.queuedCreates.get(row.id)?.sent) total++
  }
  // The server's order stays; rows added from this phone are placed in it
  if (pending.length) rows = rows.sort(compareMilkNewestFirst).slice(0, query.limit)
  return { rows, total: Math.max(0, total) }
}
