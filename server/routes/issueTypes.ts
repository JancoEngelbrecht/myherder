const express = require('express')
const Joi = require('joi')
const db = require('../config/database')
const authenticate = require('../middleware/auth')
const { requireAdmin } = require('../middleware/authorize')
const tenantScope = require('../middleware/tenantScope')
const issueTypeWrites = require('../services/writes/issueTypes')
const { withWrite } = require('../services/writes/context')
const {
  MAX_SEARCH_LENGTH,
  MAX_PAGE_SIZE,
  DEFAULT_PAGE_SIZE,
  parsePagination,
  joiMsg,
  validateQuery,
} = require('../helpers/constants')

const router = express.Router()
router.use(authenticate)
router.use(tenantScope)

const issueTypeQuerySchema = Joi.object({
  all: Joi.string().valid('0', '1'),
  search: Joi.string().max(100).allow(''),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(MAX_PAGE_SIZE),
})

// GET /api/issue-types — active only by default; ?all=1 for all
router.get('/', async (req, res, next) => {
  try {
    const { error: qError } = validateQuery(issueTypeQuerySchema, req.query)
    if (qError) return res.status(400).json({ error: joiMsg(qError) })

    const showAll =
      req.query.all === '1' && (req.user.role === 'admin' || req.user.role === 'super_admin')
    const query = db('issue_type_definitions')
      .where('farm_id', req.farmId)
      .where(showAll ? {} : { is_active: true })
      .orderBy('sort_order')
      .orderBy('name')
      .orderBy('id')

    if (req.query.search) {
      const s = `%${String(req.query.search).slice(0, MAX_SEARCH_LENGTH)}%`
      query.where('name', 'like', s)
    }

    if (req.query.page !== undefined) {
      const { limit, offset } = parsePagination(req.query, { defaultLimit: DEFAULT_PAGE_SIZE })

      const [{ count: total }] = await query.clone().count('* as count')
      const rows = await query.limit(limit).offset(offset)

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

// POST — admin only; client may supply `id` (idempotent retry)
router.post('/', requireAdmin, async (req, res, next) => {
  try {
    const { created, row } = await withWrite(req, (ctx) => issueTypeWrites.create(ctx, req.body))
    // Coerce booleans to 0/1 to match SQLite's stored representation
    res.status(created ? 201 : 200).json({
      ...row,
      is_active: row.is_active ? 1 : 0,
      requires_teat_selection: row.requires_teat_selection ? 1 : 0,
    })
  } catch (err) {
    next(err)
  }
})

// PUT /:id — admin only (code is immutable)
router.put('/:id', requireAdmin, async (req, res, next) => {
  try {
    res.json(await withWrite(req, (ctx) => issueTypeWrites.update(ctx, req.params.id, req.body)))
  } catch (err) {
    next(err)
  }
})

// DELETE /:id — admin only; blocked while records use this type
router.delete('/:id', requireAdmin, async (req, res, next) => {
  try {
    await withWrite(req, (ctx) => issueTypeWrites.remove(ctx, req.params.id))
    res.json({ message: 'Issue type deleted' })
  } catch (err) {
    next(err)
  }
})

module.exports = router
