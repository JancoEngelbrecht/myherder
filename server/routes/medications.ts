const express = require('express')
const Joi = require('joi')
const db = require('../config/database')
const authenticate = require('../middleware/auth')
const authorize = require('../middleware/authorize')
const tenantScope = require('../middleware/tenantScope')
const {
  MAX_SEARCH_LENGTH,
  MAX_PAGE_SIZE,
  DEFAULT_PAGE_SIZE,
  parsePagination,
  joiMsg,
  validateQuery,
} = require('../helpers/constants')
const medicationWrites = require('../services/writes/medications')
const { withWrite } = require('../services/writes/context')

const router = express.Router()
router.use(authenticate)
router.use(tenantScope)

const medicationQuerySchema = Joi.object({
  all: Joi.string().valid('0', '1'),
  search: Joi.string().max(100).allow(''),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(MAX_PAGE_SIZE),
})

// GET /api/medications — active only by default; pass ?all=1 for all
router.get('/', authorize('can_log_treatments'), async (req, res, next) => {
  try {
    const { error: qError, value: q } = validateQuery(medicationQuerySchema, req.query)
    if (qError) return res.status(400).json({ error: joiMsg(qError) })

    const query = db('medications')
      .where('farm_id', req.farmId)
      .where(q.all === '1' ? {} : { is_active: true })
      .orderBy('name')
      .orderBy('id')

    if (q.search) {
      const s = `%${String(q.search).slice(0, MAX_SEARCH_LENGTH)}%`
      query.where(function () {
        this.where('name', 'like', s).orWhere('active_ingredient', 'like', s)
      })
    }

    if (q.page !== undefined) {
      const { limit, offset } = parsePagination(q, { defaultLimit: DEFAULT_PAGE_SIZE })

      const [[{ count: total }], rows] = await Promise.all([
        query.clone().count('* as count'),
        query.limit(limit).offset(offset),
      ])

      res.set('X-Total-Count', String(total))
      res.json(rows)
    } else {
      const rows = await query
      res.set('X-Total-Count', String(rows.length))
      res.json(rows)
    }
  } catch (err) {
    next(err)
  }
})

// GET /api/medications/:id
router.get('/:id', authorize('can_log_treatments'), async (req, res, next) => {
  try {
    const row = await db('medications')
      .where({ id: req.params.id })
      .where('farm_id', req.farmId)
      .first()
    if (!row) return res.status(404).json({ error: 'Medication not found' })
    res.json(row)
  } catch (err) {
    next(err)
  }
})

// POST /api/medications — client may supply `id` (idempotent retry)
router.post('/', authorize('can_manage_medications'), async (req, res, next) => {
  try {
    const { created, row } = await withWrite(req, (ctx) => medicationWrites.create(ctx, req.body))
    // Coerce booleans to 0/1 to match SQLite's stored representation
    const response = { ...row }
    if (response.is_active !== undefined) response.is_active = response.is_active ? 1 : 0
    res.status(created ? 201 : 200).json(response)
  } catch (err) {
    next(err)
  }
})

// PUT /api/medications/:id
router.put('/:id', authorize('can_manage_medications'), async (req, res, next) => {
  try {
    res.json(await withWrite(req, (ctx) => medicationWrites.update(ctx, req.params.id, req.body)))
  } catch (err) {
    next(err)
  }
})

// DELETE /api/medications/:id — deactivate (treatments reference medications)
router.delete('/:id', authorize('can_manage_medications'), async (req, res, next) => {
  try {
    res.json(await withWrite(req, (ctx) => medicationWrites.remove(ctx, req.params.id)))
  } catch (err) {
    next(err)
  }
})

module.exports = router
