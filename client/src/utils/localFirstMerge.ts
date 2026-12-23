/**
 * How a server answer meets the data a screen already shows from the phone (see
 * services/offlineRead.ts). The phone may hold something newer than the answer: a
 * value typed, saved or removed while the request was out, or a change still queued.
 * Those rows keep the phone's version; everything else takes the server's.
 */

export interface SessionMergeInput {
  /** Rows on screen by animal id (plain copies). */
  shown: Record<string, any>
  server: any[]
  /** Newer on the phone: a save waiting or in flight, a queued change, touched since the request started. */
  isProtected: (animalId: string, recordIds: string[]) => boolean
  /** A sample number or Calf/Use choice for a cow with no saved record (it needs litres to be saved). */
  isDraft: (animalId: string) => boolean
  /** A record this phone deleted (queued or since the read started): a draft must not attach to it. */
  isDeleted?: (recordId: string) => boolean
}

export interface SessionMergePlan {
  /** Server rows to show (and cache). */
  take: any[]
  /** A server record exists for a cow with only a typed sample number / choice: attach it as an update. */
  attach: Array<{ animalId: string; row: any; sample: string | null; use: string | null }>
  /** Animals whose shown record the server no longer has (deleted on another phone). */
  remove: string[]
}

export function planSessionMerge({
  shown,
  server,
  isProtected,
  isDraft,
  isDeleted,
}: SessionMergeInput) {
  const plan: SessionMergePlan = { take: [], attach: [], remove: [] }
  const serverCows = new Set<string>()
  for (const row of server) {
    const animalId = row.animal_id
    serverCows.add(animalId)
    const mine = shown[animalId]
    if (mine && isDraft(animalId)) {
      // The draft keeps its sample number; a record this phone deleted stays gone
      if (!isDeleted?.(row.id))
        plan.attach.push({
          animalId,
          row,
          sample: mine.sample_number ?? null,
          use: mine.milk_use ?? null,
        })
      continue
    }
    const ids = [row.id, ...(mine ? [mine.id] : [])]
    if (isProtected(animalId, ids)) continue
    plan.take.push(row)
  }
  for (const [animalId, mine] of Object.entries(shown)) {
    if (serverCows.has(animalId) || isDraft(animalId)) continue
    if (!isProtected(animalId, [mine.id])) plan.remove.push(animalId)
  }
  return plan
}

export interface HerdMergeInput {
  server: any[]
  /** The animals on screen now. */
  current: any[]
  /** Ids with unsent changes, or saved, created or removed on this phone since the request started. */
  protectedIds: Set<string>
  /** Of those, the ones this phone deleted: the server's copy must not bring them back. */
  removedIds: Set<string>
}

/**
 * The server's list with the phone's newer animals kept: a protected animal keeps the
 * phone's version, a removed one stays gone. `phoneOnly` are protected animals the server
 * does not list (created here, not synced yet), for the caller to add where they belong.
 */
export function mergeHerd({ server, current, protectedIds, removedIds }: HerdMergeInput) {
  const mine = new Map(current.map((a) => [a.id, a]))
  const rows: any[] = []
  const listed = new Set<string>()
  for (const row of server) {
    listed.add(row.id)
    if (removedIds.has(row.id)) continue
    rows.push(protectedIds.has(row.id) && mine.has(row.id) ? mine.get(row.id) : row)
  }
  const phoneOnly = current.filter(
    (a) => !listed.has(a.id) && protectedIds.has(a.id) && !removedIds.has(a.id)
  )
  return { rows, phoneOnly }
}
