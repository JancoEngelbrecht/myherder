// ── Phase 25: move open cycles' dates after a breed timing change ──
// From Phase 25 on, saving a breed's heat cycle, preg check, gestation or dry-off
// days moves the dates of that breed's open cycles at once. This one-off does the
// same for a change saved before that (Angora's Ayrshire, 2026-12-17: preg check
// 35 → 60, dry-off 60 → 45): --old gives the timings the dates were made with,
// the breed's current timings are the new ones. Same rule as the app
// (recalcOpenCycles): only dates that still equal what the old timings gave move.
//
// Production (dry run by default; --apply writes in one transaction):
//   NODE_ENV=production node dist/scripts/recalcBreedTimings.js --farm ANGORA --breed ayrshire \
//     --old '{"preg_check_days":35,"dry_off_days":60}'
//   … --apply --expect <digest printed by the approved dry run>
// (the CLI forces TZ=UTC: dates were worked out by the server in UTC)
// Dev: npx tsx server/scripts/recalcBreedTimings.ts --farm DEFAULT --breed holstein --old '{…}'
const { recalcOpenCycles } = require('../services/writes/breedingEvents')

const TIMING_KEYS = ['heat_cycle_days', 'preg_check_days', 'gestation_days', 'dry_off_days']

export interface RecalcPlanOptions {
  farmCode: string
  breedCode: string
  /** The timings the stored dates were made with (only the ones that differ) */
  old: Record<string, number>
}

/** System context: audit entries without a user, admin rights for the breed-wide run. */
function systemContext(farmId: string, trx: any) {
  return { user: { id: null, role: 'super_admin' }, farmId, trx, source: 'rest' as const }
}

async function findBreed(knex: any, { farmCode, breedCode }: RecalcPlanOptions) {
  const farm = await knex('farms').whereRaw('UPPER(code) = ?', [farmCode.toUpperCase()]).first()
  if (!farm) throw new Error(`Farm ${farmCode} not found`)
  const breed = await knex('breed_types').where({ farm_id: farm.id, code: breedCode }).first()
  if (!breed) throw new Error(`Breed ${breedCode} not found on ${farm.code}`)
  return { farm, breed }
}

function checkOld(old: Record<string, number>) {
  const keys = Object.keys(old)
  if (!keys.length || keys.some((k) => !TIMING_KEYS.includes(k) || !Number.isInteger(old[k]))) {
    throw new Error(`--old takes whole numbers for: ${TIMING_KEYS.join(', ')}`)
  }
}

/** Run the recalculation; dryRun rolls nothing forward. Returns the result of recalcOpenCycles. */
export async function runRecalc(knex: any, opts: RecalcPlanOptions, dryRun: boolean) {
  checkOld(opts.old)
  const { farm, breed } = await findBreed(knex, opts)
  return knex.transaction((trx: any) =>
    recalcOpenCycles(systemContext(farm.id, trx), {
      breedTypeId: breed.id,
      oldTimings: { ...breed, ...opts.old },
      newTimings: breed,
      dryRun,
    })
  )
}

/** Short fingerprint of a change list: --apply must name the one the user approved. */
export function digestOf(events: Array<{ id: string; changes: Record<string, unknown> }>): string {
  const { createHash } = require('crypto')
  const lines = events.map((e) => `${e.id}|${JSON.stringify(e.changes)}`).sort()
  return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 12)
}

// ── CLI ────────────────────────────────────────────────────────────

function parseArgs(argv: string[]) {
  const out: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) continue
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (next && !next.startsWith('--')) {
      out[key] = next
      i++
    } else out[key] = true
  }
  return out
}

function printReport(result: any) {
  console.log(`\nEvents to change: ${result.changed} (${result.animals} animals)`)
  for (const e of result.events) {
    const changes = Object.entries(e.changes)
      .map(([field, [from, to]]: any) => `${field} ${from ?? '—'} → ${to ?? '—'}`)
      .join('; ')
    console.log(`  ${e.tag_number} ${e.event_type}: ${changes}`)
  }
  console.log('\nKept (not what the old timings gave: typed by hand or made with other timings):')
  for (const [field, n] of Object.entries(result.kept)) console.log(`  ${field}: ${n}`)
  console.log(`\nDigest of this list: ${digestOf(result.events)}`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (
    typeof args.farm !== 'string' ||
    typeof args.breed !== 'string' ||
    typeof args.old !== 'string'
  ) {
    console.error(
      'Usage: --farm CODE --breed CODE --old \'{"preg_check_days":35}\' [--apply --expect <digest>]'
    )
    process.exit(1)
  }
  // The stored dates were worked out by the server in UTC; so must the old ones be
  process.env.TZ = 'UTC'
  const db = require('../config/database')
  try {
    const opts = { farmCode: args.farm, breedCode: args.breed, old: JSON.parse(args.old) }
    const plan = await runRecalc(db, opts, true)
    printReport(plan)
    if (args.apply !== true) {
      console.log(
        '\nDry run: nothing changed. Re-run with --apply --expect <digest> after approval.'
      )
      return
    }
    if (args.expect !== digestOf(plan.events)) {
      console.error(
        `\nRefused: --expect must be this list's digest (${digestOf(plan.events)}). The list changed since the dry run, or --expect is missing.`
      )
      process.exitCode = 1
      return
    }
    const done = await runRecalc(db, opts, false)
    console.log(`\nApplied: ${done.changed} event(s), ${done.animals} animal(s).`)
  } finally {
    await db.destroy()
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}

module.exports = { runRecalc, digestOf }
