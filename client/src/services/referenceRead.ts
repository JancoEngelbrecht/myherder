// ── Reference lists, phone first ─────────────────────────────────
//
// Breed types, issue types and species are small lists every screen needs. The phone's
// copy shows at once and the server's answer replaces it quietly (readLocalFirst). The
// answer never undoes what this phone did meanwhile: rows with unsent changes keep the
// phone's version, rows removed here stay gone, rows added here stay listed.
import db from '../db/indexedDB'
import { cacheServerRows } from './syncManager'
import { readLocalFirst, watchQueued, type ReadOutcome } from './offlineRead'

type ReferenceTable = 'breedTypes' | 'issueTypes' | 'species'

interface ReferenceReadOptions {
  tableName: ReferenceTable
  /** The rows on screen now. */
  current: () => any[]
  /** The server's rows. */
  remote: (config: { timeout: number }) => Promise<any[]>
  /** Screen rows from the phone's stored rows (active only, config decoded, …). */
  fromPhone: (stored: any[]) => any[]
  /** The row as stored on the phone (species config as text). */
  toStored?: (row: any) => any
  /** Put the list on screen. */
  show: (rows: any[]) => void
  /** False once a newer read took over. */
  isLatest: () => boolean
  /** Paged admin loads: the server answer is the first thing shown. */
  serverFirst?: boolean
  /** Called when the first rows are on screen (the phone's, or the server's). */
  onShown?: () => void
}

interface ReferenceAnswer {
  rows: any[]
  startIds: Set<string>
  queued: () => Promise<{ ids: Set<string>; deleted: Set<string> }>
}

const newerOnPhone = (phone: any, server: any) => {
  const have = Date.parse(phone?.updated_at)
  const sent = Date.parse(server?.updated_at)
  return !Number.isNaN(have) && !Number.isNaN(sent) && have > sent
}

/**
 * The server's list with this phone's newer rows kept: unsent or newer rows show the
 * phone's version, a row removed here (on screen at the start, gone now) stays gone,
 * a row added here (on screen now, not at the start, unknown to the answer) stays listed.
 */
export function mergeReferenceRows({
  server,
  current,
  startIds,
  phone,
  queued,
  page = false,
}: {
  server: any[]
  current: any[]
  startIds: Set<string>
  phone: Map<string, any>
  queued: { ids: Set<string>; deleted: Set<string> }
  /** The answer is one page: rows of another page still on screen don't belong in it. */
  page?: boolean
}): any[] {
  const nowIds = new Set(current.map((r) => r.id))
  const listed = new Set<string>()
  const rows: any[] = []
  for (const row of server) {
    listed.add(row.id)
    if (queued.deleted.has(row.id)) continue
    if (startIds.has(row.id) && !nowIds.has(row.id)) continue
    const mine = phone.get(row.id)
    rows.push(mine && (queued.ids.has(row.id) || newerOnPhone(mine, row)) ? mine : row)
  }
  for (const row of current) {
    if (listed.has(row.id) || queued.deleted.has(row.id)) continue
    if (!startIds.has(row.id) || (!page && queued.ids.has(row.id))) rows.push(row)
  }
  return rows
}

export function readReferenceList(options: ReferenceReadOptions): Promise<ReadOutcome> {
  const { tableName, current, remote, fromPhone, toStored, show, isLatest, serverFirst } = options
  const table = () => (db as any)[tableName]

  return readLocalFirst<ReferenceAnswer | any[]>({
    isLatest,
    // Paged admin loads, or a phone with nothing: wait for the server even when weak
    tryServerWithoutLocal: true,
    local: async () => {
      if (serverFirst) return null
      const rows = fromPhone(await table().toArray())
      return rows.length ? rows : null
    },
    remote: async (config) => {
      const startIds = new Set(current().map((r) => r.id))
      const queued = await watchQueued(tableName)
      return { rows: await remote(config), startIds, queued }
    },
    apply: async (value, { fromCache }) => {
      if (fromCache) {
        show(value as any[])
        options.onShown?.()
        return
      }
      const answer = value as ReferenceAnswer
      const queued = await answer.queued()
      // Rows removed here meanwhile must not be cached again
      const nowIds = new Set(current().map((r) => r.id))
      const kept = answer.rows.filter((r) => !(answer.startIds.has(r.id) && !nowIds.has(r.id)))
      await cacheServerRows(tableName, toStored ? kept.map(toStored) : kept, {
        onlyNewer: true,
      }).catch((e) => console.warn(`[${tableName}] offline cache failed`, e))
      if (!isLatest()) return
      const phone = new Map(fromPhone(await table().toArray()).map((r) => [r.id, r]))
      if (!isLatest()) return
      show(
        mergeReferenceRows({
          server: answer.rows,
          current: current(),
          startIds: answer.startIds,
          phone,
          queued,
          page: serverFirst,
        })
      )
      options.onShown?.()
    },
  })
}

/**
 * A promise that resolves as soon as something is on screen (`shown()`), or when the
 * whole read ended: the server's answer may still be on its way, as in animals.fetchAll.
 */
export function whenShown(run: (shown: () => void) => Promise<unknown>): Promise<void> {
  return new Promise((resolve) => {
    run(resolve)
      .catch((e) => console.warn('[reference] load failed', e))
      .finally(resolve)
  })
}
