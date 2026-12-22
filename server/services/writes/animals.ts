// ── Animals: the only write path (REST + sync) ───────────────────
import { randomUUID } from 'crypto'
const Joi = require('joi')
const { DomainError, validate } = require('./context')
const { assertAllowed } = require('./policy')
const { findAnimal, findExistingForCreate, assertNotStale, changedFields } = require('./lookups')
const { audit } = require('./audit')
const { getBreedTimings } = require('../../helpers/breedingCalc')
const { recalcOpenCycles } = require('./breedingEvents')
const { ISO_DATE_RE, ANIMAL_STATUSES } = require('../../helpers/constants')
import type { WriteContext } from './context'

export const entityType = 'animals'
export const table = 'animals'
export const softDelete = true
export const jsonColumns: string[] = []
export const readPermission: string | null = null // reference data for every user

const PERMISSION = 'can_manage_animals'
const AUDIT_TYPE = 'animal'
const LIFE_PHASES = ['calf', 'heifer', 'cow', 'young_bull', 'bull', 'lamb', 'ewe', 'ram']

export const animalSchema = Joi.object({
  id: Joi.string().uuid(),
  tag_number: Joi.string().max(50).required(),
  name: Joi.string().max(100).allow('', null),
  dob: Joi.string().pattern(ISO_DATE_RE).allow('', null),
  breed: Joi.string().max(100).allow('', null),
  breed_type_id: Joi.string().max(36).allow(null, ''),
  sex: Joi.string().valid('female', 'male').default('female'),
  status: Joi.string()
    .valid(...ANIMAL_STATUSES)
    .default('active'),
  sire_id: Joi.string().uuid().allow(null),
  dam_id: Joi.string().uuid().allow(null),
  is_external: Joi.boolean().truthy(1).falsy(0).default(false),
  purpose: Joi.string().valid('natural_service', 'ai_semen_donor', 'both').allow(null, ''),
  life_phase_override: Joi.string()
    .valid(...LIFE_PHASES)
    .allow(null, ''),
  birth_event_id: Joi.string().uuid().allow(null, ''),
  notes: Joi.string().max(2000).allow('', null),
})

export const batchSchema = Joi.object({
  defaults: Joi.object({
    sex: Joi.string().valid('female', 'male').required(),
    status: Joi.string()
      .valid(...ANIMAL_STATUSES)
      .default('active'),
    breed_type_id: Joi.string().max(36).allow(null, ''),
    life_phase_override: Joi.string()
      .valid(...LIFE_PHASES)
      .allow(null, ''),
  }).required(),
  tags: Joi.array().items(Joi.string().max(50).required()).min(1).max(500).required(),
})

export const batchDeleteSchema = Joi.object({
  ids: Joi.array().items(Joi.string().uuid().required()).min(1).max(500).required(),
})

/**
 * Renamed tag for a soft-deleted animal: frees the UNIQUE (farm_id, tag_number)
 * slot for re-use. 8 hex chars keep it collision-proof when Date.now() repeats.
 */
export function deletedTag(originalTag: string): string {
  return `${originalTag}__del_${Date.now()}_${randomUUID().slice(0, 8)}`
}

/** species_id from the breed type, else the farm's species. */
async function resolveSpeciesId(ctx: WriteContext, breedTypeId?: string | null) {
  if (breedTypeId) {
    const bt = await ctx
      .trx('breed_types')
      .where('id', breedTypeId)
      .where('farm_id', ctx.farmId)
      .select('species_id')
      .first()
    if (bt?.species_id) return bt.species_id
  }
  const farmSpecies = await ctx.trx('farm_species').where('farm_id', ctx.farmId).first()
  return farmSpecies?.species_id ?? null
}

/**
 * A tag belongs to one live animal per farm (dead and sold included). The answer
 * names that animal so the app can link to it. Case is ignored, as MySQL's
 * collation does in production. No `data` on purpose: sync push would turn a
 * 409 with data into a conflict and swap the farmer's new animal for this one.
 */
async function assertTagFree(ctx: WriteContext, tag: string, exceptId?: string) {
  const q = ctx
    .trx(table)
    .where('farm_id', ctx.farmId)
    .whereRaw('LOWER(tag_number) = ?', [String(tag).toLowerCase()])
    .whereNull('deleted_at')
    .select('id', 'tag_number', 'name', 'status')
  if (exceptId) q.whereNot('id', exceptId)
  const existing = await q.first()
  if (existing) {
    throw new DomainError(409, 'Tag number already in use', {
      code: 'TAG_TAKEN',
      body: { code: 'TAG_TAKEN', existing },
    })
  }
}

/** sire/dam must be animals of this farm (deleted parents allowed for history). */
async function assertParentsInFarm(ctx: WriteContext, value: Record<string, any>) {
  for (const field of ['sire_id', 'dam_id']) {
    if (!value[field]) continue
    const parent = await ctx
      .trx(table)
      .where({ id: value[field] })
      .where('farm_id', ctx.farmId)
      .first()
    if (!parent)
      throw new DomainError(404, field === 'sire_id' ? 'Sire not found' : 'Dam not found')
  }
}

export async function create(ctx: WriteContext, input: Record<string, unknown>) {
  assertAllowed(ctx, { permission: PERMISSION })
  const value = validate(animalSchema, input)

  const existing = await findExistingForCreate(ctx, table, value.id)
  if (existing) return { created: false, row: existing }

  await assertTagFree(ctx, value.tag_number)
  await assertParentsInFarm(ctx, value)

  const now = new Date().toISOString()
  const row = {
    ...value,
    id: value.id || randomUUID(),
    species_id: await resolveSpeciesId(ctx, value.breed_type_id),
    farm_id: ctx.farmId,
    created_by: ctx.user.id,
    created_at: now,
    updated_at: now,
  }
  await ctx.trx(table).insert(row)
  await audit(ctx, 'create', AUDIT_TYPE, row.id, { newValues: row })
  return { created: true, row }
}

export async function createBatch(ctx: WriteContext, input: unknown) {
  assertAllowed(ctx, { permission: PERMISSION })
  const { defaults, tags } = validate(batchSchema, input)

  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const tag of tags) (seen.has(tag) ? duplicates : seen).add(tag)
  if (duplicates.size) {
    throw new DomainError(400, 'Duplicate tag numbers within batch', {
      body: {
        error: {
          code: 'DUPLICATE_TAGS',
          message: 'Duplicate tag numbers within batch',
          details: [...duplicates],
        },
      },
    })
  }

  const taken = await ctx
    .trx(table)
    .where('farm_id', ctx.farmId)
    .whereIn('tag_number', tags)
    .whereNull('deleted_at')
    .pluck('tag_number')
  if (taken.length) {
    throw new DomainError(409, 'Some tag numbers already exist in this farm', {
      body: {
        error: {
          code: 'TAGS_EXIST',
          message: 'Some tag numbers already exist in this farm',
          details: taken,
        },
      },
    })
  }

  const speciesId = await resolveSpeciesId(ctx, defaults.breed_type_id)
  const now = new Date().toISOString()
  const rows = tags.map((tag: string) => ({
    id: randomUUID(),
    farm_id: ctx.farmId,
    tag_number: tag,
    sex: defaults.sex,
    status: defaults.status,
    breed_type_id: defaults.breed_type_id || null,
    species_id: speciesId,
    life_phase_override: defaults.life_phase_override || null,
    created_by: ctx.user.id,
    created_at: now,
    updated_at: now,
  }))
  await ctx.trx(table).insert(rows)
  for (const row of rows) await audit(ctx, 'create', AUDIT_TYPE, row.id, { newValues: row })
  return rows
}

export async function update(
  ctx: WriteContext,
  id: string,
  patch: Record<string, unknown>,
  options: { baseUpdatedAt?: string | null } = {}
) {
  assertAllowed(ctx, { permission: PERMISSION })
  const existing = await findAnimal(ctx, id)
  assertNotStale(existing, options.baseUpdatedAt)

  // Validate only what changed — unchanged fields from a cached full record
  // (e.g. a MySQL date re-serialised as ISO) must not fail validation
  const value = validate(animalSchema, changedFields(existing, patch), { partial: true })
  delete value.id
  const changes = changedFields(existing, value)
  if (!Object.keys(changes).length) return existing

  if (changes.tag_number) await assertTagFree(ctx, changes.tag_number, id)
  await assertParentsInFarm(ctx, changes)
  if (changes.breed_type_id) {
    const speciesId = await resolveSpeciesId(ctx, changes.breed_type_id)
    if (speciesId) changes.species_id = speciesId
  }

  const now = new Date().toISOString()
  const updates: Record<string, unknown> = { ...changes, updated_at: now }
  if (changes.status) updates.status_changed_at = now

  await ctx.trx(table).where({ id }).where('farm_id', ctx.farmId).update(updates)
  const updated = await ctx.trx(table).where({ id }).where('farm_id', ctx.farmId).first()
  await audit(ctx, 'update', AUDIT_TYPE, id, { oldValues: existing, newValues: updated })
  // Phase 25: another breed (or none) = other timings for her open cycle's dates
  if (
    'breed_type_id' in changes &&
    (existing.breed_type_id || null) !== (updated.breed_type_id || null)
  ) {
    await recalcOpenCycles(ctx, {
      animalId: id,
      oldTimings: await getBreedTimings(existing.breed_type_id, ctx.farmId, ctx.trx),
      newTimings: await getBreedTimings(updated.breed_type_id, ctx.farmId, ctx.trx),
    })
  }
  return updated
}

/** Soft delete + tag rename (frees the tag). deleted_at doubles as the sync tombstone. */
export async function remove(ctx: WriteContext, id: string) {
  await removeMany(ctx, { ids: [id] }, { single: true })
}

export async function removeMany(
  ctx: WriteContext,
  input: unknown,
  options: { single?: boolean } = {}
) {
  assertAllowed(ctx, { adminOnly: true })
  const { ids } = options.single ? (input as { ids: string[] }) : validate(batchDeleteSchema, input)

  const rows = await ctx
    .trx(table)
    .where('farm_id', ctx.farmId)
    .whereIn('id', ids)
    .whereNull('deleted_at')
  if (rows.length !== ids.length) {
    if (options.single) throw new DomainError(404, 'Animal not found')
    throw new DomainError(404, 'One or more animal IDs were not found or already deleted', {
      body: {
        error: {
          code: 'ANIMALS_NOT_FOUND',
          message: 'One or more animal IDs were not found or already deleted',
        },
      },
    })
  }

  // Deterministic order → consistent row-lock order on MySQL (no deadlocks)
  const ordered = [...rows].sort((a: any, b: any) => a.id.localeCompare(b.id))
  const now = new Date().toISOString()
  for (const row of ordered) {
    await ctx
      .trx(table)
      .where({ id: row.id })
      .where('farm_id', ctx.farmId)
      .update({ deleted_at: now, updated_at: now, tag_number: deletedTag(row.tag_number) })
    await audit(ctx, 'delete', AUDIT_TYPE, row.id, { oldValues: row })
  }
  return ordered.length
}

module.exports = {
  entityType,
  table,
  softDelete,
  jsonColumns,
  readPermission,
  animalSchema,
  batchSchema,
  batchDeleteSchema,
  deletedTag,
  create,
  createBatch,
  update,
  remove,
  removeMany,
}
