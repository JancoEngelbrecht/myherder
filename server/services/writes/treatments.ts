// ── Treatments: the only write path (REST + sync) ────────────────
import { randomUUID } from 'crypto'
const Joi = require('joi')
const { DomainError, validate } = require('./context')
const { assertAllowed } = require('./policy')
const { findAnimal, findInFarm, findExistingForCreate } = require('./lookups')
const { recordTombstone } = require('./tombstones')
const { audit } = require('./audit')
const { calcWithdrawalDates } = require('../withdrawalService')
const { computeLifePhase, NON_MILKING_PHASES } = require('../../helpers/lifePhase')
import type { WriteContext } from './context'

export const entityType = 'treatments'
export const table = 'treatments'
export const softDelete = false
export const jsonColumns: string[] = []
export const readPermission = 'can_log_treatments'

const PERMISSION = 'can_log_treatments'
const AUDIT_TYPE = 'treatment'

export const createSchema = Joi.object({
  id: Joi.string().uuid(),
  animal_id: Joi.string().uuid().required(),
  health_issue_id: Joi.string().uuid().allow(null),
  medications: Joi.array()
    .items(
      Joi.object({
        medication_id: Joi.string().uuid().required(),
        dosage: Joi.string().max(50).allow('', null),
      })
    )
    .min(1)
    .required(),
  cost: Joi.number().precision(2).min(0).allow(null),
  treatment_date: Joi.string().isoDate().required(),
  is_vet_visit: Joi.boolean().truthy(1).falsy(0),
  vet_name: Joi.string().max(100).allow('', null),
  notes: Joi.string().max(2000).allow('', null),
})

/** Milk withdrawal never applies to males or non-milking life phases. */
async function skipsMilkWithdrawal(ctx: WriteContext, animal: Record<string, any>) {
  if (animal.sex === 'male') return true
  const breedType = animal.breed_type_id
    ? await ctx
        .trx('breed_types')
        .where('id', animal.breed_type_id)
        .where('farm_id', ctx.farmId)
        .first()
    : null
  const species = animal.species_id
    ? await ctx.trx('species').where('id', animal.species_id).select('code').first()
    : null
  return NON_MILKING_PHASES.has(computeLifePhase(animal, breedType, species?.code))
}

export async function create(ctx: WriteContext, input: Record<string, unknown>) {
  assertAllowed(ctx, { permission: PERMISSION })
  const value = validate(createSchema, input)

  const existing = await findExistingForCreate(ctx, table, value.id, 'administered_by')
  if (existing) return { created: false, row: existing }

  const animal = await findAnimal(ctx, value.animal_id)
  if (value.health_issue_id) {
    await findInFarm(ctx, 'health_issues', value.health_issue_id, 'Health issue not found')
  }

  const medIds = value.medications.map((item: any) => item.medication_id)
  const medRows = await ctx
    .trx('medications')
    .where('farm_id', ctx.farmId)
    .whereIn('id', medIds)
    .where('is_active', true)
  const medMap = new Map(medRows.map((m: any) => [m.id, m]))
  for (const id of medIds) {
    if (!medMap.has(id)) throw new DomainError(404, `Medication not found or inactive: ${id}`)
  }

  // Treatment withdrawal = latest end date across all medications
  const skipMilk = await skipsMilkWithdrawal(ctx, animal)
  let maxMilk: Date | null = null
  let maxMeat: Date | null = null
  for (const id of medIds) {
    const med: any = medMap.get(id)
    const { withdrawalEndMilk, withdrawalEndMeat } = calcWithdrawalDates(
      value.treatment_date,
      med.withdrawal_milk_hours,
      med.withdrawal_milk_days,
      med.withdrawal_meat_hours,
      med.withdrawal_meat_days
    )
    if (!skipMilk && withdrawalEndMilk && (!maxMilk || withdrawalEndMilk > maxMilk))
      maxMilk = withdrawalEndMilk
    if (withdrawalEndMeat && (!maxMeat || withdrawalEndMeat > maxMeat)) maxMeat = withdrawalEndMeat
  }

  const now = new Date().toISOString()
  const primary = value.medications[0]
  const row = {
    id: value.id || randomUUID(),
    farm_id: ctx.farmId,
    animal_id: value.animal_id,
    health_issue_id: value.health_issue_id ?? null,
    // First medication stays on the row — list queries inner-join on it
    medication_id: primary.medication_id,
    administered_by: ctx.user.id,
    dosage: primary.dosage || null,
    cost: value.cost ?? null,
    treatment_date: value.treatment_date,
    withdrawal_end_milk: maxMilk?.toISOString() ?? null,
    withdrawal_end_meat: maxMeat?.toISOString() ?? null,
    is_vet_visit: value.is_vet_visit ?? false,
    vet_name: value.vet_name || null,
    notes: value.notes || null,
    created_at: now,
    updated_at: now,
  }
  await ctx.trx(table).insert(row)
  for (const item of value.medications) {
    await ctx.trx('treatment_medications').insert({
      id: randomUUID(),
      treatment_id: row.id,
      medication_id: item.medication_id,
      dosage: item.dosage || null,
    })
  }
  await audit(ctx, 'create', AUDIT_TYPE, row.id, {
    newValues: { ...row, medications: value.medications },
  })
  return { created: true, row }
}

export async function update(): Promise<never> {
  // Treatments are immutable (delete + re-record). No REST route edits them either.
  throw new DomainError(400, 'Treatments cannot be edited')
}

export async function remove(ctx: WriteContext, id: string) {
  assertAllowed(ctx, { adminOnly: true })
  const existing = await findInFarm(ctx, table, id, 'Treatment not found')
  await ctx.trx('treatment_medications').where({ treatment_id: id }).delete()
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
  createSchema,
  create,
  update,
  remove,
}
