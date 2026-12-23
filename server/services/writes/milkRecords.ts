// ── Milk records: the only write path (REST + sync) ──────────────
import { randomUUID } from 'crypto'
const Joi = require('joi')
const { DomainError, validate } = require('./context')
const { assertAllowed, assertOwnerOrAdmin, isAdmin } = require('./policy')
const {
  findAnimal,
  findInFarm,
  findExistingForCreate,
  assertNotStale,
  changedFields,
} = require('./lookups')
const { recordTombstone } = require('./tombstones')
const { audit } = require('./audit')
const { MILK_SESSIONS } = require('../../helpers/milkSessions')
import type { WriteContext } from './context'

export const entityType = 'milkRecords'
export const table = 'milk_records'
export const softDelete = false
export const jsonColumns: string[] = []
export const readPermission = 'can_record_milk'
/**
 * Days of milk history every sync pull sends to the phone; older history stays online-only.
 * Raising it needs phones to do a full pull (incremental pulls do not backfill the extra days).
 */
export const MILK_PULL_WINDOW_DAYS = 90
export const pullWindow = { column: 'recording_date', days: MILK_PULL_WINDOW_DAYS }

const PERMISSION = 'can_record_milk'
const AUDIT_TYPE = 'milk_record'
export const VALID_SESSIONS: string[] = MILK_SESSIONS
/**
 * What happened to a milking's milk (Phase 29). NULL = normal milk. `used`: calved
 * recently, the worker chose Use; `calf`: it went to the calf; `withdrawal`: medicine.
 * Invariant kept here only: milk_discarded is true exactly for `calf` and `withdrawal`,
 * so usable milk is `milk_discarded = false` in every query.
 */
export const MILK_USES = ['used', 'calf', 'withdrawal'] as const
const DISCARDING_USES = new Set(['calf', 'withdrawal'])
const milkUseSchema = Joi.string()
  .valid(...MILK_USES)
  .allow(null)

export const createSchema = Joi.object({
  id: Joi.string().uuid(),
  animal_id: Joi.string().uuid().required(),
  session: Joi.string()
    .valid(...VALID_SESSIONS)
    .required(),
  litres: Joi.number().precision(2).min(0).max(999.99).required(),
  recording_date: Joi.string().isoDate().required(),
  session_time: Joi.string()
    .pattern(/^\d{2}:\d{2}$/)
    .allow(null, '')
    .default(null),
  milk_discarded: Joi.boolean().truthy(1).falsy(0).default(false),
  discard_reason: Joi.string().max(255).allow('', null),
  notes: Joi.string().max(2000).allow('', null),
  // Lab bottle number for this milking: trimmed, stored in capitals (what the screen
  // shows and the lab sheet prints); '' and blanks are stored as NULL
  sample_number: Joi.string().trim().uppercase().max(20).allow('', null),
  milk_use: milkUseSchema,
  // When the phone captured the value (not stored). Offline records sync later,
  // and withdrawal must be judged at capture time, not at sync time.
  captured_at: Joi.string().isoDate().allow(null),
})

export const updateSchema = Joi.object({
  litres: Joi.number().precision(2).min(0).max(999.99),
  milk_discarded: Joi.boolean().truthy(1).falsy(0),
  discard_reason: Joi.string().max(255).allow('', null),
  notes: Joi.string().max(2000).allow('', null),
  // Lab bottle number for this milking: trimmed, stored in capitals (what the screen
  // shows and the lab sheet prints); '' and blanks are stored as NULL
  sample_number: Joi.string().trim().uppercase().max(20).allow('', null),
  milk_use: milkUseSchema,
})

const toIso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v))

const roundLitres = (litres: unknown) => Math.round(Number(litres) * 100) / 100

/** Capture moment for the withdrawal check: the phone's time, never in the future. */
function captureMoment(capturedAt: unknown): string {
  const now = Date.now()
  const at = typeof capturedAt === 'string' ? Date.parse(capturedAt) : NaN
  return new Date(Number.isNaN(at) ? now : Math.min(at, now)).toISOString()
}

/**
 * The milk use a save ends with, and its discard flag (the input rules of
 * plans/usable-milk.md): a sent `milk_use` decides; without one (an older app) a
 * discarded milking is a withdrawal, and `milk_discarded: false` keeps an existing
 * calf/used choice (an old app resends false with every litres edit). Leaving
 * withdrawal clears its reason; calf milk has none (screens translate the use).
 * Mutates `value`. Returns false when the patch does not touch the use or the flag.
 */
function resolveMilkUse(value: Record<string, any>, existing?: Record<string, any>): boolean {
  let use: string | null
  if (value.milk_use !== undefined) use = value.milk_use
  else if (value.milk_discarded === true) use = 'withdrawal'
  else if (value.milk_discarded === false) {
    use = existing && ['calf', 'used'].includes(existing.milk_use) ? existing.milk_use : null
  } else return false
  value.milk_use = use
  value.milk_discarded = DISCARDING_USES.has(use as string)
  if (use !== 'withdrawal') value.discard_reason = null
  return true
}

/**
 * Milk from an animal on milk withdrawal at the moment it was captured is
 * always discarded: treated at or before `at`, withdrawal not yet over. Withdrawal
 * wins over calf milk and Use. Mutates `value` (milk_use, milk_discarded,
 * discard_reason) when a withdrawal applies.
 */
async function applyWithdrawalFlag(
  ctx: WriteContext,
  animalId: string,
  value: Record<string, any>,
  at: string
): Promise<void> {
  if (value.milk_use === 'withdrawal') return
  const withdrawal = await ctx
    .trx('treatments')
    .where('farm_id', ctx.farmId)
    .where('animal_id', animalId)
    .where('treatment_date', '<=', at)
    .where('withdrawal_end_milk', '>', at)
    .orderBy('withdrawal_end_milk', 'desc')
    .first()
  if (!withdrawal) return
  const end = withdrawal.withdrawal_end_milk
  const endDate = (end instanceof Date ? end.toISOString() : String(end)).slice(0, 10)
  value.milk_use = 'withdrawal'
  value.milk_discarded = true
  value.discard_reason = value.discard_reason || `Medication withdrawal until ${endDate}`
}

export async function create(ctx: WriteContext, input: Record<string, unknown>) {
  assertAllowed(ctx, { permission: PERMISSION })
  const value = validate(createSchema, input)

  const existing = await findExistingForCreate(ctx, table, value.id, 'recorded_by')
  if (existing) return { created: false, row: existing }

  await findAnimal(ctx, value.animal_id, {
    femaleOnlyMessage: 'Cannot record milk for a male animal',
  })

  // One record per cow / session / day (matches the DB unique key)
  const duplicate = await ctx
    .trx('milk_records as mr')
    .leftJoin('users as u', 'mr.recorded_by', 'u.id')
    .where('mr.farm_id', ctx.farmId)
    .where({
      'mr.animal_id': value.animal_id,
      'mr.session': value.session,
      'mr.recording_date': value.recording_date,
    })
    .select('mr.*', 'u.full_name as recorded_by_name')
    .first()
  if (duplicate) {
    const { recorded_by_name, ...serverRow } = duplicate
    throw new DomainError(
      409,
      `Record already exists for this cow/session/date (recorded by ${recorded_by_name || 'unknown'})`,
      { data: serverRow, body: { id: duplicate.id, recorded_by_name } }
    )
  }

  resolveMilkUse(value)
  await applyWithdrawalFlag(ctx, value.animal_id, value, captureMoment(value.captured_at))

  const now = new Date().toISOString()
  const row = {
    id: value.id || randomUUID(),
    farm_id: ctx.farmId,
    animal_id: value.animal_id,
    recorded_by: ctx.user.id,
    session: value.session,
    litres: roundLitres(value.litres),
    recording_date: value.recording_date,
    session_time: value.session_time || null,
    milk_discarded: value.milk_discarded,
    discard_reason: value.discard_reason || null,
    milk_use: value.milk_use ?? null,
    notes: value.notes || null,
    sample_number: value.sample_number || null,
    created_at: now,
    updated_at: now,
  }
  await ctx.trx(table).insert(row)
  await audit(ctx, 'create', AUDIT_TYPE, row.id, { newValues: row })
  return { created: true, row }
}

/**
 * Milk stored as withdrawal milk stays withdrawal milk (it may have been marked after it was
 * saved, by a treatment or a longer withdrawal, which the check at `created_at` can't see):
 * only an admin may take it out. Others' changes of the use leave it, reason included.
 */
function keepWithdrawal(
  ctx: WriteContext,
  existing: Record<string, any>,
  value: Record<string, any>
): void {
  if (existing.milk_use !== 'withdrawal' || value.milk_use === 'withdrawal') return
  if (isAdmin(ctx.user)) return
  value.milk_use = 'withdrawal'
  value.milk_discarded = true
  delete value.discard_reason
}

// Anyone who records milk may set these on any milking: the lab bottle number, and
// whether the milk went to the calf or was used (Phase 29)
const OPEN_FIELDS = new Set(['sample_number', 'milk_use'])

/** The patch changes only fields any milker may set. */
function isOpenPatch(patch: Record<string, unknown>): boolean {
  const keys = Object.keys(patch || {})
  return keys.length > 0 && keys.every((k) => OPEN_FIELDS.has(k))
}

export async function update(
  ctx: WriteContext,
  id: string,
  patch: Record<string, unknown>,
  options: { baseUpdatedAt?: string | null } = {}
) {
  assertAllowed(ctx, { permission: PERMISSION })
  const existing = await findInFarm(ctx, table, id, 'Milk record not found')
  // Anyone who records milk may label any milking's lab bottle and choose Calf or Use;
  // litres and the discard flag stay with the person who recorded it (or an admin)
  if (!isOpenPatch(patch)) {
    assertOwnerOrAdmin(ctx, existing, 'recorded_by', 'Not authorised to edit this record')
  }
  assertNotStale(existing, options.baseUpdatedAt)

  const value = validate(updateSchema, patch, { partial: true })
  if (value.litres !== undefined) value.litres = roundLitres(value.litres)
  if (value.sample_number !== undefined) value.sample_number = value.sample_number || null
  // The milk use can't leave withdrawal while the animal is still on it: judged at the
  // time the record was first saved, like the original value
  if (resolveMilkUse(value, existing)) {
    keepWithdrawal(ctx, existing, value)
    await applyWithdrawalFlag(
      ctx,
      existing.animal_id,
      value,
      captureMoment(toIso(existing.created_at))
    )
  }

  const changes = changedFields(existing, value)
  if (!Object.keys(changes).length) return existing

  const updates = { ...changes, updated_at: new Date().toISOString() }
  await ctx.trx(table).where({ id }).where('farm_id', ctx.farmId).update(updates)
  const updated = { ...existing, ...updates }
  await audit(ctx, 'update', AUDIT_TYPE, id, { oldValues: existing, newValues: updated })
  return updated
}

export async function remove(ctx: WriteContext, id: string) {
  assertAllowed(ctx, { permission: PERMISSION })
  const existing = await findInFarm(ctx, table, id, 'Milk record not found')
  assertOwnerOrAdmin(ctx, existing, 'recorded_by', 'Not authorised to delete this record')
  await ctx.trx(table).where({ id }).where('farm_id', ctx.farmId).delete()
  await recordTombstone(ctx, entityType, id)
  await audit(ctx, 'delete', AUDIT_TYPE, id, { oldValues: existing })
}

/**
 * A withdrawal got longer (Phase 27 medicine change; Phase 28 treatment edit): the
 * animal's milk recorded from `fromDate` to the day of `milkEnd` (whole edge days:
 * the safe side) that is not yet discarded is marked discarded. Never un-discards.
 * Calf milk in it becomes withdrawal milk too (withdrawal wins), but it was not usable
 * before, so it is not returned. A system action: no owner check. Returns the rows
 * that were usable and are now discarded.
 */
export async function discardForWithdrawal(
  ctx: WriteContext,
  options: { animalId: string; fromDate: string; milkEnd: string; source: string }
): Promise<Array<Record<string, any>>> {
  const endDate = options.milkEnd.slice(0, 10)
  const fromDate = options.fromDate.slice(0, 10)
  if (fromDate > endDate) return []
  const rows = await ctx
    .trx(table)
    .where('farm_id', ctx.farmId)
    .where('animal_id', options.animalId)
    .whereBetween('recording_date', [fromDate, endDate])
    .where((q: any) => q.where('milk_discarded', false).orWhere('milk_use', 'calf'))
    .orderBy('recording_date')
    .orderBy('id')
  if (!rows.length) return []
  const updates = {
    milk_discarded: true,
    milk_use: 'withdrawal',
    discard_reason: `Medication withdrawal until ${endDate}`,
    updated_at: new Date().toISOString(),
  }
  const ids = rows.map((row: any) => row.id)
  for (let i = 0; i < ids.length; i += 200) {
    await ctx
      .trx(table)
      .where('farm_id', ctx.farmId)
      .whereIn('id', ids.slice(i, i + 200))
      .update(updates)
  }
  for (const row of rows) {
    await audit(ctx, 'update', AUDIT_TYPE, row.id, {
      oldValues: {
        milk_discarded: row.milk_discarded,
        milk_use: row.milk_use ?? null,
        discard_reason: row.discard_reason,
      },
      newValues: { ...updates, _withdrawal_change: options.source },
    })
  }
  return rows.filter((row: any) => !row.milk_discarded).map((row: any) => ({ ...row, ...updates }))
}

module.exports = {
  entityType,
  table,
  softDelete,
  jsonColumns,
  readPermission,
  pullWindow,
  MILK_PULL_WINDOW_DAYS,
  VALID_SESSIONS,
  MILK_USES,
  createSchema,
  updateSchema,
  create,
  update,
  remove,
  discardForWithdrawal,
}
