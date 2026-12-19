/**
 * The breeding events list's filters applied to the events kept on this phone, so the
 * screen works offline exactly as `GET /api/breeding-events` does online
 * (server/routes/breedingEvents.ts: same params, animal join, order and paging).
 *
 * Like the server's inner join, an event whose animal is gone (or not on the phone) is
 * left out. Joined names (tag, animal name, status, sire) are filled from the phone's
 * animals for display only: pulled event rows do not carry them.
 */

const DEFAULT_PAGE_SIZE = 20
const MAX_PAGE_SIZE = 100

const isSet = (v: unknown) => v !== undefined && v !== null && v !== ''

interface BreedingFilterResult {
  rows: any[]
  /** Matching events before paging (the server's `total`). */
  total: number
  /** The server answers a per-animal request without page/limit with a plain array. */
  plain: boolean
}

/** Newest first, by instant (cached rows can mix date formats), then id descending. */
export function byDateDesc(a: any, b: any, withTieBreak = true): number {
  const ta = Date.parse(a.event_date)
  const tb = Date.parse(b.event_date)
  const diff =
    Number.isNaN(ta) || Number.isNaN(tb)
      ? String(b.event_date).localeCompare(String(a.event_date))
      : tb - ta
  if (diff !== 0 || !withTieBreak) return diff
  return String(b.id).localeCompare(String(a.id))
}

/** An event with the names the server's join adds, from the phone's animals. */
export function withJoinedNames(event: any, animalById: Map<string, any>): any {
  const animal = animalById.get(event.animal_id)
  const sire = event.sire_id ? animalById.get(event.sire_id) : null
  return {
    ...event,
    tag_number: animal?.tag_number ?? event.tag_number,
    animal_name: animal ? (animal.name ?? null) : (event.animal_name ?? null),
    animal_status: animal?.status ?? event.animal_status,
    sire_tag: sire ? sire.tag_number : (event.sire_tag ?? null),
    sire_name: sire ? (sire.name ?? null) : (event.sire_name ?? null),
  }
}

export function filterBreedingEvents(
  events: any[],
  animals: any[],
  params: Record<string, any>
): BreedingFilterResult {
  const animalById = new Map(animals.filter((a) => a && !a.deleted_at).map((a) => [a.id, a]))
  const animalId = params.animal_id || params.cow_id
  const animalStatus = params.animal_status || params.cow_status
  const types = isSet(params.event_type) ? String(params.event_type).split(',') : null

  let rows = events.filter((e) => animalById.has(e.animal_id))
  if (types) rows = rows.filter((e) => types.includes(e.event_type))
  if (isSet(animalStatus))
    rows = rows.filter((e) => animalById.get(e.animal_id).status === animalStatus)
  // Plain string comparison, as the server does with the date text it is sent
  if (isSet(params.date_from)) rows = rows.filter((e) => String(e.event_date) >= params.date_from)
  if (isSet(params.date_to)) rows = rows.filter((e) => String(e.event_date) <= params.date_to)
  if (isSet(animalId)) rows = rows.filter((e) => e.animal_id === animalId)

  const plain = !!animalId && !isSet(params.page) && !isSet(params.limit)
  rows = [...rows].sort((a, b) => byDateDesc(a, b, !plain))
  const total = rows.length
  if (!plain) {
    const page = Math.max(1, Number(params.page) || 1)
    const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Number(params.limit) || DEFAULT_PAGE_SIZE))
    rows = rows.slice((page - 1) * limit, page * limit)
  }
  return { rows: rows.map((e) => withJoinedNames(e, animalById)), total, plain }
}
