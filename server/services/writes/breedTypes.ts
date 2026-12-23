// ── Breed types: the only write path (REST + sync) ───────────────
const Joi = require('joi')
const { codedReferenceService } = require('./codedReference')
const { recalcOpenCycles, timingsChanged } = require('./breedingEvents')
import type { WriteContext } from './context'

export const schema = Joi.object({
  id: Joi.string().uuid(),
  name: Joi.string().max(100).required(),
  heat_cycle_days: Joi.number().integer().min(1).max(60).default(21),
  gestation_days: Joi.number().integer().min(200).max(400).default(283),
  preg_check_days: Joi.number().integer().min(14).max(90).default(35),
  voluntary_waiting_days: Joi.number().integer().min(0).max(120).default(45),
  dry_off_days: Joi.number().integer().min(0).max(120).default(60),
  calf_max_months: Joi.number().integer().min(1).max(24).default(6),
  heifer_min_months: Joi.number().integer().min(6).max(48).default(15),
  young_bull_min_months: Joi.number().integer().min(6).max(48).default(15),
  species_id: Joi.string().uuid().allow(null),
  is_active: Joi.boolean().truthy(1).falsy(0).default(true),
  sort_order: Joi.number().integer().min(0).default(0),
})

module.exports = codedReferenceService({
  entityType: 'breedTypes',
  table: 'breed_types',
  auditType: 'breed_type',
  label: 'Breed type',
  schema,
  async prepareCreate(ctx: WriteContext, value: Record<string, any>) {
    if (value.species_id) return
    const farmSpecies = await ctx.trx('farm_species').where('farm_id', ctx.farmId).first()
    if (farmSpecies) value.species_id = farmSpecies.species_id
  },
  // Phase 25: changed heat cycle, preg check, gestation or dry-off days move the
  // dates of this breed's open cycles (same transaction)
  async afterUpdate(ctx: WriteContext, before: Record<string, any>, after: Record<string, any>) {
    if (!timingsChanged(before, after)) return
    const { changed, animals } = await recalcOpenCycles(ctx, {
      breedTypeId: after.id,
      oldTimings: before,
      newTimings: after,
    })
    return { recalculated_events: changed, recalculated_animals: animals }
  },
  async inUseMessage(ctx: WriteContext, existing: Record<string, any>) {
    const usage = await ctx
      .trx('animals')
      .where({ breed_type_id: existing.id })
      .where('farm_id', ctx.farmId)
      .whereNull('deleted_at')
      .count('* as count')
      .first()
    const count = Number(usage?.count ?? 0)
    return count > 0
      ? `Cannot delete: this breed is assigned to ${count} animal(s). Deactivate it instead.`
      : null
  },
})
