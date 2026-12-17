/**
 * The herd list's filters applied to the animals cached on this phone, so the list
 * works offline exactly as `GET /api/animals` does online (server/routes/animals.ts:
 * same params, search rule, default sort and paging). Life phase and "in milk" use
 * the shared client mirrors of the server rules: never a third copy.
 *
 * Filters that need data the server works out per request (days in milk, last
 * calving date, milk yield) cannot be applied honestly offline: they are left out
 * and reported in `skipped`, so the screen can say so.
 */
import { isInMilkPhase } from './inMilk'

/** Same limits as the server (server/helpers/constants.ts). */
const MAX_SEARCH_LENGTH = 100
const DEFAULT_PAGE_SIZE = 25
const MAX_PAGE_SIZE = 100

/** Need server-side data (last calving, milk averages): online only. */
export const SERVER_ONLY_FILTERS = [
  'dim_min',
  'dim_max',
  'calving_after',
  'calving_before',
  'yield_min',
  'yield_max',
] as const

const SORTABLE = new Set(['tag_number', 'name', 'dob', 'status'])

export interface AnimalFilterContext {
  /** The animal's life phase (computeLifePhase with its breed type and species phases). */
  lifePhaseOf(animal: any): string | null
  /** Breed code of a breed type id: the server matches the breed filter by code. */
  breedCodeOf?(breedTypeId: string): string | null
}

export interface AnimalFilterResult {
  rows: any[]
  /** Matching animals before paging (the server's x-total-count). */
  total: number
  /** Filters present in params that could not be applied offline. */
  skipped: string[]
}

const isSet = (v: unknown) => v !== undefined && v !== null && v !== ''
const truthy = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true'

/** SQL-like ascending order: NULL first, text without regard to letter case. */
function compareValues(a: unknown, b: unknown): number {
  const aNull = a === null || a === undefined || a === ''
  const bNull = b === null || b === undefined || b === ''
  if (aNull || bNull) return aNull === bNull ? 0 : aNull ? -1 : 1
  return String(a).toLowerCase().localeCompare(String(b).toLowerCase())
}

export function filterAnimals(
  animals: any[],
  params: Record<string, any>,
  ctx: AnimalFilterContext
): AnimalFilterResult {
  let rows = animals.filter((a) => a && !a.deleted_at)

  if (isSet(params.search)) {
    const term = String(params.search).trim().slice(0, MAX_SEARCH_LENGTH).toLowerCase()
    if (term) {
      rows = rows.filter(
        (a) =>
          String(a.tag_number ?? '')
            .toLowerCase()
            .includes(term) ||
          String(a.name ?? '')
            .toLowerCase()
            .includes(term)
      )
    }
  }
  if (isSet(params.status)) rows = rows.filter((a) => a.status === params.status)
  if (isSet(params.exclude_status)) rows = rows.filter((a) => a.status !== params.exclude_status)
  if (isSet(params.sex)) rows = rows.filter((a) => a.sex === params.sex)
  if (isSet(params.species_id)) rows = rows.filter((a) => a.species_id === params.species_id)
  if (isSet(params.birth_event_id)) {
    rows = rows.filter((a) => a.birth_event_id === params.birth_event_id)
  }
  if (isSet(params.breed_type_id)) {
    const wanted = params.breed_type_id
    const code = ctx.breedCodeOf?.(wanted) ?? null
    rows = rows.filter(
      (a) =>
        a.breed_type_id === wanted ||
        (!!code && !!a.breed_type_id && ctx.breedCodeOf?.(a.breed_type_id) === code)
    )
  }
  if (isSet(params.life_phase)) {
    rows = rows.filter((a) => ctx.lifePhaseOf(a) === params.life_phase)
  }
  if (isSet(params.in_milk)) {
    const want = truthy(params.in_milk)
    rows = rows.filter((a) => isInMilkPhase(a, ctx.lifePhaseOf(a) ?? '') === want)
  }
  if (isSet(params.pregnant)) {
    const want = truthy(params.pregnant)
    rows = rows.filter((a) => (a.status === 'pregnant') === want)
  }

  const skipped = SERVER_ONLY_FILTERS.filter((key) => isSet(params[key]))

  const col = SORTABLE.has(params.sort) ? params.sort : 'tag_number'
  const dir = params.order === 'desc' ? -1 : 1
  rows = [...rows].sort(
    (a, b) => dir * (compareValues(a[col], b[col]) || compareValues(a.id, b.id))
  )

  const total = rows.length
  if (isSet(params.page) || isSet(params.limit)) {
    const page = Math.max(1, parseInt(String(params.page ?? '1'), 10) || 1)
    const limit = Math.min(
      MAX_PAGE_SIZE,
      Math.max(1, parseInt(String(params.limit ?? DEFAULT_PAGE_SIZE), 10) || DEFAULT_PAGE_SIZE)
    )
    rows = rows.slice((page - 1) * limit, page * limit)
  }
  return { rows, total, skipped: [...skipped] }
}
