// ── Breeding events: the only write path (REST + sync) ───────────
import { randomUUID } from 'crypto'
const { DomainError, validate } = require('./context')
const { assertAllowed, isAdmin } = require('./policy')
const {
  findAnimal,
  findInFarm,
  findExistingForCreate,
  assertNotStale,
  changedFields,
} = require('./lookups')
const { decodeJson, encodeJson } = require('./jsonColumns')
const { recordTombstone } = require('./tombstones')
const { audit } = require('./audit')
const { clearMutesForAnimal } = require('./breedingAlertMutes')
const { calcDates, getBreedTimings } = require('../../helpers/breedingCalc')
const {
  STATUS_TRANSITIONS,
  HEIFER_EVENTS,
  PREGNANCY_END_EVENTS,
  BIRTH_EVENT_TYPES,
  DISMISSABLE_ALERTS,
  createSchema: baseCreateSchema,
  updateSchema,
} = require('../../helpers/breedingSchemas')
const { farmClock } = require('../../helpers/farmTime')
const Joi = require('joi')
import type { WriteContext } from './context'

export const entityType = 'breedingEvents'
export const table = 'breeding_events'
export const softDelete = false
export const jsonColumns = ['heat_signs', 'calving_details', 'dismissed_alerts'] as const
export const readPermission = 'can_log_breeding'

const PERMISSION = 'can_log_breeding'
const AUDIT_TYPE = 'breeding_event'
const INSEMINATION_TYPES = ['ai_insemination', 'bull_service', 'ram_service']

// Which alerts of an event were dismissed (Phase 25): a unique list of alert types
const alertTypeSchema = Joi.string().valid(...DISMISSABLE_ALERTS)
const dismissedAlertsSchema = Joi.array().items(alertTypeSchema).unique().max(4).allow(null)

export const createSchema = baseCreateSchema.keys({
  id: Joi.string().uuid(),
  // An event logged and dismissed while offline arrives as one create
  dismissed_at: Joi.string().isoDate().allow(null),
  dismiss_reason: Joi.string().max(500).allow(null, ''),
  dismissed_alerts: dismissedAlertsSchema,
})

// Without alert_type: the old whole-event dismiss (old app versions)
const dismissSchema = Joi.object({
  reason: Joi.string().max(500).allow(null, '').optional(),
  alert_type: alertTypeSchema.optional(),
})

// `ids` (old: whole events) or `items` (one alert of each event)
export const dismissBatchSchema = Joi.object({
  ids: Joi.array().items(Joi.string().uuid()).min(1).max(100),
  items: Joi.array()
    .items(
      Joi.object({ id: Joi.string().uuid().required(), alert_type: alertTypeSchema.required() })
    )
    .min(1)
    .max(100),
  reason: Joi.string().max(500).allow(null, '').optional(),
}).xor('ids', 'items')

/** The stored list plus the incoming one, without repeats (a dismiss is never undone here). */
function unionAlerts(stored: unknown, incoming: unknown): string[] {
  const list = (v: unknown) => (Array.isArray(v) ? (v as string[]) : [])
  return [...new Set([...list(stored), ...list(incoming)])]
}

/**
 * Old app versions sent the form's local time with no timezone ('2026-11-17T11:47'),
 * which Joi turns into an instant in the server's timezone (UTC in production): 2h
 * late. Such a save is marked in its audit entry, so the fix script
 * (server/scripts/fixBreedingEventTz.ts) can find saves that arrive after the
 * Phase 20E deploy, e.g. from an old phone's offline queue.
 */
function noTzMarker(raw: unknown): { _event_date_no_tz?: true } {
  const legacy =
    typeof raw === 'string' && /T\d{2}:\d{2}/.test(raw) && !/(Z|[+-]\d{2}:?\d{2})$/i.test(raw)
  return legacy ? { _event_date_no_tz: true } : {}
}

const toMs = (value: unknown) =>
  value instanceof Date ? value.getTime() : Date.parse(String(value))

export function parseRow<T>(row: T): T {
  return decodeJson(row, jsonColumns)
}

async function assertValidSire(ctx: WriteContext, sireId: string | null | undefined) {
  if (!sireId) return
  const sire = await findAnimal(ctx, sireId, { notFoundMessage: 'Sire not found' })
  if (sire.sex !== 'male') throw new DomainError(400, 'Sire must be a male animal')
}

const FINAL_STATUSES = ['sold', 'dead']
const BIRTH_TYPES: readonly string[] = BIRTH_EVENT_TYPES
const isBirth = (type: unknown) => BIRTH_TYPES.includes(type as string)

/** A stored DATE as YYYY-MM-DD (MySQL may give a Date), null when empty. */
const dayOf = (v: unknown) =>
  v == null || v === ''
    ? null
    : v instanceof Date
      ? v.toISOString().slice(0, 10)
      : String(v).slice(0, 10)

/** Farm-local day of the animal's latest calving or lambing (Phase 29), null without one. */
async function latestBirthDay(ctx: WriteContext, animalId: string): Promise<string | null> {
  const rows = await ctx
    .trx(table)
    .where('farm_id', ctx.farmId)
    .where('animal_id', animalId)
    .whereIn('event_type', BIRTH_TYPES)
    .select('event_date')
  let latest: string | null = null
  for (const r of rows) {
    const ms = toMs(r.event_date)
    if (Number.isNaN(ms)) continue
    const day = farmClock(new Date(ms)).date
    if (!latest || day > latest) latest = day
  }
  return latest
}

/**
 * Is there a status-changing event for this animal dated after this one? Compared
 * in SQL against the stored row, so both dialects compare like with like.
 */
async function hasLaterStatusEvent(ctx: WriteContext, eventId: string, animalId: string) {
  const later = await ctx
    .trx(`${table} as later`)
    .where('later.farm_id', ctx.farmId)
    .where('later.animal_id', animalId)
    .whereNot('later.id', eventId)
    .whereIn('later.event_type', Object.keys(STATUS_TRANSITIONS))
    .where(
      'later.event_date',
      '>',
      ctx.trx(table).select('event_date').where({ id: eventId }).where('farm_id', ctx.farmId)
    )
    .first('later.id')
  return !!later
}

/**
 * Side effects of a breeding event on its animal, in the write transaction for
 * REST and sync push alike. Client mirror: applyEventLocally in
 * client/src/stores/breedingEvents.ts — keep the two in step.
 * - Status (STATUS_TRANSITIONS): only when no later status-changing event exists
 *   (a backfilled old event never overwrites the current status; same date =
 *   applies), and never for a sold or dead animal.
 * - Phase, whatever the date or status: a calving makes a cattle female a cow
 *   (life_phase_override = 'cow'); an insemination, bull service or positive
 *   preg check makes an uncalved one on Auto a heifer. Deleting the calving
 *   later does not undo it; an admin can change it in the animal form.
 * - Alert mutes: a calving, lambing, negative preg check or abortion ends the
 *   animal's mutes (a new cycle; PREGNANCY_END_EVENTS), whatever the date.
 * - Last calving date (Phase 29, `refreshCalving`): the farm day of the latest
 *   calving/lambing, recomputed when a birth event is added, moved, retyped or
 *   deleted; written only when it changed (a backfilled older calving changes nothing).
 * `eventType` is null when only the calving date is recomputed (delete, date edit).
 * Any change is one update of the animal, audited on the animal.
 */
async function applyStatusTransition(
  ctx: WriteContext,
  eventId: string,
  animalId: string,
  eventType: string | null,
  now: string,
  refreshCalving = false
) {
  // A new cycle starts: alert mutes of the old one end, whatever the event's date
  if (eventType && PREGNANCY_END_EVENTS.includes(eventType)) {
    await clearMutesForAnimal(ctx, animalId)
  }
  const status = eventType ? STATUS_TRANSITIONS[eventType] : undefined
  const heiferEvent = !!eventType && HEIFER_EVENTS.includes(eventType)
  if (!status && !heiferEvent && !refreshCalving) return
  const animal = await ctx
    .trx('animals as a')
    .leftJoin('species as sp', 'a.species_id', 'sp.id')
    .where('a.id', animalId)
    .where('a.farm_id', ctx.farmId)
    .select(
      'a.status',
      'a.life_phase_override',
      'a.sex',
      'a.last_calving_date',
      'sp.code as species_code'
    )
    .first()
  if (!animal) return
  // Cattle, or no species recorded (the app treats that as cattle)
  const cattleFemale =
    animal.sex === 'female' && (!animal.species_code || animal.species_code === 'cattle')

  const changes: Record<string, string | null> = {}
  if (
    status &&
    status !== animal.status &&
    !FINAL_STATUSES.includes(animal.status) &&
    !(await hasLaterStatusEvent(ctx, eventId, animalId))
  ) {
    changes.status = status
  }
  if (eventType === 'calving' && cattleFemale && animal.life_phase_override !== 'cow') {
    changes.life_phase_override = 'cow'
  } else if (heiferEvent && cattleFemale && !animal.life_phase_override) {
    // Only from Auto: never turns a cow (or a phase set by hand) back into a heifer
    changes.life_phase_override = 'heifer'
  }
  if (refreshCalving) {
    const day = await latestBirthDay(ctx, animalId)
    if (day !== dayOf(animal.last_calving_date)) changes.last_calving_date = day
  }
  if (!Object.keys(changes).length) return

  await ctx
    .trx('animals')
    .where({ id: animalId })
    .where('farm_id', ctx.farmId)
    .update({ ...changes, updated_at: now })
  const before: Record<string, unknown> = {
    status: animal.status,
    life_phase_override: animal.life_phase_override,
  }
  if ('last_calving_date' in changes) before.last_calving_date = dayOf(animal.last_calving_date)
  await audit(ctx, 'update', 'animal', animalId, {
    oldValues: before,
    newValues: { ...before, ...changes, _breeding_event: { id: eventId, event_type: eventType } },
  })
}

export async function create(ctx: WriteContext, input: Record<string, unknown>) {
  assertAllowed(ctx, { permission: PERMISSION })
  const value = validate(createSchema, decodeJson({ ...input }, jsonColumns))

  const existing = await findExistingForCreate(ctx, table, value.id, 'recorded_by')
  if (existing) return { created: false, row: parseRow(existing) }

  const animal = await findAnimal(ctx, value.animal_id, {
    femaleOnlyMessage: 'Cannot log breeding events for a male animal',
  })
  await assertValidSire(ctx, value.sire_id)

  const timings = await getBreedTimings(animal.breed_type_id, ctx.farmId, ctx.trx)
  const autoDates = calcDates(value.event_type, value.event_date, timings)

  // Farmer-entered calving date (preg check form) overrides the calculation
  if (value.expected_calving) {
    autoDates.expected_calving = value.expected_calving
    autoDates.expected_dry_off = value.expected_dry_off || null
  } else if (value.event_type === 'preg_check_positive' && !autoDates.expected_calving) {
    // The service of this pregnancy: on or before the check (a backfilled check must
    // not take a later one) and after the latest calving/abortion/negative check
    // before it (an earlier cycle's). Compared as instants in JS (MySQL gives
    // Dates, SQLite strings); few rows per cow.
    const checkMs = toMs(value.event_date)
    const rows = await ctx
      .trx(table)
      .where('farm_id', ctx.farmId)
      .where({ animal_id: value.animal_id })
      .whereIn('event_type', [...INSEMINATION_TYPES, ...PREGNANCY_END_EVENTS])
    const cycleStart = Math.max(
      -Infinity,
      ...rows
        .filter((e) => PREGNANCY_END_EVENTS.includes(e.event_type))
        .map((e) => toMs(e.event_date))
        .filter((ms) => ms <= checkMs)
    )
    const latestInsem = rows
      .filter((e) => INSEMINATION_TYPES.includes(e.event_type) && e.expected_calving)
      .filter((e) => toMs(e.event_date) <= checkMs && toMs(e.event_date) > cycleStart)
      .sort((a, b) => toMs(b.event_date) - toMs(a.event_date))[0]
    if (latestInsem) {
      autoDates.expected_calving = latestInsem.expected_calving
      autoDates.expected_dry_off = latestInsem.expected_dry_off
    }
  }

  const now = new Date().toISOString()
  const row = {
    id: value.id || randomUUID(),
    farm_id: ctx.farmId,
    animal_id: value.animal_id,
    event_type: value.event_type,
    event_date: value.event_date,
    sire_id: value.sire_id || null,
    semen_id: value.semen_id || null,
    inseminator: value.inseminator || null,
    heat_signs: value.heat_signs ? encodeJson(value.heat_signs) : null,
    preg_check_method: value.preg_check_method || null,
    calving_details: value.calving_details ? encodeJson(value.calving_details) : null,
    offspring_count: value.offspring_count ?? 1,
    cost: value.cost ?? null,
    notes: value.notes || null,
    ...autoDates,
    dismissed_at: value.dismissed_at ? now : null,
    dismissed_by: value.dismissed_at ? ctx.user.id : null,
    dismiss_reason:
      value.dismissed_at || value.dismissed_alerts?.length ? value.dismiss_reason || null : null,
    dismissed_alerts: value.dismissed_alerts?.length ? encodeJson(value.dismissed_alerts) : null,
    recorded_by: ctx.user.id,
    created_at: now,
    updated_at: now,
  }
  await ctx.trx(table).insert(row)
  await applyStatusTransition(
    ctx,
    row.id,
    value.animal_id,
    value.event_type,
    now,
    isBirth(value.event_type)
  )
  await audit(ctx, 'create', AUDIT_TYPE, row.id, {
    newValues: { ...row, ...noTzMarker(input.event_date) },
  })
  return { created: true, row: parseRow({ ...row }) }
}

/**
 * Diff-based update. Dismissing is open to anyone who can log breeding;
 * every other field change is admin-only (same as the REST routes).
 * Dismissed alerts are added to the stored list, never removed. A patch that
 * only dismisses is never refused as stale: a device that dismissed offline
 * (or whose first try reached the server on a weak signal) must not lose it
 * because the event changed meanwhile.
 */
export async function update(
  ctx: WriteContext,
  id: string,
  patch: Record<string, unknown>,
  options: { baseUpdatedAt?: string | null } = {}
) {
  assertAllowed(ctx, { permission: PERMISSION })
  const existing = await findInFarm(ctx, table, id, 'Breeding event not found')

  const decoded = decodeJson({ ...patch }, jsonColumns)
  const current = decodeJson({ ...existing }, jsonColumns)
  // Validate only what changed (cached full records carry unchanged fields)
  const value = validate(updateSchema, changedFields(current, decoded), { partial: true })
  const changes = changedFields(current, value)
  const wantsDismiss = !!decoded.dismissed_at && !existing.dismissed_at
  const incomingAlerts = validate(Joi.object({ dismissed_alerts: dismissedAlertsSchema }), {
    dismissed_alerts: decoded.dismissed_alerts ?? null,
  }).dismissed_alerts
  const storedAlerts = unionAlerts(current.dismissed_alerts, [])
  const mergedAlerts = unionAlerts(storedAlerts, incomingAlerts)
  const wantsAlertDismiss = mergedAlerts.length > storedAlerts.length
  const dismissing = wantsDismiss || wantsAlertDismiss

  if (Object.keys(changes).length) assertNotStale(existing, options.baseUpdatedAt)
  if (!Object.keys(changes).length && !dismissing) return parseRow({ ...existing })
  if (Object.keys(changes).length && !isAdmin(ctx.user)) {
    throw new DomainError(403, 'Admin access required')
  }

  const now = new Date().toISOString()
  const updates: Record<string, unknown> = { updated_at: now }

  if (Object.keys(changes).length) {
    const eventType = changes.event_type ?? existing.event_type
    if ('event_type' in changes || 'event_date' in changes) {
      const animal = await ctx
        .trx('animals')
        .where({ id: existing.animal_id })
        .where('farm_id', ctx.farmId)
        .first()
      const timings = await getBreedTimings(animal?.breed_type_id, ctx.farmId, ctx.trx)
      const dates: Partial<Record<string, string | null>> = calcDates(
        eventType,
        changes.event_date ?? existing.event_date,
        timings
      )
      // A positive check's calving/dry-off came from the farmer or the service
      // before it, not from its own date: keep them unless the patch sets them
      if (eventType === 'preg_check_positive') {
        delete dates.expected_calving
        delete dates.expected_dry_off
      }
      Object.assign(updates, dates)
    }
    if ('sire_id' in changes) await assertValidSire(ctx, changes.sire_id)
    for (const [key, val] of Object.entries(changes)) {
      if (key === 'calving_details') updates.calving_details = val ? encodeJson(val) : null
      else if (key === 'offspring_count') updates.offspring_count = val
      else if (key === 'cost') updates.cost = val ?? null
      else updates[key] = val || null
    }
  }

  if (dismissing) {
    if (wantsDismiss) updates.dismissed_at = now
    if (wantsAlertDismiss) updates.dismissed_alerts = encodeJson(mergedAlerts)
    updates.dismissed_by = ctx.user.id
    // A second dismiss without a reason keeps the first one's
    updates.dismiss_reason = (decoded.dismiss_reason as string) || existing.dismiss_reason || null
  }

  await ctx.trx(table).where({ id }).where('farm_id', ctx.farmId).update(updates)
  // A birth event moved, or an event became or stopped being one: the last calving follows
  const refreshCalving =
    ('event_type' in changes || 'event_date' in changes) &&
    (isBirth(existing.event_type) || isBirth(changes.event_type))
  if (changes.event_type || refreshCalving) {
    await applyStatusTransition(
      ctx,
      id,
      existing.animal_id,
      changes.event_type || null,
      now,
      refreshCalving
    )
  }
  const updated = { ...existing, ...updates }
  await audit(
    ctx,
    dismissing && !Object.keys(changes).length ? 'dismiss' : 'update',
    AUDIT_TYPE,
    id,
    {
      oldValues: existing,
      newValues: { ...updated, ...('event_date' in changes ? noTzMarker(patch.event_date) : {}) },
    }
  )
  return parseRow(updated)
}

export async function dismiss(ctx: WriteContext, id: string, input: unknown) {
  const { reason, alert_type: alertType } = validate(dismissSchema, input || {})
  if (alertType) return update(ctx, id, { dismissed_alerts: [alertType], dismiss_reason: reason })
  return update(ctx, id, { dismissed_at: new Date().toISOString(), dismiss_reason: reason })
}

/** One alert of each event; returns how many events changed. One audit entry. */
async function dismissAlertsBatch(
  ctx: WriteContext,
  items: Array<{ id: string; alert_type: string }>,
  reason: string | null | undefined
) {
  const now = new Date().toISOString()
  const ids = [...new Set(items.map((i) => i.id))]
  const rows = await ctx.trx(table).where('farm_id', ctx.farmId).whereIn('id', ids)
  let dismissed = 0
  for (const row of rows) {
    const stored = unionAlerts(decodeJson({ ...row }, jsonColumns).dismissed_alerts, [])
    const merged = unionAlerts(
      stored,
      items.filter((i) => i.id === row.id).map((i) => i.alert_type)
    )
    if (merged.length === stored.length) continue
    await ctx
      .trx(table)
      .where({ id: row.id })
      .where('farm_id', ctx.farmId)
      .update({
        dismissed_alerts: encodeJson(merged),
        dismissed_by: ctx.user.id,
        dismiss_reason: reason || row.dismiss_reason || null,
        updated_at: now,
      })
    dismissed++
  }
  await audit(ctx, 'dismiss', AUDIT_TYPE, ids[0], {
    newValues: { items, reason: reason || null, dismissed_count: dismissed },
  })
  return dismissed
}

export async function dismissBatch(ctx: WriteContext, input: unknown) {
  assertAllowed(ctx, { permission: PERMISSION })
  const { ids, items, reason } = validate(dismissBatchSchema, input)
  if (items) return dismissAlertsBatch(ctx, items, reason)
  const now = new Date().toISOString()
  const dismissed = await ctx
    .trx(table)
    .where('farm_id', ctx.farmId)
    .whereIn('id', ids)
    .whereNull('dismissed_at')
    .update({
      dismissed_at: now,
      dismissed_by: ctx.user.id,
      dismiss_reason: reason || null,
      updated_at: now,
    })
  await audit(ctx, 'dismiss', AUDIT_TYPE, ids[0], {
    newValues: { ids, reason: reason || null, dismissed_count: dismissed },
  })
  return dismissed
}

// ── Breed timings changed: move the dates of open cycles (Phase 25) ──────────

const TIMING_FIELDS = ['heat_cycle_days', 'preg_check_days', 'gestation_days', 'dry_off_days']
const ALERT_OF_DATE: Record<string, string> = {
  expected_next_heat: 'heat',
  expected_preg_check: 'preg_check',
  expected_calving: 'calving',
  expected_dry_off: 'dry_off',
}
const DATE_FIELDS = Object.keys(ALERT_OF_DATE)
const RECALC_TYPES = ['heat_observed', ...INSEMINATION_TYPES]

const day10 = (value: unknown): string | null =>
  value == null || value === ''
    ? null
    : value instanceof Date
      ? value.toISOString().slice(0, 10)
      : String(value).slice(0, 10)
const toIso = (value: unknown) => (value instanceof Date ? value.toISOString() : String(value))

// What calcDates uses when a breed leaves a timing empty
const TIMING_DEFAULTS: Record<string, number> = {
  heat_cycle_days: 21,
  preg_check_days: 35,
  gestation_days: 283,
  dry_off_days: 60,
}

/** Did any of the four timings that are stored on events change (empty = the default)? */
export function timingsChanged(before: Record<string, any>, after: Record<string, any>) {
  const value = (row: Record<string, any>, f: string) =>
    row?.[f] == null || row[f] === '' ? TIMING_DEFAULTS[f] : Number(row[f])
  return TIMING_FIELDS.some((f) => value(before, f) !== value(after, f))
}

interface RecalcOptions {
  breedTypeId?: string
  animalId?: string
  oldTimings: Record<string, any>
  newTimings: Record<string, any>
  dryRun?: boolean
}

interface RecalcEvent {
  id: string
  animal_id: string
  tag_number: string
  event_type: string
  changes: Record<string, [string | null, string | null]>
}

/**
 * Move the dates of every open cycle when the breed timings change: animals of the
 * breed (or one animal), not deleted, not sold/dead; open cycle = its events after
 * its latest calving, lambing, abortion or negative check. A date moves only when it
 * still equals what the old timings gave (a date typed by hand is kept). A positive
 * check's calving and dry-off follow its service the same way. A moved date lifts
 * the dismissal of that alert (a new date is a new reminder). Changed rows get a
 * new updated_at (devices pull them) and one audit entry each.
 * @returns changed events, animals, how many dates were kept per field, and the list
 */
export async function recalcOpenCycles(ctx: WriteContext, options: RecalcOptions) {
  const { breedTypeId, animalId, oldTimings, newTimings, dryRun = false } = options
  if (!breedTypeId && !animalId) throw new Error('recalcOpenCycles needs a breed or an animal')
  // A whole breed: admin (breed settings). One animal: its caller checked the
  // animal permission (a worker who may manage animals may change her breed).
  if (!animalId) assertAllowed(ctx, { adminOnly: true })

  const animalsQuery = ctx
    .trx('animals')
    .where('farm_id', ctx.farmId)
    .whereNull('deleted_at')
    .whereNotIn('status', ['sold', 'dead'])
  if (animalId) animalsQuery.where('id', animalId)
  else animalsQuery.where('breed_type_id', breedTypeId)
  const animals = await animalsQuery.clone().select('id', 'tag_number')
  const tagOf = new Map(animals.map((a: any) => [a.id, a.tag_number]))
  const result = {
    changed: 0,
    animals: 0,
    kept: Object.fromEntries(DATE_FIELDS.map((f) => [f, 0])) as Record<string, number>,
    events: [] as RecalcEvent[],
  }
  if (!animals.length) return result

  const rows = await ctx
    .trx(table)
    .where('farm_id', ctx.farmId)
    .whereIn('animal_id', animalsQuery.clone().select('id'))
  const byAnimal = new Map<string, any[]>()
  for (const row of rows) {
    if (!byAnimal.has(row.animal_id)) byAnimal.set(row.animal_id, [])
    byAnimal.get(row.animal_id)!.push(row)
  }

  const now = new Date().toISOString()
  const changedAnimals = new Set<string>()
  for (const [aid, list] of byAnimal) {
    const cycleStart = Math.max(
      -Infinity,
      ...list
        .filter((e) => PREGNANCY_END_EVENTS.includes(e.event_type))
        .map((e) => toMs(e.event_date))
    )
    const open = list
      .filter((e) => toMs(e.event_date) > cycleStart)
      .sort((a, b) => toMs(a.event_date) - toMs(b.event_date))
    const oldOf = (e: any) => calcDates(e.event_type, toIso(e.event_date), oldTimings)
    const newOf = (e: any) => calcDates(e.event_type, toIso(e.event_date), newTimings)

    for (const e of open) {
      let target: { old: Record<string, any>; next: Record<string, any> } | null = null
      let fields = DATE_FIELDS
      if (RECALC_TYPES.includes(e.event_type)) {
        target = { old: oldOf(e), next: newOf(e) }
      } else if (e.event_type === 'preg_check_positive') {
        // Its calving and dry-off came from the service of this pregnancy
        const service = open
          .filter(
            (s) =>
              INSEMINATION_TYPES.includes(s.event_type) &&
              s.expected_calving &&
              toMs(s.event_date) <= toMs(e.event_date)
          )
          .pop()
        if (service) target = { old: oldOf(service), next: newOf(service) }
        fields = ['expected_calving', 'expected_dry_off']
      }
      if (!target) continue

      const changes: Record<string, [string | null, string | null]> = {}
      for (const f of fields) {
        const stored = day10(e[f])
        if (stored == null) continue
        if (stored === target.old[f]) {
          if (target.next[f] !== stored) changes[f] = [stored, target.next[f]]
        } else if (stored !== target.next[f]) {
          result.kept[f]++
        }
      }
      if (!Object.keys(changes).length) continue

      result.changed++
      changedAnimals.add(aid)
      result.events.push({
        id: e.id,
        animal_id: aid,
        tag_number: String(tagOf.get(aid) ?? ''),
        event_type: e.event_type,
        changes,
      })
      if (dryRun) continue

      const updates: Record<string, unknown> = { updated_at: now }
      for (const [f, [, next]] of Object.entries(changes)) updates[f] = next
      const moved = Object.keys(changes).map((f) => ALERT_OF_DATE[f])
      const dismissed = unionAlerts(decodeJson({ ...e }, jsonColumns).dismissed_alerts, [])
      const still = dismissed.filter((type) => !moved.includes(type))
      if (still.length !== dismissed.length) {
        updates.dismissed_alerts = still.length ? encodeJson(still) : null
      }
      await ctx.trx(table).where({ id: e.id }).where('farm_id', ctx.farmId).update(updates)
      await audit(ctx, 'update', AUDIT_TYPE, e.id, {
        oldValues: Object.fromEntries(Object.entries(changes).map(([f, [old]]) => [f, old])),
        newValues: {
          ...Object.fromEntries(Object.entries(changes).map(([f, [, next]]) => [f, next])),
          ...('dismissed_alerts' in updates ? { dismissed_alerts: still } : {}),
          _breed_settings_change: breedTypeId ?? null,
          ...(animalId ? { _animal_breed_change: animalId } : {}),
        },
      })
    }
  }
  result.animals = changedAnimals.size
  return result
}

export async function remove(ctx: WriteContext, id: string) {
  assertAllowed(ctx, { adminOnly: true })
  const existing = await findInFarm(ctx, table, id, 'Breeding event not found')
  await ctx.trx(table).where({ id }).where('farm_id', ctx.farmId).delete()
  await recordTombstone(ctx, entityType, id)
  await audit(ctx, 'delete', AUDIT_TYPE, id, { oldValues: existing })
  if (isBirth(existing.event_type)) {
    await applyStatusTransition(ctx, id, existing.animal_id, null, new Date().toISOString(), true)
  }
}

module.exports = {
  entityType,
  table,
  softDelete,
  jsonColumns,
  readPermission,
  createSchema,
  dismissBatchSchema,
  parseRow,
  create,
  update,
  dismiss,
  dismissBatch,
  remove,
  recalcOpenCycles,
  timingsChanged,
}
