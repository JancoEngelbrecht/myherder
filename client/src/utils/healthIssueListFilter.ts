/**
 * The health issue list's filters applied to the issues kept on this phone, so the list
 * works without signal exactly as `GET /api/health-issues` does (server/routes/healthIssues.ts):
 * same params (animal_id, status, search on tag/name, page, limit), same order (observed_at,
 * then id, newest first), same total. Issues of animals that are gone are left out, as the
 * server's join does. Rows come back with the animal's tag and name filled in (a pulled
 * row has none): copies for display, never written back.
 */

/** Same limits as the server (server/helpers/constants.ts). */
const MAX_SEARCH_LENGTH = 100
const DEFAULT_PAGE_SIZE = 25
const MAX_PAGE_SIZE = 100

interface HealthIssueFilterResult {
  rows: any[]
  /** Matching issues before paging (the server's x-total-count). */
  total: number
}

const isSet = (v: unknown) => v !== undefined && v !== null && v !== ''

/** Newest first; a date that can't be read sorts as the oldest. */
export function sortIssuesNewestFirst(a: any, b: any): number {
  const at = Date.parse(a.observed_at)
  const bt = Date.parse(b.observed_at)
  const aT = Number.isNaN(at) ? -Infinity : at
  const bT = Number.isNaN(bt) ? -Infinity : bt
  if (aT !== bT) return aT > bT ? -1 : 1
  return String(a.id) < String(b.id) ? 1 : String(a.id) > String(b.id) ? -1 : 0
}

/** One issue (tag and name already filled in) against the animal, status and search filters. */
export function matchesIssueFilters(issue: any, params: Record<string, any>): boolean {
  if (isSet(params.animal_id) && issue.animal_id !== params.animal_id) return false
  if (isSet(params.status) && issue.status !== params.status) return false
  if (isSet(params.search)) {
    const term = String(params.search).slice(0, MAX_SEARCH_LENGTH).toLowerCase()
    const hit = (v: unknown) =>
      String(v ?? '')
        .toLowerCase()
        .includes(term)
    return hit(issue.tag_number) || hit(issue.animal_name)
  }
  return true
}

export function filterHealthIssues(
  issues: any[],
  params: Record<string, any>,
  animalsById: Map<string, any>,
  reporterNames: Record<string, string> = {}
): HealthIssueFilterResult {
  let rows: any[] = []
  for (const issue of issues) {
    const animal = issue && animalsById.get(issue.animal_id)
    if (!issue || issue.deleted_at || !animal || animal.deleted_at) continue
    rows.push({
      ...issue,
      // The synced animal's: a tag changed since the row was stored shows the new one
      tag_number: animal.tag_number,
      animal_name: animal.name,
      reported_by_name: issue.reported_by_name ?? reporterNames[issue.reported_by],
    })
  }

  rows = rows.filter((i) => matchesIssueFilters(i, params))
  rows.sort(sortIssuesNewestFirst)
  const total = rows.length
  // The server pages only when `page` is sent
  if (isSet(params.page)) {
    const page = Math.max(1, parseInt(String(params.page), 10) || 1)
    const limit = Math.min(
      MAX_PAGE_SIZE,
      Math.max(1, parseInt(String(params.limit ?? DEFAULT_PAGE_SIZE), 10) || DEFAULT_PAGE_SIZE)
    )
    rows = rows.slice((page - 1) * limit, page * limit)
  }
  return { rows, total }
}
