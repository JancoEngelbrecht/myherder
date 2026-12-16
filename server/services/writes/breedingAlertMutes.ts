// ── Breeding alert mutes: the only write path (REST + sync) ──────
// "Stop phone alerts of this type for this animal." The in-app list still shows
// the animal, with a muted badge. A mute's id is derived from animal + alert type
// (uuidv5), so two phones muting the same thing offline create one row.
const Joi = require('joi')
const { DomainError, validate } = require('./context')
const { assertAllowed } = require('./policy')
const { findAnimal, findInFarm } = require('./lookups')
const { recordTombstone } = require('./tombstones')
const { audit } = require('./audit')
const { MUTE_NS } = require('../../helpers/constants')
const { uuidV5 } = require('../../helpers/uuidV5')
const { ALERT_TYPES } = require('../breedingDueService')
import type { WriteContext } from './context'

export const entityType = 'breedingAlertMutes'
export const table = 'breeding_alert_mutes'
export const softDelete = false
export const jsonColumns = [] as const
export const readPermission = 'can_log_breeding'

const PERMISSION = 'can_log_breeding'
const AUDIT_TYPE = 'breeding_alert_mute'

export const muteId = (animalId: string, eventType: string): string =>
  uuidV5(`${animalId}:${eventType}`, MUTE_NS)

export const createSchema = Joi.object({
  id: Joi.string().uuid().required(),
  animal_id: Joi.string().uuid().required(),
  event_type: Joi.string()
    .valid(...ALERT_TYPES)
    .required(),
})

export async function create(ctx: WriteContext, input: Record<string, unknown>) {
  assertAllowed(ctx, { permission: PERMISSION })
  const value = validate(createSchema, input)
  if (value.id !== muteId(value.animal_id, value.event_type)) {
    throw new DomainError(400, 'Mute id does not match the animal and alert type')
  }
  const existing = await ctx.trx(table).where({ id: value.id }).first()
  if (existing) {
    if (existing.farm_id !== ctx.farmId) throw new DomainError(409, 'Id already in use')
    return { created: false, row: existing }
  }
  await findAnimal(ctx, value.animal_id)

  const now = new Date().toISOString()
  const row = {
    id: value.id,
    farm_id: ctx.farmId,
    animal_id: value.animal_id,
    event_type: value.event_type,
    muted_by: ctx.user.id,
    created_at: now,
    updated_at: now,
  }
  await ctx.trx(table).insert(row)
  // The same id may have been unmuted earlier: its tombstone would make phones
  // that pull both the new row and the old deletion drop the mute again
  await ctx
    .trx('sync_tombstones')
    .where({ farm_id: ctx.farmId, entity_type: entityType, entity_id: value.id })
    .del()
  await audit(ctx, 'create', AUDIT_TYPE, row.id, { newValues: row })
  return { created: true, row }
}

/** A mute has nothing to edit: an update is accepted and changes nothing. */
export async function update(ctx: WriteContext, id: string) {
  assertAllowed(ctx, { permission: PERMISSION })
  return findInFarm(ctx, table, id, 'Mute not found')
}

export async function remove(ctx: WriteContext, id: string) {
  assertAllowed(ctx, { permission: PERMISSION })
  const existing = await findInFarm(ctx, table, id, 'Mute not found')
  await ctx.trx(table).where({ id }).where('farm_id', ctx.farmId).delete()
  await recordTombstone(ctx, entityType, id)
  await audit(ctx, 'delete', AUDIT_TYPE, id, { oldValues: existing })
}

/**
 * A new breeding cycle starts (calving, lambing, negative preg check, abortion):
 * the animal's mutes end, so her next alerts reach the phones again. Deleted like
 * an unmute, so every phone drops them on its next pull.
 */
export async function clearMutesForAnimal(ctx: WriteContext, animalId: string) {
  const mutes = await ctx.trx(table).where({ farm_id: ctx.farmId, animal_id: animalId })
  if (!mutes.length) return
  await ctx.trx(table).where({ farm_id: ctx.farmId, animal_id: animalId }).delete()
  for (const mute of mutes) await recordTombstone(ctx, entityType, mute.id)
  await audit(ctx, 'delete', AUDIT_TYPE, animalId, {
    oldValues: { animal_id: animalId, event_types: mutes.map((m) => m.event_type) },
  })
}

module.exports = {
  entityType,
  table,
  softDelete,
  jsonColumns,
  readPermission,
  createSchema,
  muteId,
  create,
  update,
  remove,
  clearMutesForAnimal,
}
