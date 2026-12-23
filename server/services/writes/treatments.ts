// ── Treatments: the only write path (REST + sync) ────────────────
import { randomUUID } from 'crypto'
const Joi = require('joi')
const { DomainError, validate } = require('./context')
const { assertAllowed, assertOwnerOrAdmin, hasPermission } = require('./policy')
const {
  findAnimal,
  findInFarm,
  findExistingForCreate,
  assertNotStale,
  changedFields,
} = require('./lookups')
const { recordTombstone } = require('./tombstones')
const { audit } = require('./audit')
const { calcWithdrawalDates } = require('../withdrawalService')
const { discardForWithdrawal } = require('./milkRecords')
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
  // Set by 'treat a group' (createBatch, or the same field on each queued offline create)
  batch_id: Joi.string().uuid().allow(null),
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

export const MAX_BATCH = 500

const medicationsSchema = Joi.array()
  .items(
    Joi.object({
      medication_id: Joi.string().uuid().required(),
      dosage: Joi.string().max(50).allow('', null),
    })
  )
  .min(1)
  .required()

export const batchSchema = Joi.object({
  batch_id: Joi.string().uuid().required(),
  // Client ids let the offline fallback queue the very same records
  treatments: Joi.array()
    .items(Joi.object({ id: Joi.string().uuid(), animal_id: Joi.string().uuid().required() }))
    .min(1)
    .max(MAX_BATCH)
    .required(),
  medications: medicationsSchema,
  total_cost: Joi.number().precision(2).min(0).allow(null),
  treatment_date: Joi.string().isoDate().required(),
  is_vet_visit: Joi.boolean().truthy(1).falsy(0),
  vet_name: Joi.string().max(100).allow('', null),
  notes: Joi.string().max(2000).allow('', null),
})

/** Fields an edit may change (Phase 28). The animal and the batch stay locked. */
export const editSchema = Joi.object({
  health_issue_id: Joi.string().uuid().allow(null),
  medications: medicationsSchema.optional(),
  cost: Joi.number().precision(2).min(0).allow(null),
  treatment_date: Joi.string().isoDate(),
  is_vet_visit: Joi.boolean().truthy(1).falsy(0),
  vet_name: Joi.string().max(100).allow('', null),
  notes: Joi.string().max(2000).allow('', null),
})

/** Whole-group edit: no issue link (each animal has its own), total cost re-split. */
export const batchEditSchema = Joi.object({
  medications: medicationsSchema.optional(),
  total_cost: Joi.number().precision(2).min(0).allow(null),
  treatment_date: Joi.string().isoDate(),
  is_vet_visit: Joi.boolean().truthy(1).falsy(0),
  vet_name: Joi.string().max(100).allow('', null),
  notes: Joi.string().max(2000).allow('', null),
})
const EDIT_KEYS = new Set(Object.keys(editSchema.describe().keys))

/** Breed types and species looked up once per id (a batch asks for the same few). */
type LookupCache = { breeds: Map<string, any>; species: Map<string, string | null> }
const newCache = (): LookupCache => ({ breeds: new Map(), species: new Map() })

/** Milk withdrawal never applies to males or non-milking life phases. */
async function skipsMilkWithdrawal(
  ctx: WriteContext,
  animal: Record<string, any>,
  cache: LookupCache = newCache()
) {
  if (animal.sex === 'male') return true
  let breedType = null
  if (animal.breed_type_id) {
    if (!cache.breeds.has(animal.breed_type_id)) {
      cache.breeds.set(
        animal.breed_type_id,
        (await ctx
          .trx('breed_types')
          .where('id', animal.breed_type_id)
          .where('farm_id', ctx.farmId)
          .first()) ?? null
      )
    }
    breedType = cache.breeds.get(animal.breed_type_id)
  }
  let speciesCode: string | null = null
  if (animal.species_id) {
    if (!cache.species.has(animal.species_id)) {
      const species = await ctx.trx('species').where('id', animal.species_id).select('code').first()
      cache.species.set(animal.species_id, species?.code ?? null)
    }
    speciesCode = cache.species.get(animal.species_id) ?? null
  }
  return NON_MILKING_PHASES.has(computeLifePhase(animal, breedType, speciesCode))
}

function isMySQL(ctx: WriteContext): boolean {
  const client = ctx.trx.client?.config?.client
  return client === 'mysql' || client === 'mysql2'
}

/** Tombstone type marking an undone batch (never pulled: not a synced entity). */
const BATCH_TOMBSTONE = 'treatment_batch'

/**
 * Treatments are hard-deleted, so a re-sent create would bring a deleted one back.
 * Refused with DELETED when the treatment id itself was deleted, or when it belongs
 * to a batch that was undone: the rest of an offline batch still queued on a
 * worker's phone (rows the server never saw, so they have no tombstone of their own).
 */
async function assertNotDeleted(
  ctx: WriteContext,
  ids: string[],
  type: string = entityType,
  options: { locking?: boolean } = {}
) {
  for (let i = 0; i < ids.length; i += 200) {
    const query = ctx
      .trx('sync_tombstones')
      .where({ farm_id: ctx.farmId, entity_type: type })
      .whereIn('entity_id', ids.slice(i, i + 200))
      .first('entity_id')
    // MySQL/MariaDB: a locking read sees tombstones committed after this
    // transaction began (a plain read sees its snapshot). SQLite has one writer.
    if (options.locking && isMySQL(ctx)) query.forShare()
    const hit = await query
    if (hit) throw new DomainError(409, 'This record was deleted', { code: 'DELETED' })
  }
}

/** Active medications of the farm by id; 404 when one is missing or inactive. */
async function loadMedications(ctx: WriteContext, medications: Array<{ medication_id: string }>) {
  const medIds = medications.map((item) => item.medication_id)
  const medRows = await ctx
    .trx('medications')
    .where('farm_id', ctx.farmId)
    .whereIn('id', medIds)
    .where('is_active', true)
  const medMap = new Map<string, any>(medRows.map((m: any) => [m.id, m]))
  for (const id of medIds) {
    if (!medMap.has(id)) throw new DomainError(404, `Medication not found or inactive: ${id}`)
  }
  return medMap
}

/** Treatment withdrawal = latest end date across all medications. */
function withdrawalEnds(
  treatmentDate: string,
  medications: Array<{ medication_id: string }>,
  medMap: Map<string, any>,
  skipMilk: boolean
) {
  let maxMilk: Date | null = null
  let maxMeat: Date | null = null
  for (const { medication_id } of medications) {
    const med = medMap.get(medication_id)
    const { withdrawalEndMilk, withdrawalEndMeat } = calcWithdrawalDates(
      treatmentDate,
      med.withdrawal_milk_hours,
      med.withdrawal_milk_days,
      med.withdrawal_meat_hours,
      med.withdrawal_meat_days
    )
    if (!skipMilk && withdrawalEndMilk && (!maxMilk || withdrawalEndMilk > maxMilk))
      maxMilk = withdrawalEndMilk
    if (withdrawalEndMeat && (!maxMeat || withdrawalEndMeat > maxMeat)) maxMeat = withdrawalEndMeat
  }
  return {
    milk: (maxMilk as Date | null)?.toISOString() ?? null,
    meat: (maxMeat as Date | null)?.toISOString() ?? null,
  }
}

/**
 * The withdrawal ends of one treatment (edit + medicine-change recalc). A treatment
 * given with a milk withdrawal keeps one, whatever the animal's life phase is now
 * (a cow dried off since must not lose her milk safety window).
 */
async function treatmentEnds(
  ctx: WriteContext,
  options: {
    treatmentDate: string
    medIds: string[]
    medMap: Map<string, any>
    animal: Record<string, any>
    oldMilk: string | null
    cache?: LookupCache
  }
) {
  const skipMilk =
    !options.oldMilk && (await skipsMilkWithdrawal(ctx, options.animal, options.cache))
  const meds = options.medIds.map((id) => ({ medication_id: id }))
  return withdrawalEnds(options.treatmentDate, meds, options.medMap, skipMilk)
}

interface TreatmentFields {
  id?: string
  animal_id: string
  health_issue_id?: string | null
  batch_id?: string | null
  medications: Array<{ medication_id: string; dosage?: string | null }>
  cost?: number | null
  treatment_date: string
  is_vet_visit?: boolean
  vet_name?: string | null
  notes?: string | null
}

/** The one place a treatment row and its junction rows are built (single + batch). */
function buildRows(
  ctx: WriteContext,
  value: TreatmentFields,
  ends: { milk: string | null; meat: string | null },
  now: string
) {
  const primary = value.medications[0]
  const row = {
    id: value.id || randomUUID(),
    farm_id: ctx.farmId,
    animal_id: value.animal_id,
    health_issue_id: value.health_issue_id ?? null,
    batch_id: value.batch_id ?? null,
    // First medication stays on the row — list queries inner-join on it
    medication_id: primary.medication_id,
    administered_by: ctx.user.id,
    dosage: primary.dosage || null,
    cost: value.cost ?? null,
    treatment_date: value.treatment_date,
    withdrawal_end_milk: ends.milk,
    withdrawal_end_meat: ends.meat,
    is_vet_visit: value.is_vet_visit ?? false,
    vet_name: value.vet_name || null,
    notes: value.notes || null,
    created_at: now,
    updated_at: now,
  }
  const junctions = value.medications.map((item) => ({
    id: randomUUID(),
    treatment_id: row.id,
    medication_id: item.medication_id,
    dosage: item.dosage || null,
  }))
  return { row, junctions }
}

export async function create(ctx: WriteContext, input: Record<string, unknown>) {
  assertAllowed(ctx, { permission: PERMISSION })
  const value = validate(createSchema, input) as TreatmentFields

  const existing = await findExistingForCreate(ctx, table, value.id, 'administered_by')
  if (existing) return { created: false, row: existing }
  if (value.id) await assertNotDeleted(ctx, [value.id])
  if (value.batch_id) await assertNotDeleted(ctx, [value.batch_id], BATCH_TOMBSTONE)

  const animal = await findAnimal(ctx, value.animal_id)
  if (value.health_issue_id) {
    await findInFarm(ctx, 'health_issues', value.health_issue_id, 'Health issue not found')
  }

  const medMap = await loadMedications(ctx, value.medications)
  const ends = withdrawalEnds(
    value.treatment_date,
    value.medications,
    medMap,
    await skipsMilkWithdrawal(ctx, animal)
  )
  const { row, junctions } = buildRows(ctx, value, ends, new Date().toISOString())
  await ctx.trx(table).insert(row)
  for (const junction of junctions) await ctx.trx('treatment_medications').insert(junction)
  await audit(ctx, 'create', AUDIT_TYPE, row.id, {
    newValues: { ...row, medications: value.medications },
  })
  return { created: true, row }
}

/** Split a total over n animals in cents; the remainder goes on the first. */
export function splitCost(total: number | null | undefined, n: number): Array<number | null> {
  if (total === null || total === undefined) return Array(n).fill(null)
  const cents = Math.round(total * 100)
  const share = Math.floor(cents / n)
  const remainder = cents - share * n
  return Array.from({ length: n }, (_, i) => (share + (i === 0 ? remainder : 0)) / 100)
}

async function insertChunks(ctx: WriteContext, tableName: string, rows: any[], size: number) {
  for (let i = 0; i < rows.length; i += size) {
    await ctx.trx(tableName).insert(rows.slice(i, i + size))
  }
}

/**
 * "Treat a group": one treatment per animal, same medications and date, the total
 * cost split evenly. One transaction (the caller's), all or nothing. Idempotent:
 * a retry with the same batch_id returns the batch that already exists.
 */
export async function createBatch(ctx: WriteContext, input: Record<string, unknown>) {
  assertAllowed(ctx, { permission: PERMISSION })
  const value = validate(batchSchema, input) as any

  const animalIds: string[] = value.treatments.map((t: any) => t.animal_id)
  if (new Set(animalIds).size !== animalIds.length) {
    throw new DomainError(400, 'The same animal is listed twice')
  }
  const clientIds: string[] = value.treatments.map((t: any) => t.id).filter(Boolean)
  if (new Set(clientIds).size !== clientIds.length) {
    throw new DomainError(400, 'The same treatment id is listed twice')
  }

  const existing = await ctx
    .trx(table)
    .where({ batch_id: value.batch_id, farm_id: ctx.farmId })
    .select('id')
  if (existing.length) {
    return { created: false, batchId: value.batch_id, count: existing.length }
  }
  await assertNotDeleted(ctx, [value.batch_id], BATCH_TOMBSTONE)
  if (clientIds.length) {
    // An undone batch re-sent with the same ids must not come back
    await assertNotDeleted(ctx, clientIds)
    const taken = await ctx.trx(table).whereIn('id', clientIds).first('id')
    if (taken) throw new DomainError(409, 'Id already in use')
  }

  const animals: any[] = []
  for (let i = 0; i < animalIds.length; i += 200) {
    animals.push(
      ...(await ctx
        .trx('animals')
        .whereIn('id', animalIds.slice(i, i + 200))
        .where('farm_id', ctx.farmId)
        .whereNull('deleted_at'))
    )
  }
  const byId = new Map(animals.map((a) => [a.id, a]))
  if (animalIds.some((id) => !byId.has(id))) throw new DomainError(404, 'Animal not found')

  const medMap = await loadMedications(ctx, value.medications)
  const costs = splitCost(value.total_cost, animalIds.length)
  const cache = newCache()
  const now = new Date().toISOString()
  const rows: any[] = []
  const junctions: any[] = []
  for (const [i, item] of value.treatments.entries()) {
    const ends = withdrawalEnds(
      value.treatment_date,
      value.medications,
      medMap,
      await skipsMilkWithdrawal(ctx, byId.get(item.animal_id), cache)
    )
    const built = buildRows(
      ctx,
      {
        id: item.id,
        animal_id: item.animal_id,
        batch_id: value.batch_id,
        medications: value.medications,
        cost: costs[i],
        treatment_date: value.treatment_date,
        is_vet_visit: value.is_vet_visit,
        vet_name: value.vet_name,
        notes: value.notes,
      },
      ends,
      now
    )
    rows.push(built.row)
    junctions.push(...built.junctions)
  }
  await insertChunks(ctx, table, rows, 50)
  await insertChunks(ctx, 'treatment_medications', junctions, 100)
  // An undo that arrived while this (slow) save was running: its tombstone is
  // committed by now, so the whole save rolls back instead of resurrecting the batch
  await assertNotDeleted(ctx, [value.batch_id], BATCH_TOMBSTONE, { locking: true })
  // One audit entry for the whole batch (not one per animal)
  await audit(ctx, 'create', 'treatment_batch', value.batch_id, {
    newValues: {
      batch_id: value.batch_id,
      count: rows.length,
      treatment_date: value.treatment_date,
      total_cost: value.total_cost ?? null,
      medications: value.medications,
      animal_ids: animalIds,
    },
  })
  return { created: true, batchId: value.batch_id, count: rows.length }
}

// ── Edit (Phase 28) ──

type MedicineLine = { medication_id: string; dosage: string | null }

export interface DiscardedMilk {
  id: string
  animal_id: string
  recording_date: string
  session: string
  litres: number
}

const lockedError = () =>
  new DomainError(400, 'The animal or group of a treatment cannot be changed', {
    code: 'ANIMAL_LOCKED',
    body: { code: 'ANIMAL_LOCKED' },
  })

/** Medicines + doses as given: the junction rows, else the row's own (old rows). */
async function medicineLines(ctx: WriteContext, row: Record<string, any>): Promise<MedicineLine[]> {
  const rows = await ctx
    .trx('treatment_medications')
    .where('treatment_id', row.id)
    .select('medication_id', 'dosage')
  const lines = rows.length ? rows : row.medication_id ? [row] : []
  return lines.map((r: any) => ({ medication_id: r.medication_id, dosage: r.dosage || null }))
}

/** Same medicines with the same doses, whatever the order. */
function sameMedicines(a: MedicineLine[], b: MedicineLine[]) {
  const key = (list: MedicineLine[]) =>
    JSON.stringify(
      list
        .map((m) => [m.medication_id, m.dosage || null])
        .sort((x, y) => String(x[0]).localeCompare(String(y[0])))
    )
  return key(a) === key(b)
}

/**
 * Edit one treatment (admin or whoever gave it). New medicines or a new date/time
 * recompute the withdrawal ends; milk recorded in the new milk window is marked
 * discarded (never un-discarded). Returns the row and the milk it discarded.
 */
export async function edit(
  ctx: WriteContext,
  id: string,
  patch: Record<string, unknown>,
  options: { baseUpdatedAt?: string | null } = {}
): Promise<{ row: Record<string, any>; discardedMilk: DiscardedMilk[] }> {
  assertAllowed(ctx, { permission: PERMISSION })
  const existing = await findInFarm(ctx, table, id, 'Treatment not found')
  assertNotStale(existing, options.baseUpdatedAt)
  assertOwnerOrAdmin(ctx, existing, 'administered_by')

  const incoming: Record<string, any> = { ...patch }
  if (incoming.animal_id !== undefined && incoming.animal_id !== existing.animal_id) {
    throw lockedError()
  }
  if (
    incoming.batch_id !== undefined &&
    (incoming.batch_id ?? null) !== (existing.batch_id ?? null)
  ) {
    throw lockedError()
  }

  // Only what really changed: a device may send its whole cached record
  const currentMeds = await medicineLines(ctx, existing)
  const { medications, treatment_date, ...rest } = incoming
  const candidate: Record<string, any> = changedFields(existing, rest)
  for (const key of Object.keys(candidate)) {
    if (!EDIT_KEYS.has(key)) delete candidate[key]
  }
  if (medications !== undefined) {
    const lines = Array.isArray(medications)
      ? medications.map((m: any) => ({
          medication_id: m?.medication_id,
          dosage: m?.dosage || null,
        }))
      : null
    if (!lines || !sameMedicines(lines, currentMeds)) candidate.medications = medications
  }
  if (treatment_date !== undefined) {
    const valid = typeof treatment_date === 'string' && !Number.isNaN(Date.parse(treatment_date))
    if (!valid || !sameMoment(toIso(existing.treatment_date), toIso(treatment_date))) {
      candidate.treatment_date = treatment_date
    }
  }
  const value = validate(editSchema, candidate, { partial: true }) as Record<string, any>
  if (!Object.keys(value).length) return { row: existing, discardedMilk: [] }

  if ('health_issue_id' in value && !hasPermission(ctx.user, 'can_log_issues')) {
    throw new DomainError(403, 'Insufficient permissions')
  }
  if (value.health_issue_id) {
    const issue = await findInFarm(
      ctx,
      'health_issues',
      value.health_issue_id,
      'Health issue not found'
    )
    if (issue.animal_id !== existing.animal_id) {
      throw new DomainError(400, 'The health issue belongs to another animal')
    }
  }

  const now = new Date().toISOString()
  const updates: Record<string, any> = { updated_at: now }
  for (const key of ['health_issue_id', 'cost', 'treatment_date', 'is_vet_visit'] as const) {
    if (key in value) updates[key] = value[key] ?? null
  }
  for (const key of ['vet_name', 'notes'] as const) {
    if (key in value) updates[key] = value[key] || null
  }

  const meds: MedicineLine[] = value.medications
    ? value.medications.map((m: any) => ({
        medication_id: m.medication_id,
        dosage: m.dosage || null,
      }))
    : currentMeds
  let recomputed = false
  if (value.medications || value.treatment_date) {
    const medIds: string[] = [...new Set(meds.map((m) => m.medication_id))]
    const medRows = await ctx.trx('medications').where('farm_id', ctx.farmId).whereIn('id', medIds)
    const medMap = new Map<string, any>(medRows.map((m: any) => [m.id, m]))
    const already = new Set(currentMeds.map((m) => m.medication_id))
    for (const medId of medIds) {
      const med = medMap.get(medId)
      // A medicine deactivated since stays allowed on this treatment; new ones must be active
      if (!med || (!med.is_active && !already.has(medId))) {
        throw new DomainError(404, `Medication not found or inactive: ${medId}`)
      }
    }
    const animal = await ctx
      .trx('animals')
      .where({ id: existing.animal_id })
      .where('farm_id', ctx.farmId)
      .first()
    const ends = await treatmentEnds(ctx, {
      treatmentDate: (value.treatment_date ?? toIso(existing.treatment_date)) as string,
      medIds: meds.map((m) => m.medication_id),
      medMap,
      animal: animal ?? { sex: 'male' },
      oldMilk: toIso(existing.withdrawal_end_milk),
    })
    updates.withdrawal_end_milk = ends.milk
    updates.withdrawal_end_meat = ends.meat
    recomputed = true
  }
  if (value.medications) {
    updates.medication_id = meds[0].medication_id
    updates.dosage = meds[0].dosage
  }

  await ctx.trx(table).where({ id }).where('farm_id', ctx.farmId).update(updates)
  if (value.medications) {
    await ctx.trx('treatment_medications').where({ treatment_id: id }).delete()
    for (const m of meds) {
      await ctx.trx('treatment_medications').insert({
        id: randomUUID(),
        treatment_id: id,
        medication_id: m.medication_id,
        dosage: m.dosage,
      })
    }
  }

  const changedKeys = Object.keys(updates).filter((k) => k !== 'updated_at')
  const before: Record<string, unknown> = Object.fromEntries(
    changedKeys.map((k) => [
      k,
      existing[k] instanceof Date ? existing[k].toISOString() : existing[k],
    ])
  )
  const after: Record<string, unknown> = Object.fromEntries(changedKeys.map((k) => [k, updates[k]]))
  if (value.medications) {
    before.medications = currentMeds
    after.medications = meds
  }
  await audit(ctx, 'update', AUDIT_TYPE, id, { oldValues: before, newValues: after })

  const discardedMilk: DiscardedMilk[] = []
  // Only when the milk window moved: a dose-only change leaves the milk as it is
  const milkMoved =
    recomputed &&
    (!sameMoment(toIso(existing.withdrawal_end_milk), updates.withdrawal_end_milk) ||
      'treatment_date' in updates)
  if (milkMoved && updates.withdrawal_end_milk) {
    const rows = await discardForWithdrawal(ctx, {
      animalId: existing.animal_id,
      fromDate: (updates.treatment_date ?? toIso(existing.treatment_date)) as string,
      milkEnd: updates.withdrawal_end_milk,
      source: `treatment:${id}`,
    })
    for (const r of rows) {
      discardedMilk.push({
        id: r.id,
        animal_id: existing.animal_id,
        recording_date: String(r.recording_date).slice(0, 10),
        session: r.session,
        litres: Number(r.litres),
      })
    }
  }
  return { row: { ...existing, ...updates }, discardedMilk }
}

/** Write-service update (sync push): the edited row. REST uses edit() for the discarded milk too. */
export async function update(
  ctx: WriteContext,
  id: string,
  patch: Record<string, unknown>,
  options: { baseUpdatedAt?: string | null } = {}
) {
  return (await edit(ctx, id, patch, options)).row
}

/**
 * Edit a whole "treat a group" batch: the same change on every row, the total cost
 * split again (remainder on the first row by created_at, id). All or nothing.
 */
export async function updateBatch(
  ctx: WriteContext,
  batchId: string,
  patch: Record<string, unknown>
): Promise<{ batchId: string; count: number; discardedMilk: DiscardedMilk[] }> {
  assertAllowed(ctx, { permission: PERMISSION })
  if (patch.animal_id !== undefined || patch.batch_id !== undefined) throw lockedError()
  if (patch.health_issue_id !== undefined) {
    throw new DomainError(400, 'A group edit cannot link a health issue')
  }
  if (patch.cost !== undefined) throw new DomainError(400, 'A group edit takes total_cost')
  const value = validate(batchEditSchema, patch, { partial: true }) as Record<string, any>

  const rows = await ctx
    .trx(table)
    .where({ batch_id: batchId, farm_id: ctx.farmId })
    .orderBy('created_at')
    .orderBy('id')
  if (!rows.length) throw new DomainError(404, 'Treatment batch not found')
  for (const row of rows) assertOwnerOrAdmin(ctx, row, 'administered_by')

  const { total_cost, ...shared } = value
  const costs = 'total_cost' in value ? splitCost(total_cost, rows.length) : null
  const discardedMilk: DiscardedMilk[] = []
  for (const [i, row] of rows.entries()) {
    const result = await edit(ctx, row.id, costs ? { ...shared, cost: costs[i] } : shared)
    discardedMilk.push(...result.discardedMilk)
  }
  await audit(ctx, 'update', 'treatment_batch', batchId, {
    newValues: { ...value, batch_id: batchId, count: rows.length },
  })
  return { batchId, count: rows.length, discardedMilk }
}

export async function remove(ctx: WriteContext, id: string) {
  assertAllowed(ctx, { adminOnly: true })
  const existing = await ctx.trx(table).where({ id }).where('farm_id', ctx.farmId).first()
  if (!existing) {
    // An undo made offline queues ONE delete naming the batch id (sync push only
    // passes an id): undo the whole batch, so its tombstone is written too
    const inBatch = await ctx.trx(table).where({ batch_id: id, farm_id: ctx.farmId }).first('id')
    if (inBatch) {
      await removeBatch(ctx, id)
      return
    }
    throw new DomainError(404, 'Treatment not found')
  }
  await ctx.trx('treatment_medications').where({ treatment_id: id }).delete()
  await ctx.trx(table).where({ id }).where('farm_id', ctx.farmId).delete()
  await recordTombstone(ctx, entityType, id)
  await audit(ctx, 'delete', AUDIT_TYPE, id, { oldValues: existing })
}

/** Undo a batch: delete every treatment of it (admin only). A tombstone per row lets other phones drop them. */
export async function removeBatch(ctx: WriteContext, batchId: string) {
  assertAllowed(ctx, { adminOnly: true })
  const rows = await ctx.trx(table).where({ batch_id: batchId, farm_id: ctx.farmId }).select('id')
  // No rows yet (a save that may still arrive, or rows only on a phone): the batch
  // tombstone is still written, so none of it can be created later
  const ids: string[] = rows.map((r: any) => r.id)
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200)
    await ctx.trx('treatment_medications').whereIn('treatment_id', chunk).delete()
    await ctx.trx(table).whereIn('id', chunk).where('farm_id', ctx.farmId).delete()
  }
  for (const id of ids) await recordTombstone(ctx, entityType, id)
  // Marks the batch itself, so rows of it the server never saw can't arrive later
  await recordTombstone(ctx, BATCH_TOMBSTONE, batchId)
  await audit(ctx, 'delete', 'treatment_batch', batchId, {
    oldValues: { batch_id: batchId, count: ids.length, treatment_ids: ids },
  })
  return { count: ids.length }
}

// ── Withdrawal follow-through (Phase 27; Phase 28's edit reuses medicinesOf) ──

const toIso = (v: unknown): string | null =>
  v == null || v === ''
    ? null
    : v instanceof Date
      ? v.toISOString()
      : new Date(String(v)).toISOString()

/** Same moment to the second: MySQL DATETIME drops milliseconds. */
const sameMoment = (a: string | null, b: string | null) =>
  a === b || (!!a && !!b && Math.floor(Date.parse(a) / 1000) === Math.floor(Date.parse(b) / 1000))

/** Medicine ids per treatment: the junction rows, else the row's own medication_id (old rows). */
export async function medicinesOf(
  ctx: WriteContext,
  treatments: Array<{ id: string; medication_id?: string | null }>
): Promise<Map<string, string[]>> {
  const byTreatment = new Map<string, string[]>()
  const ids = treatments.map((t) => t.id)
  for (let i = 0; i < ids.length; i += 200) {
    const rows = await ctx
      .trx('treatment_medications')
      .whereIn('treatment_id', ids.slice(i, i + 200))
      .select('treatment_id', 'medication_id')
    for (const row of rows) {
      const list = byTreatment.get(row.treatment_id) ?? []
      list.push(row.medication_id)
      byTreatment.set(row.treatment_id, list)
    }
  }
  for (const t of treatments) {
    if (!byTreatment.has(t.id) && t.medication_id) byTreatment.set(t.id, [t.medication_id])
  }
  return byTreatment
}

export interface WithdrawalRecalc {
  treatments: number
  animals: Array<{
    id: string
    tag_number: string
    treatment_id: string
    old_end_milk: string | null
    new_end_milk: string | null
    old_end_meat: string | null
    new_end_meat: string | null
  }>
  discarded_milk: Array<{
    id: string
    animal_id: string
    tag_number: string
    recording_date: string
    session: string
    litres: number
  }>
}

/**
 * A medicine's withdrawal time changed: running withdrawals that use it get new end
 * dates (both directions), worked out from all of the treatment's medicines at their
 * current values. Finished withdrawals stay as given. Milk recorded in the days a
 * longer withdrawal adds is marked discarded. Same transaction as the medicine edit.
 */
export async function recalcWithdrawals(
  ctx: WriteContext,
  medicationId: string
): Promise<WithdrawalRecalc> {
  const result: WithdrawalRecalc = { treatments: 0, animals: [], discarded_milk: [] }
  const med = await ctx
    .trx('medications')
    .where({ id: medicationId })
    .where('farm_id', ctx.farmId)
    .first()
  if (!med) return result

  const now = new Date()
  const nowIso = now.toISOString()
  const hours = (h: number, d: number) => (Number(h) || 0) + (Number(d) || 0) * 24
  const maxHours = Math.max(
    hours(med.withdrawal_milk_hours, med.withdrawal_milk_days),
    hours(med.withdrawal_meat_hours, med.withdrawal_meat_days)
  )
  // Older treatments can't reach the future under the new time
  const since = new Date(now.getTime() - maxHours * 3600_000).toISOString()

  const candidates = await ctx
    .trx('treatments as t')
    .join('animals as a', 'a.id', 't.animal_id')
    .where('t.farm_id', ctx.farmId)
    .whereNull('a.deleted_at')
    .where(function (this: any) {
      this.where('t.medication_id', medicationId).orWhereExists(function (this: any) {
        this.select(1)
          .from('treatment_medications as tm')
          .whereRaw('tm.treatment_id = t.id')
          .where('tm.medication_id', medicationId)
      })
    })
    .where(function (this: any) {
      this.where('t.withdrawal_end_milk', '>', nowIso)
        .orWhere('t.withdrawal_end_meat', '>', nowIso)
        .orWhere('t.treatment_date', '>', since)
    })
    .select('t.*')
    .orderBy('t.treatment_date')
    .orderBy('t.id')
  if (!candidates.length) return result

  const medsByTreatment = await medicinesOf(ctx, candidates)
  const allMedIds = [...new Set([...medsByTreatment.values()].flat())]
  // By id, inactive ones included: a deactivated medicine still on a treatment counts
  const medRows = await ctx.trx('medications').where('farm_id', ctx.farmId).whereIn('id', allMedIds)
  const medMap = new Map<string, any>(medRows.map((m: any) => [m.id, m]))
  const animalIds = [...new Set(candidates.map((t: any) => t.animal_id))]
  const animalRows = await ctx.trx('animals').where('farm_id', ctx.farmId).whereIn('id', animalIds)
  const animals = new Map<string, any>(animalRows.map((a: any) => [a.id, a]))
  const cache = newCache()
  const isFuture = (end: string | null) => !!end && end > nowIso

  for (const t of candidates) {
    const animal = animals.get(t.animal_id)
    const medIds = (medsByTreatment.get(t.id) ?? []).filter((id) => medMap.has(id))
    if (!animal || !medIds.length) continue
    const treatmentDate = toIso(t.treatment_date) as string
    const oldMilk = toIso(t.withdrawal_end_milk)
    const oldMeat = toIso(t.withdrawal_end_meat)
    const ends = await treatmentEnds(ctx, { treatmentDate, medIds, medMap, animal, oldMilk, cache })
    // A finished withdrawal stays as it was given (per milk / meat)
    const newMilk = isFuture(oldMilk) || isFuture(ends.milk) ? ends.milk : oldMilk
    const newMeat = isFuture(oldMeat) || isFuture(ends.meat) ? ends.meat : oldMeat
    if (sameMoment(oldMilk, newMilk) && sameMoment(oldMeat, newMeat)) continue

    const updates = {
      withdrawal_end_milk: newMilk,
      withdrawal_end_meat: newMeat,
      updated_at: nowIso,
    }
    await ctx.trx(table).where({ id: t.id }).where('farm_id', ctx.farmId).update(updates)
    await audit(ctx, 'update', AUDIT_TYPE, t.id, {
      oldValues: { withdrawal_end_milk: oldMilk, withdrawal_end_meat: oldMeat },
      newValues: { ...updates, _medication_change: medicationId },
    })
    result.treatments++
    result.animals.push({
      id: animal.id,
      tag_number: animal.tag_number,
      treatment_id: t.id,
      old_end_milk: oldMilk,
      new_end_milk: newMilk,
      old_end_meat: oldMeat,
      new_end_meat: newMeat,
    })

    if (newMilk && (!oldMilk || Date.parse(newMilk) > Date.parse(oldMilk))) {
      const discarded = await discardForWithdrawal(ctx, {
        animalId: animal.id,
        fromDate: oldMilk ?? treatmentDate,
        milkEnd: newMilk,
        source: medicationId,
      })
      for (const row of discarded) {
        result.discarded_milk.push({
          id: row.id,
          animal_id: animal.id,
          tag_number: animal.tag_number,
          recording_date: String(row.recording_date).slice(0, 10),
          session: row.session,
          litres: Number(row.litres),
        })
      }
    }
  }
  return result
}

module.exports = {
  entityType,
  table,
  softDelete,
  jsonColumns,
  readPermission,
  createSchema,
  batchSchema,
  create,
  createBatch,
  splitCost,
  editSchema,
  batchEditSchema,
  edit,
  update,
  updateBatch,
  remove,
  removeBatch,
  medicinesOf,
  recalcWithdrawals,
}
