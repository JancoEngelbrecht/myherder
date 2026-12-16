// ── Phase 20E: fix breeding event times saved 2h late ─────────────
// Before 20E the breeding form sent its local time with no timezone; the server
// stored it as UTC, so every save landed +2h (SAST) and every edit saved with the
// date untouched added another +2h. Edits also wiped a positive preg check's
// expected calving/dry-off. This one-off script finds and fixes those rows.
//
// Production (read-only dry run is the default; --apply writes in one transaction):
//   TZ=UTC NODE_ENV=production node dist/scripts/fixBreedingEventTz.js --deployed-at 2026-12-16T08:00:00Z
// (the CLI forces TZ=UTC itself: mysql2 reads TIMESTAMPs in the process timezone)
//   … --farm ANGORA --apply --expect <digest printed by the approved dry run>
// Dev: npx tsx server/scripts/fixBreedingEventTz.ts --deployed-at <ISO>
//
// A save (audit create, or update that moved event_date) is an OLD-FORM save when
// it was audited before --deployed-at (when the 20E client went live) or carries
// `_event_date_no_tz` (an old phone's queued entry synced later). Walking a row's
// date-setting saves from the newest back, each old-form update that moved the
// date by exactly +offset is an untouched-form drift; the save before them set the
// date by hand. shift = offset × drifts (+ offset if that save was old-form).
const { calcDates, getBreedTimings } = require('../helpers/breedingCalc')
const { STATUS_TRANSITIONS } = require('../helpers/breedingSchemas')

const AUDIT_TYPE = 'breeding_event'
const FINAL = ['sold', 'dead']
const AUTO_DATE_TYPES = ['heat_observed', 'ai_insemination', 'bull_service', 'ram_service']
const EXPECTED_COLS = [
  'expected_next_heat',
  'expected_preg_check',
  'expected_calving',
  'expected_dry_off',
] as const

export interface FixOptions {
  offsetMinutes?: number
  since?: string
  deployedAt: string
  farmCode?: string
}

export interface RowFix {
  id: string
  farm_id: string
  farm_code: string
  tag_number: string
  event_type: string
  old_event_date: string
  new_event_date: string
  shift_minutes: number
  old_expected: Record<string, string | null>
  new_expected: Record<string, string | null>
  /** Preg check dates taken back from the audit log: check these by eye */
  restored: boolean
}

export interface StatusSuspect {
  farm_code: string
  animal_id: string
  tag_number: string
  status: string
  was: string
  set_at: string
  event_type: string
  event_created_at: string
}

/** Instant in ms. MySQL gives Dates; a value without a zone was stored as UTC. */
function toMs(value: unknown): number {
  if (value instanceof Date) return value.getTime()
  const s = String(value ?? '')
  if (!s) return NaN
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/i.test(s)
  return Date.parse(hasZone ? s : `${s.replace(' ', 'T')}Z`)
}

function parseJson(value: unknown): Record<string, any> {
  if (!value) return {}
  if (typeof value === 'object') return value as Record<string, any>
  try {
    return JSON.parse(String(value)) || {}
  } catch {
    return {}
  }
}

function dateOnly(value: unknown): string | null {
  if (!value) return null
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  return String(value).slice(0, 10)
}

interface Save {
  atMs: number
  oldForm: boolean
  deltaMs: number | null // null for the create
}

/** Minutes to subtract from the stored event_date. */
export function computeShiftMinutes(saves: Save[], offsetMinutes: number): number {
  if (!saves.length) return 0
  const offsetMs = offsetMinutes * 60_000
  let i = saves.length - 1
  let drifts = 0
  while (i > 0 && saves[i].oldForm && saves[i].deltaMs === offsetMs) {
    drifts++
    i--
  }
  return offsetMinutes * (drifts + (saves[i].oldForm ? 1 : 0))
}

function savesFor(
  row: Record<string, any>,
  audits: Record<string, any>[],
  deployedMs: number
): Save[] {
  // This script's own fix entries (`_fix`) are never old-form saves
  const isOld = (atMs: number, values: Record<string, any>) =>
    !values._fix && (atMs < deployedMs || values._event_date_no_tz === true)
  const saves: Save[] = []
  for (const entry of audits) {
    const atMs = toMs(entry.created_at)
    const next = parseJson(entry.new_values)
    if (entry.action === 'create') {
      saves.push({ atMs, oldForm: isOld(atMs, next), deltaMs: null })
    } else if (entry.action === 'update' && 'event_date' in next) {
      const prev = parseJson(entry.old_values)
      const delta = toMs(next.event_date) - toMs(prev.event_date)
      if (delta && !Number.isNaN(delta)) {
        saves.push({ atMs, oldForm: isOld(atMs, next), deltaMs: delta })
      }
    }
  }
  if (!saves.length || saves[0].deltaMs !== null) {
    // No audited create (best-effort audit): judge the create by created_at
    const atMs = toMs(row.created_at)
    saves.unshift({ atMs, oldForm: atMs < deployedMs, deltaMs: null })
  }
  return saves
}

/** Newest audited expected calving/dry-off of a positive preg check (edits wiped them). */
function lastPregCheckDates(audits: Record<string, any>[]) {
  for (let i = audits.length - 1; i >= 0; i--) {
    const v = parseJson(audits[i].new_values)
    if (v.expected_calving) {
      return {
        expected_calving: dateOnly(v.expected_calving),
        expected_dry_off: dateOnly(v.expected_dry_off),
      }
    }
  }
  return null
}

export async function planFixes(
  knex: any,
  opts: FixOptions
): Promise<{ fixes: RowFix[]; suspects: StatusSuspect[]; reordered: Reordered[] }> {
  const offsetMinutes = opts.offsetMinutes ?? 120
  const since = opts.since ?? '2026-12-14'
  const deployedMs = toMs(opts.deployedAt)
  if (Number.isNaN(deployedMs)) throw new Error('--deployed-at must be an ISO date-time')

  let q = knex('breeding_events as be')
    .join('animals as a', 'be.animal_id', 'a.id')
    .join('farms as f', 'be.farm_id', 'f.id')
    .where('be.created_at', '>=', since)
    .select('be.*', 'a.tag_number', 'a.breed_type_id', 'f.code as farm_code')
    .orderBy('be.created_at', 'asc')
  if (opts.farmCode) q = q.where('f.code', opts.farmCode)
  const rows = await q

  const auditsById: Record<string, any[]> = {}
  const ids = rows.map((r: any) => r.id)
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = await knex('audit_log')
      .where('entity_type', AUDIT_TYPE)
      .whereIn('entity_id', ids.slice(i, i + 500))
      .whereIn('action', ['create', 'update'])
      .select('entity_id', 'action', 'old_values', 'new_values', 'created_at')
    for (const entry of chunk) (auditsById[entry.entity_id] ??= []).push(entry)
  }

  const timingsCache: Record<string, any> = {}
  const fixes: RowFix[] = []
  for (const row of rows) {
    // MySQL audit times have whole seconds: on a tie the create comes first
    const audits = (auditsById[row.id] ?? []).sort(
      (a, b) =>
        toMs(a.created_at) - toMs(b.created_at) ||
        Number(b.action === 'create') - Number(a.action === 'create')
    )
    const shift = computeShiftMinutes(savesFor(row, audits, deployedMs), offsetMinutes)
    const oldMs = toMs(row.event_date)
    const newDate = new Date(oldMs - shift * 60_000).toISOString()

    const oldExpected: Record<string, string | null> = {}
    for (const col of EXPECTED_COLS) oldExpected[col] = dateOnly(row[col])
    let newExpected = { ...oldExpected }
    let restored = false
    // Auto dates only move with the time (breed timings may have changed since)
    if (shift && AUTO_DATE_TYPES.includes(row.event_type)) {
      const key = `${row.farm_id}:${row.breed_type_id ?? ''}`
      timingsCache[key] ??= await getBreedTimings(row.breed_type_id, row.farm_id, knex)
      newExpected = calcDates(row.event_type, newDate, timingsCache[key])
    } else if (row.event_type === 'preg_check_positive' && !oldExpected.expected_calving) {
      const fromAudit = lastPregCheckDates(audits)
      if (fromAudit) {
        newExpected = { ...newExpected, ...fromAudit }
        restored = true
      }
    }

    const expectedChanged = EXPECTED_COLS.some((c) => newExpected[c] !== oldExpected[c])
    if (!shift && !expectedChanged) continue
    fixes.push({
      id: row.id,
      farm_id: row.farm_id,
      farm_code: row.farm_code,
      tag_number: row.tag_number,
      event_type: row.event_type,
      old_event_date: new Date(oldMs).toISOString(),
      new_event_date: newDate,
      shift_minutes: shift,
      old_expected: oldExpected,
      new_expected: newExpected,
      restored,
    })
  }

  return {
    fixes,
    suspects: await findStatusSuspects(knex, opts, since, deployedMs),
    reordered: await findReordered(knex, fixes),
  }
}

/**
 * Animals a breeding event brought back from sold/dead (before 20E a calving set
 * any animal 'active'). Listed for the user to decide; never changed here.
 */
async function findStatusSuspects(
  knex: any,
  opts: FixOptions,
  since: string,
  deployedMs: number
): Promise<StatusSuspect[]> {
  let q = knex('animals as a')
    .join('farms as f', 'a.farm_id', 'f.id')
    .whereNull('a.deleted_at')
    .whereNotIn('a.status', ['sold', 'dead'])
    .select('a.id', 'a.tag_number', 'a.status', 'f.code as farm_code')
  if (opts.farmCode) q = q.where('f.code', opts.farmCode)
  const animals = await q
  if (!animals.length) return []
  const byId = Object.fromEntries(animals.map((a: any) => [a.id, a]))

  const suspects: StatusSuspect[] = []
  const ids = Object.keys(byId)
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500)
    // Every hand-set status, also from before --since (she may have died earlier)
    const audits = await knex('audit_log')
      .where('entity_type', 'animal')
      .whereIn('entity_id', chunk)
      .select('entity_id', 'new_values', 'created_at')
    // Only events logged before the 20E deploy: 20E never revives a sold/dead animal
    const events = (
      await knex('breeding_events')
        .whereIn('animal_id', chunk)
        .whereIn('event_type', Object.keys(STATUS_TRANSITIONS))
        .where('created_at', '>=', since)
        .select('animal_id', 'event_type', 'created_at')
    ).filter((ev: any) => toMs(ev.created_at) < deployedMs)

    // The animal's status just before each status-changing event, from the animal
    // audits written before it. Breeding side effects (`_breeding_event`, 20E) are
    // not a status set by hand. Every animal edit audits the whole row, so later
    // edits must not hide an earlier revival: judge each event by what came before.
    const manual: Record<string, { status: string; atMs: number }[]> = {}
    for (const entry of audits) {
      const values = parseJson(entry.new_values)
      if (!values.status || values._breeding_event) continue
      ;(manual[entry.entity_id] ??= []).push({
        status: values.status,
        atMs: toMs(entry.created_at),
      })
    }
    for (const ev of events.sort((a, b) => toMs(a.created_at) - toMs(b.created_at))) {
      if (suspects.some((s) => s.animal_id === ev.animal_id)) continue
      const evMs = toMs(ev.created_at)
      const before = (manual[ev.animal_id] ?? [])
        .filter((m) => m.atMs <= evMs)
        .sort((a, b) => b.atMs - a.atMs)[0]
      if (!before || !FINAL.includes(before.status)) continue
      const animal = byId[ev.animal_id]
      suspects.push({
        farm_code: animal.farm_code,
        animal_id: animal.id,
        tag_number: animal.tag_number,
        status: animal.status,
        was: before.status,
        set_at: new Date(before.atMs).toISOString(),
        event_type: ev.event_type,
        event_created_at: new Date(evMs).toISOString(),
      })
    }
  }
  return suspects
}

export interface Reordered {
  farm_code: string
  tag_number: string
  status: string
  newest_before: string
  newest_after: string
}

/**
 * Shifts differ per row (−2h, −4h…), so two events of one animal can swap order.
 * List animals whose newest status-changing event changes: the status it gave
 * them may now be wrong (decide by hand; the script never changes a status).
 */
async function findReordered(knex: any, fixes: RowFix[]): Promise<Reordered[]> {
  const shifted = new Map(fixes.map((f) => [f.id, toMs(f.new_event_date)]))
  const ids = [
    ...new Set(
      (
        await knex('breeding_events')
          .whereIn('id', [...shifted.keys()])
          .select('animal_id')
      ).map((r: any) => r.animal_id)
    ),
  ]
  const out: Reordered[] = []
  for (let i = 0; i < ids.length; i += 500) {
    const rows = await knex('breeding_events as be')
      .join('animals as a', 'be.animal_id', 'a.id')
      .join('farms as f', 'be.farm_id', 'f.id')
      .whereIn('be.animal_id', ids.slice(i, i + 500))
      .whereIn('be.event_type', Object.keys(STATUS_TRANSITIONS))
      .select(
        'be.id',
        'be.animal_id',
        'be.event_type',
        'be.event_date',
        'a.tag_number',
        'a.status',
        'f.code as farm_code'
      )
    const byAnimal: Record<string, any[]> = {}
    for (const r of rows) (byAnimal[r.animal_id] ??= []).push(r)
    for (const list of Object.values(byAnimal)) {
      const newest = (msOf: (r: any) => number) =>
        list.reduce((best, r) => (!best || msOf(r) >= msOf(best) ? r : best), null)
      const before = newest((r) => toMs(r.event_date))
      const after = newest((r) => shifted.get(r.id) ?? toMs(r.event_date))
      if (before.id === after.id) continue
      out.push({
        farm_code: before.farm_code,
        tag_number: before.tag_number,
        status: before.status,
        newest_before: before.event_type,
        newest_after: after.event_type,
      })
    }
  }
  return out
}

/** Short fingerprint of a fix list: --apply must name the one the user approved. */
export function digestOf(fixes: RowFix[]): string {
  const { createHash } = require('crypto')
  const lines = fixes
    .map((f) => `${f.id}|${f.old_event_date}|${f.new_event_date}|${JSON.stringify(f.new_expected)}`)
    .sort()
  return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 12)
}

/** Apply in one transaction; one audit entry per row (user null = system). */
export async function applyFixes(knex: any, fixes: RowFix[], reason: string): Promise<number> {
  const { randomUUID } = require('crypto')
  await knex.transaction(async (trx: any) => {
    for (const fix of fixes) {
      const now = new Date().toISOString()
      const updates = { event_date: fix.new_event_date, ...fix.new_expected, updated_at: now }
      await trx('breeding_events').where({ id: fix.id, farm_id: fix.farm_id }).update(updates)
      await trx('audit_log').insert({
        id: randomUUID(),
        farm_id: fix.farm_id,
        user_id: null,
        action: 'update',
        entity_type: AUDIT_TYPE,
        entity_id: fix.id,
        old_values: JSON.stringify({ event_date: fix.old_event_date, ...fix.old_expected }),
        new_values: JSON.stringify({ ...updates, _fix: reason }),
        created_at: now,
      })
    }
  })
  return fixes.length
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

function printReport(fixes: RowFix[], suspects: StatusSuspect[], reordered: Reordered[]) {
  const short = (iso: string) => iso.slice(0, 16).replace('T', ' ')
  console.log(`\nBreeding events to fix: ${fixes.length}`)
  for (const f of fixes) {
    const changed = EXPECTED_COLS.filter((c) => f.new_expected[c] !== f.old_expected[c])
      .map((c) => `${c} ${f.old_expected[c] ?? '—'} → ${f.new_expected[c] ?? '—'}`)
      .join('; ')
    console.log(
      `  ${f.farm_code} ${f.tag_number} ${f.event_type}: ${short(f.old_event_date)}Z → ${short(
        f.new_event_date
      )}Z (−${f.shift_minutes / 60}h)${changed ? ` | ${changed}` : ''}${
        f.restored ? ' [restored from audit: check]' : ''
      }`
    )
  }
  console.log(`\nAnimals a breeding event brought back from sold/dead: ${suspects.length}`)
  for (const s of suspects) {
    console.log(
      `  ${s.farm_code} ${s.tag_number}: ${s.was} at ${short(s.set_at)}Z, now ${s.status} after ${
        s.event_type
      } logged ${short(s.event_created_at)}Z (not changed — decide by hand)`
    )
  }
  console.log(`\nAnimals whose newest status event changes after the fix: ${reordered.length}`)
  for (const r of reordered) {
    console.log(
      `  ${r.farm_code} ${r.tag_number}: status ${r.status}; newest was ${r.newest_before}, becomes ${r.newest_after} (check the status by hand)`
    )
  }
  console.log(`\nDigest of this list: ${digestOf(fixes)}`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args['deployed-at'] || args['deployed-at'] === true) {
    console.error('Usage: --deployed-at <ISO> [--farm CODE] [--since 2026-12-14]')
    console.error(
      '       [--offset-minutes 120] [--apply --expect <digest>]   (dry run by default)'
    )
    process.exit(1)
  }
  // mysql2 turns TIMESTAMPs into Dates in the process timezone: read them as UTC
  process.env.TZ = 'UTC'
  const db = require('../config/database')
  try {
    const opts: FixOptions = {
      deployedAt: String(args['deployed-at']),
      farmCode: typeof args.farm === 'string' ? args.farm : undefined,
      since: typeof args.since === 'string' ? args.since : undefined,
      offsetMinutes: args['offset-minutes'] ? Number(args['offset-minutes']) : undefined,
    }
    const { fixes, suspects, reordered } = await planFixes(db, opts)
    printReport(fixes, suspects, reordered)
    if (args.apply === true) {
      // Apply exactly the list the user approved in the dry run (same options, and
      // no queued old-phone entry synced in between), or nothing
      if (args.expect !== digestOf(fixes)) {
        console.error(
          `\nRefused: --expect must be this list's digest (${digestOf(fixes)}). The list changed since the dry run, or --expect is missing.`
        )
        process.exitCode = 1
        return
      }
      const n = await applyFixes(db, fixes, 'Phase 20E: breeding time saved +2h by the old form')
      console.log(`\nApplied ${n} fix(es).`)
    } else {
      console.log('\nDry run: nothing changed. Re-run with --apply after approval.')
    }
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

module.exports = { planFixes, applyFixes, computeShiftMinutes, digestOf }
