// ── "In milk" (Melk): who is being milked ────────────────────────
// One rule, three copies kept identical by tests:
//   isInMilk()  here (JS), client/src/utils/inMilk.ts (client mirror),
//   inMilkSql() here (SQL, for counts and the ?in_milk filter).
const db = require('../config/database')
const { computeLifePhase } = require('./lifePhase')
import type { AnimalForLifePhase, BreedTypeForLifePhase } from './lifePhase'

/** Statuses of an animal that is milked (dry, sold and dead are not). */
export const IN_MILK_STATUSES = ['active', 'pregnant', 'sick'] as const

/**
 * Adult female phases that are milked: a cow (cattle: only after calving) or a
 * ewe (sheep phases are unchanged by Phase 20B).
 */
export const MILKING_PHASES: ReadonlySet<string> = new Set(['cow', 'ewe'])

export interface AnimalForInMilk extends AnimalForLifePhase {
  status: string
}

/** Female, in a milking phase, and not dry, sold or dead. */
export function isInMilk(
  animal: AnimalForInMilk,
  breedType: BreedTypeForLifePhase | null = null,
  speciesCode: string | null = null
): boolean {
  if (animal.sex !== 'female') return false
  if (!(IN_MILK_STATUSES as readonly string[]).includes(animal.status)) return false
  return MILKING_PHASES.has(computeLifePhase(animal, breedType, speciesCode))
}

function isMySQL(): boolean {
  const client = db.client.config.client
  return client === 'mysql' || client === 'mysql2'
}

export interface PhaseSqlAliases {
  /** animals table alias */
  animal?: string
  /** breed_types alias (LEFT JOIN on animal.breed_type_id) */
  breed?: string
  /** species alias (LEFT JOIN on animal.species_id) */
  species?: string
}

/**
 * SQL CASE expression for the life phase: mirrors computeLifePhase().
 * The query must LEFT JOIN breed_types and species under the given aliases.
 * Female cattle are calf → heifer at the breeding age (heifer_min_months);
 * males calf → young_bull at calf_max_months. Only life_phase_override = 'cow'
 * (set by a calving, or by hand) makes a cow.
 */
export function lifePhaseSql({
  animal: c = 'c',
  breed: bt = 'bt',
  species: sp = 'sp',
}: PhaseSqlAliases = {}): string {
  const ageMonths = isMySQL()
    ? // to the second, like computeLifePhase() and SQLite julianday (DATEDIFF counts whole days only)
      `TIMESTAMPDIFF(SECOND, ${c}.dob, NOW()) / 86400 / 30.44`
    : `(julianday('now') - julianday(${c}.dob)) / 30.44`
  return `CASE
    WHEN ${c}.life_phase_override IS NOT NULL THEN ${c}.life_phase_override
    WHEN ${sp}.code = 'sheep' THEN CASE
      WHEN ${c}.dob IS NULL AND ${c}.sex = 'male' THEN 'ram'
      WHEN ${c}.dob IS NULL THEN 'ewe'
      WHEN ${ageMonths} < COALESCE(${bt}.calf_max_months, 6) THEN 'lamb'
      WHEN ${c}.sex = 'male' THEN 'ram'
      ELSE 'ewe'
    END
    ELSE CASE
      WHEN ${c}.dob IS NULL AND ${c}.sex = 'male' THEN 'bull'
      WHEN ${c}.dob IS NULL THEN 'heifer'
      WHEN ${c}.sex = 'female' AND ${c}.status <> 'pregnant' AND ${ageMonths} < COALESCE(${bt}.heifer_min_months, 15) THEN 'calf'
      WHEN ${c}.sex = 'male' AND ${ageMonths} < COALESCE(${bt}.calf_max_months, 6) THEN 'calf'
      WHEN ${c}.sex = 'male' AND ${ageMonths} < COALESCE(${bt}.young_bull_min_months, 15) THEN 'young_bull'
      WHEN ${c}.sex = 'male' THEN 'bull'
      ELSE 'heifer'
    END
  END`
}

/**
 * SQL condition mirroring isInMilk(). Same join requirements as lifePhaseSql().
 * Contains no bound parameters, so it can go straight into whereRaw / CASE WHEN.
 */
export function inMilkSql(aliases: PhaseSqlAliases = {}): string {
  const c = aliases.animal ?? 'c'
  const statuses = IN_MILK_STATUSES.map((s) => `'${s}'`).join(', ')
  const phases = [...MILKING_PHASES].map((p) => `'${p}'`).join(', ')
  return `(${c}.sex = 'female' AND ${c}.status IN (${statuses}) AND (${lifePhaseSql(aliases)}) IN (${phases}))`
}

module.exports = { IN_MILK_STATUSES, MILKING_PHASES, isInMilk, lifePhaseSql, inMilkSql }
