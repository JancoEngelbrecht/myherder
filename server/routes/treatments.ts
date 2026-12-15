// @ts-nocheck
const express = require('express')
const Joi = require('joi')
const db = require('../config/database')
const authenticate = require('../middleware/auth')
const tenantScope = require('../middleware/tenantScope')
const authorize = require('../middleware/authorize')
const { requireAdmin } = authorize
const { computeLifePhase, NON_MILKING_PHASES } = require('../helpers/lifePhase')
const { joiMsg, MAX_PAGE_SIZE, validateQuery } = require('../helpers/constants')
const treatmentWrites = require('../services/writes/treatments')
const { withWrite } = require('../services/writes/context')

const INACTIVE_STATUSES = new Set(['sold', 'dead'])

const router = express.Router()
router.use(authenticate)
router.use(tenantScope)

// Base query with all standard joins — used by every GET endpoint
function treatmentQuery(farmId) {
  return db('treatments as t')
    .where('t.farm_id', farmId)
    .join('medications as m', 't.medication_id', 'm.id')
    .join('animals as c', 't.animal_id', 'c.id')
    .join('users as u', 't.administered_by', 'u.id')
    .whereNull('c.deleted_at')
    .select(
      't.*',
      'm.name as medication_name',
      'm.withdrawal_milk_hours',
      'm.withdrawal_milk_days',
      'm.withdrawal_meat_hours',
      'm.withdrawal_meat_days',
      'c.tag_number',
      'c.name as animal_name',
      'c.sex',
      'u.full_name as administered_by_name'
    )
}

// Attach a `medications[]` array to each treatment row.
// Also replaces `medication_name` with the comma-joined list when multiple meds exist.
async function enrichWithMedications(rows, farmId) {
  if (!rows.length) return rows

  const ids = rows.map((r) => r.id)
  const query = db('treatment_medications as tm')
    .join('medications as m', 'tm.medication_id', 'm.id')
    .whereIn('tm.treatment_id', ids)
    .select('tm.treatment_id', 'tm.medication_id', 'm.name as medication_name', 'tm.dosage')
  if (farmId) {
    query.join('treatments as t', 'tm.treatment_id', 't.id').where('t.farm_id', farmId)
  }
  const medRows = await query

  const byTreatment = {}
  for (const row of medRows) {
    ;(byTreatment[row.treatment_id] ??= []).push({
      medication_id: row.medication_id,
      medication_name: row.medication_name,
      dosage: row.dosage,
    })
  }

  return rows.map((row) => {
    const meds = byTreatment[row.id] ?? []
    return {
      ...row,
      medications: meds,
      medication_name: meds.length
        ? meds.map((m) => m.medication_name).join(', ')
        : row.medication_name,
    }
  })
}

const VALID_SORT_COLS = ['treatment_date', 'cost', 'tag_number', 'animal_name']

const treatmentQuerySchema = Joi.object({
  animal_id: Joi.string().uuid(),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(MAX_PAGE_SIZE),
  sort: Joi.string().valid(...VALID_SORT_COLS),
  order: Joi.string().valid('asc', 'desc'),
})

// GET /api/treatments — list, optionally filtered by cow
// Without page/limit: returns plain array (backward compatible)
// With page/limit: returns { data: [...], total: N }
router.get('/', authorize('can_log_treatments'), async (req, res, next) => {
  try {
    const { error: qError, value: q } = validateQuery(treatmentQuerySchema, req.query)
    if (qError) return res.status(400).json({ error: joiMsg(qError) })

    const sortCol = q.sort || 'treatment_date'
    const sortDir = q.order || 'desc'
    // Map user-facing sort columns to their qualified names
    const colMap = {
      treatment_date: 't.treatment_date',
      cost: 't.cost',
      tag_number: 'c.tag_number',
      animal_name: 'c.name',
    }
    const orderCol = colMap[sortCol] || 't.treatment_date'

    const usePagination = q.page !== undefined && q.limit !== undefined

    if (usePagination) {
      const page = q.page
      const limit = q.limit
      const offset = (page - 1) * limit

      const countQuery = db('treatments as t')
        .where('t.farm_id', req.farmId)
        .join('animals as c', 't.animal_id', 'c.id')
        .whereNull('c.deleted_at')
      if (q.animal_id) countQuery.where('t.animal_id', q.animal_id)

      const dataQuery = treatmentQuery(req.farmId)
        .orderBy(orderCol, sortDir)
        .orderBy('t.id', sortDir) // tie-break: same date never splits across pages
        .limit(limit)
        .offset(offset)
      if (q.animal_id) dataQuery.where('t.animal_id', q.animal_id)

      const [[{ total }], rawRows] = await Promise.all([
        countQuery.count('t.id as total'),
        dataQuery,
      ])
      const rows = await enrichWithMedications(rawRows, req.farmId)
      return res.json({ data: rows, total: Number(total) })
    }

    const query = treatmentQuery(req.farmId).orderBy(orderCol, sortDir).orderBy('t.id', sortDir)
    if (q.animal_id) query.where('t.animal_id', q.animal_id)
    res.json(await enrichWithMedications(await query, req.farmId))
  } catch (err) {
    next(err)
  }
})

// GET /api/treatments/withdrawal — cows on active milk or meat withdrawal
router.get('/withdrawal', authorize('can_log_treatments'), async (req, res, next) => {
  try {
    const nowStr = new Date().toISOString()
    const nowMs = Date.now()

    // Fetch all treatments with active milk or meat withdrawal
    // Inline join breed_types for life phase computation (not in treatmentQuery to keep it lean)
    const rows = await treatmentQuery(req.farmId)
      .leftJoin('breed_types as bt', 'c.breed_type_id', 'bt.id')
      .leftJoin('species as sp', 'c.species_id', 'sp.id')
      .select(
        'c.status',
        'c.dob',
        'c.life_phase_override',
        'bt.calf_max_months',
        'bt.heifer_min_months',
        'bt.young_bull_min_months',
        'sp.code as species_code'
      )
      .where(function () {
        this.where('t.withdrawal_end_milk', '>', nowStr).orWhere(
          't.withdrawal_end_meat',
          '>',
          nowStr
        )
      })

    // Exclude sold/dead cows and null out milk withdrawal for non-milking life phases
    const filtered = []
    for (const row of rows) {
      if (INACTIVE_STATUSES.has(row.status)) continue
      const lifePhase = computeLifePhase(row, row, row.species_code)
      row.life_phase = lifePhase
      if (NON_MILKING_PHASES.has(lifePhase)) {
        row.withdrawal_end_milk = null
      }
      // After nulling milk, check if this row still has any active withdrawal
      if (
        (row.withdrawal_end_milk && new Date(row.withdrawal_end_milk).getTime() > nowMs) ||
        (row.withdrawal_end_meat && new Date(row.withdrawal_end_meat).getTime() > nowMs)
      ) {
        filtered.push(row)
      }
    }

    // Aggregate per animal: keep the worst (latest) milk and meat end dates
    const byAnimal = {}
    for (const row of filtered) {
      const existing = byAnimal[row.animal_id]
      if (!existing) {
        byAnimal[row.animal_id] = { ...row }
        continue
      }
      // Keep the latest milk withdrawal end
      if (
        row.withdrawal_end_milk &&
        (!existing.withdrawal_end_milk || row.withdrawal_end_milk > existing.withdrawal_end_milk)
      ) {
        existing.withdrawal_end_milk = row.withdrawal_end_milk
        existing.medication_name = row.medication_name
        existing.treatment_date = row.treatment_date
      }
      // Keep the latest meat withdrawal end
      if (
        row.withdrawal_end_meat &&
        (!existing.withdrawal_end_meat || row.withdrawal_end_meat > existing.withdrawal_end_meat)
      ) {
        existing.withdrawal_end_meat = row.withdrawal_end_meat
      }
    }

    const result = Object.values(byAnimal)
    result.sort((a, b) => {
      const aEnd = String(a.withdrawal_end_milk || a.withdrawal_end_meat || '')
      const bEnd = String(b.withdrawal_end_milk || b.withdrawal_end_meat || '')
      return aEnd.localeCompare(bEnd)
    })

    res.json(result)
  } catch (err) {
    next(err)
  }
})

// GET /api/treatments/:id — batch_size = animals treated together (only when part of a batch)
router.get('/:id', authorize('can_log_treatments'), async (req, res, next) => {
  try {
    const row = await treatmentQuery(req.farmId).where('t.id', req.params.id).first()
    if (!row) return res.status(404).json({ error: 'Treatment not found' })
    const [enriched] = await enrichWithMedications([row], req.farmId)
    if (row.batch_id) {
      const [{ total }] = await db('treatments')
        .where({ farm_id: req.farmId, batch_id: row.batch_id })
        .count('id as total')
      enriched.batch_size = Number(total)
    }
    res.json(enriched)
  } catch (err) {
    next(err)
  }
})

// POST /api/treatments — client may supply `id` (idempotent retry)
router.post('/', authorize('can_log_treatments'), async (req, res, next) => {
  try {
    const { created, row } = await withWrite(req, (ctx) => treatmentWrites.create(ctx, req.body))
    const result = await treatmentQuery(req.farmId).where('t.id', row.id).first()
    const [enriched] = await enrichWithMedications([result], req.farmId)
    res.status(created ? 201 : 200).json(enriched)
  } catch (err) {
    next(err)
  }
})

// POST /api/treatments/batch — treat a group: one treatment per animal, cost split evenly.
// Client ids make a retry converge on the same records; same batch_id twice = same batch.
router.post('/batch', authorize('can_log_treatments'), async (req, res, next) => {
  try {
    const { created, batchId } = await withWrite(req, (ctx) =>
      treatmentWrites.createBatch(ctx, req.body)
    )
    const rows = await treatmentQuery(req.farmId).where('t.batch_id', batchId)
    res.status(created ? 201 : 200).json({
      batch_id: batchId,
      count: rows.length,
      treatments: await enrichWithMedications(rows, req.farmId),
    })
  } catch (err) {
    next(err)
  }
})

// DELETE /api/treatments/batch/:batchId — undo a whole batch, admin only
router.delete('/batch/:batchId', requireAdmin, async (req, res, next) => {
  try {
    const { count } = await withWrite(req, (ctx) =>
      treatmentWrites.removeBatch(ctx, req.params.batchId)
    )
    res.json({ message: 'Batch deleted', count })
  } catch (err) {
    next(err)
  }
})

// DELETE /api/treatments/:id — admin only
router.delete('/:id', requireAdmin, async (req, res, next) => {
  try {
    await withWrite(req, (ctx) => treatmentWrites.remove(ctx, req.params.id))
    res.json({ message: 'Treatment deleted' })
  } catch (err) {
    next(err)
  }
})

module.exports = router
