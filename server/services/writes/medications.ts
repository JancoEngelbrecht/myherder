// ── Medications: the only write path (REST + sync) ───────────────
import { randomUUID } from 'crypto'
const Joi = require('joi')
const { validate } = require('./context')
const { assertAllowed } = require('./policy')
const { findInFarm, findExistingForCreate, assertNotStale, changedFields } = require('./lookups')
const { audit } = require('./audit')
const { recalcWithdrawals } = require('./treatments')
import type { WriteContext } from './context'

export const entityType = 'medications'
export const table = 'medications'
export const softDelete = false
export const jsonColumns: string[] = []
export const readPermission = 'can_log_treatments'

const PERMISSION = 'can_manage_medications'
const AUDIT_TYPE = 'medication'
const WITHDRAWAL_FIELDS = [
  'withdrawal_milk_hours',
  'withdrawal_milk_days',
  'withdrawal_meat_hours',
  'withdrawal_meat_days',
]

export const schema = Joi.object({
  id: Joi.string().uuid(),
  name: Joi.string().max(100).required(),
  active_ingredient: Joi.string().max(100).allow('', null),
  withdrawal_milk_hours: Joi.number().integer().min(0).required(),
  withdrawal_milk_days: Joi.number().integer().min(0).default(0),
  withdrawal_meat_hours: Joi.number().integer().min(0).default(0),
  withdrawal_meat_days: Joi.number().integer().min(0).required(),
  default_dosage: Joi.number().precision(4).min(0).allow(null),
  unit: Joi.string().max(20).allow('', null),
  notes: Joi.string().max(2000).allow('', null),
  is_active: Joi.boolean().truthy(1).falsy(0).default(true),
})

export async function create(ctx: WriteContext, input: Record<string, unknown>) {
  assertAllowed(ctx, { permission: PERMISSION })
  const value = validate(schema, input)
  const existing = await findExistingForCreate(ctx, table, value.id)
  if (existing) return { created: false, row: existing }

  const now = new Date().toISOString()
  const row = {
    ...value,
    id: value.id || randomUUID(),
    farm_id: ctx.farmId,
    created_at: now,
    updated_at: now,
  }
  await ctx.trx(table).insert(row)
  await audit(ctx, 'create', AUDIT_TYPE, row.id, { newValues: row })
  return { created: true, row }
}

export async function update(
  ctx: WriteContext,
  id: string,
  patch: Record<string, unknown>,
  options: { baseUpdatedAt?: string | null; action?: string } = {}
) {
  assertAllowed(ctx, { permission: PERMISSION })
  const existing = await findInFarm(ctx, table, id, 'Medication not found')
  assertNotStale(existing, options.baseUpdatedAt)

  // Validate only what changed — unchanged fields from a cached full record
  // (e.g. a MySQL date re-serialised as ISO) must not fail validation
  const value = validate(schema, changedFields(existing, patch), { partial: true })
  delete value.id
  const changes = changedFields(existing, value)
  if (!Object.keys(changes).length) return existing

  const updates = { ...changes, updated_at: new Date().toISOString() }
  await ctx.trx(table).where({ id }).where('farm_id', ctx.farmId).update(updates)
  const updated = await ctx.trx(table).where({ id }).where('farm_id', ctx.farmId).first()
  await audit(ctx, options.action || 'update', AUDIT_TYPE, id, {
    oldValues: existing,
    newValues: updated,
  })
  // Phase 27: a changed withdrawal time moves running withdrawals (same transaction)
  if (!WITHDRAWAL_FIELDS.some((field) => field in changes)) return updated
  const recalc = await recalcWithdrawals(ctx, id)
  // The sync push stores the row on the device: only REST gets the extra field
  return ctx.source === 'rest' ? { ...updated, withdrawal_recalc: recalc } : updated
}

/** Medications are never hard-deleted — treatments reference them. Delete = deactivate. */
export function remove(ctx: WriteContext, id: string) {
  return update(ctx, id, { is_active: false }, { action: 'deactivate' })
}

module.exports = {
  entityType,
  table,
  softDelete,
  jsonColumns,
  readPermission,
  schema,
  create,
  update,
  remove,
}
