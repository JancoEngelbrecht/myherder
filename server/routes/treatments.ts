// @ts-nocheck
const express = require('express')
const Joi = require('joi')
const db = require('../config/database')
const authenticate = require('../middleware/auth')
const tenantScope = require('../middleware/tenantScope')
const authorize = require('../middleware/authorize')
const { requireAdmin } = authorize
const { joiMsg, MAX_PAGE_SIZE, validateQuery } = require('../helpers/constants')
const treatmentWrites = require('../services/writes/treatments')
const { withWrite } = require('../services/writes/context')
const {
  treatmentQuery,
  enrichWithMedications,
  activeWithdrawals,
} = require('../services/treatmentReads')

const router = express.Router()
router.use(authenticate)
router.use(tenantScope)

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
    res.json(await activeWithdrawals(req.farmId))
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

// PATCH /api/treatments/batch/:batchId — edit a whole group (Phase 28): same change on
// every row, total_cost split again. Admin, or a worker whose rows they all are.
router.patch('/batch/:batchId', authorize('can_log_treatments'), async (req, res, next) => {
  try {
    const { batchId, discardedMilk } = await withWrite(req, (ctx) =>
      treatmentWrites.updateBatch(ctx, req.params.batchId, req.body)
    )
    const rows = await treatmentQuery(req.farmId).where('t.batch_id', batchId)
    res.json({
      batch_id: batchId,
      count: rows.length,
      treatments: await enrichWithMedications(rows, req.farmId),
      discarded_milk: discardedMilk,
    })
  } catch (err) {
    next(err)
  }
})

// PATCH /api/treatments/:id — edit one treatment (admin or whoever gave it; Phase 28)
router.patch('/:id', authorize('can_log_treatments'), async (req, res, next) => {
  try {
    const { discardedMilk } = await withWrite(req, (ctx) =>
      treatmentWrites.edit(ctx, req.params.id, req.body)
    )
    const row = await treatmentQuery(req.farmId).where('t.id', req.params.id).first()
    const [enriched] = await enrichWithMedications([row], req.farmId)
    res.json({ ...enriched, discarded_milk: discardedMilk })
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
