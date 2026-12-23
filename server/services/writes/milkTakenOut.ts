// ── Milk taken out: the only write path (REST + sync) ────────────
// Phase 29 part B: milk taken out of a session's usable milk (bigger calves, household
// use, spilled or spoiled, other), not tied to a cow. Usable milk = milk given −
// withdrawal − calf − taken out. Several per session are normal (no unique rule): the
// list names who added each one, so a double entry shows.
import { randomUUID } from 'crypto'
const Joi = require('joi')
const { DomainError, validate } = require('./context')
const { assertAllowed, assertOwnerOrAdmin } = require('./policy')
const { findInFarm, findExistingForCreate, assertNotStale, changedFields } = require('./lookups')
const { recordTombstone } = require('./tombstones')
const { audit } = require('./audit')
const { MILK_SESSIONS } = require('../../helpers/milkSessions')
const { MILK_PULL_WINDOW_DAYS } = require('./milkRecords')
import type { WriteContext } from './context'

export const entityType = 'milkTakenOut'
export const table = 'milk_taken_out'
export const softDelete = false
export const jsonColumns: string[] = []
export const readPermission = 'can_record_milk'
// Same history on the device as milk records
export const pullWindow = { column: 'recording_date', days: MILK_PULL_WINDOW_DAYS }

const PERMISSION = 'can_record_milk'
const AUDIT_TYPE = 'milk_taken_out'
export const TAKEN_OUT_REASONS = ['calves', 'household', 'spoiled', 'other'] as const

const litres = Joi.number().precision(2).greater(0).max(9999.99)
const reason = Joi.string().valid(...TAKEN_OUT_REASONS)
const note = Joi.string().trim().max(255).allow('', null)

export const createSchema = Joi.object({
  id: Joi.string().uuid(),
  recording_date: Joi.string().isoDate().required(),
  session: Joi.string()
    .valid(...MILK_SESSIONS)
    .required(),
  litres: litres.required(),
  reason: reason.required(),
  note,
})

// Date and session can't change: delete and add again
export const updateSchema = Joi.object({
  litres,
  reason,
  note,
})

const roundLitres = (v: unknown) => Math.round(Number(v) * 100) / 100

/** `other` needs a note saying what it was. */
function assertNote(row: { reason?: string; note?: string | null }): void {
  if (row.reason === 'other' && !String(row.note ?? '').trim()) {
    throw new DomainError(400, 'A note is required when the reason is "other"', {
      code: 'NOTE_REQUIRED',
      body: { code: 'NOTE_REQUIRED' },
    })
  }
}

export async function create(ctx: WriteContext, input: Record<string, unknown>) {
  assertAllowed(ctx, { permission: PERMISSION })
  const value = validate(createSchema, input)

  const existing = await findExistingForCreate(ctx, table, value.id, 'recorded_by')
  if (existing) return { created: false, row: existing }

  assertNote(value)
  const now = new Date().toISOString()
  const row = {
    id: value.id || randomUUID(),
    farm_id: ctx.farmId,
    recording_date: String(value.recording_date).slice(0, 10),
    session: value.session,
    litres: roundLitres(value.litres),
    reason: value.reason,
    note: value.note || null,
    recorded_by: ctx.user.id,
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
  options: { baseUpdatedAt?: string | null } = {}
) {
  assertAllowed(ctx, { permission: PERMISSION })
  const existing = await findInFarm(ctx, table, id, 'Milk taken out not found')
  assertOwnerOrAdmin(ctx, existing, 'recorded_by', 'Not authorised to edit this entry')
  assertNotStale(existing, options.baseUpdatedAt)

  const value = validate(updateSchema, patch, { partial: true })
  if (value.litres !== undefined) value.litres = roundLitres(value.litres)
  if (value.note !== undefined) value.note = value.note || null
  // Checked on the row as it will be: a note cleared on an `other` entry is refused too
  assertNote({ ...existing, ...value })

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
  const existing = await findInFarm(ctx, table, id, 'Milk taken out not found')
  assertOwnerOrAdmin(ctx, existing, 'recorded_by', 'Not authorised to delete this entry')
  await ctx.trx(table).where({ id }).where('farm_id', ctx.farmId).delete()
  await recordTombstone(ctx, entityType, id)
  await audit(ctx, 'delete', AUDIT_TYPE, id, { oldValues: existing })
}

module.exports = {
  entityType,
  table,
  softDelete,
  jsonColumns,
  readPermission,
  pullWindow,
  TAKEN_OUT_REASONS,
  createSchema,
  updateSchema,
  create,
  update,
  remove,
}
