// @ts-nocheck
const express = require('express')
const Joi = require('joi')
const db = require('../config/database')
const authenticate = require('../middleware/auth')
const tenantScope = require('../middleware/tenantScope')
const authorize = require('../middleware/authorize')
const { requireAdmin } = authorize
const {
  MAX_SEARCH_LENGTH,
  MAX_PAGE_SIZE,
  DEFAULT_PAGE_SIZE,
  parsePagination,
  joiMsg,
  validateQuery,
} = require('../helpers/constants')
const issueWrites = require('../services/writes/healthIssues')
const { withWrite, validate } = require('../services/writes/context')
const { parseRow } = issueWrites

const { hasPermission } = require('../services/writes/policy')

const router = express.Router()
router.use(authenticate)
router.use(tenantScope)

// Base query with joined animal + user names
function issueQuery(farmId) {
  return db('health_issues as h')
    .where('h.farm_id', farmId)
    .join('animals as c', 'h.animal_id', 'c.id')
    .join('users as u', 'h.reported_by', 'u.id')
    .whereNull('c.deleted_at')
    .select('h.*', 'c.tag_number', 'c.name as animal_name', 'u.full_name as reported_by_name')
}

const issueQuerySchema = Joi.object({
  animal_id: Joi.string().uuid(),
  status: Joi.string().valid('open', 'treating', 'resolved'),
  search: Joi.string().max(100).allow(''),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(MAX_PAGE_SIZE),
})

// GET /api/health-issues
router.get('/', authorize('can_log_issues'), async (req, res, next) => {
  try {
    const { error: qError, value: q } = validateQuery(issueQuerySchema, req.query)
    if (qError) return res.status(400).json({ error: joiMsg(qError) })

    const query = issueQuery(req.farmId).orderBy('h.observed_at', 'desc').orderBy('h.id', 'desc')
    if (q.animal_id) query.where('h.animal_id', q.animal_id)
    if (q.status) query.where('h.status', q.status)
    if (q.search) {
      const s = `%${String(q.search).slice(0, MAX_SEARCH_LENGTH)}%`
      query.where(function () {
        this.where('c.tag_number', 'like', s).orWhere('c.name', 'like', s)
      })
    }

    if (q.page !== undefined) {
      const { limit, offset } = parsePagination(q, { defaultLimit: DEFAULT_PAGE_SIZE })

      const [[{ count: total }], rows] = await Promise.all([
        query.clone().count('h.id as count'),
        query.limit(limit).offset(offset),
      ])

      res.set('X-Total-Count', String(total))
      res.json(rows.map(parseRow))
    } else {
      const rows = await query
      res.set('X-Total-Count', String(rows.length))
      res.json(rows.map(parseRow))
    }
  } catch (err) {
    next(err)
  }
})

// GET /api/health-issues/:id
router.get('/:id', authorize('can_log_issues'), async (req, res, next) => {
  try {
    const row = await issueQuery(req.farmId).where('h.id', req.params.id).first()
    if (!row) return res.status(404).json({ error: 'Health issue not found' })
    // The delete confirm says how many treatments go with the issue (Phase 28); only
    // for someone who may see treatments (reads mirror writes)
    if (!hasPermission(req.user, 'can_log_treatments')) return res.json(parseRow(row))
    const linked = await db('treatments')
      .where('farm_id', req.farmId)
      .where('health_issue_id', req.params.id)
      .count('* as count')
      .first()
    res.json({ ...parseRow(row), treatment_count: Number(linked?.count ?? 0) })
  } catch (err) {
    next(err)
  }
})

// POST /api/health-issues — client may supply `id` (idempotent retry)
router.post('/', authorize('can_log_issues'), async (req, res, next) => {
  try {
    const { created, row } = await withWrite(req, (ctx) => issueWrites.create(ctx, req.body))
    const result = await issueQuery(req.farmId).where('h.id', row.id).first()
    res.status(created ? 201 : 200).json(parseRow(result))
  } catch (err) {
    next(err)
  }
})

// PATCH /api/health-issues/:id/status
router.patch('/:id/status', authorize('can_log_issues'), async (req, res, next) => {
  try {
    validate(issueWrites.statusSchema, req.body)
    await withWrite(req, (ctx) => issueWrites.update(ctx, req.params.id, req.body))
    res.json(parseRow(await issueQuery(req.farmId).where('h.id', req.params.id).first()))
  } catch (err) {
    next(err)
  }
})

// PATCH /api/health-issues/:id — edit (admin or the reporter; Phase 28) and/or status
router.patch('/:id', authorize('can_log_issues'), async (req, res, next) => {
  try {
    await withWrite(req, (ctx) => issueWrites.update(ctx, req.params.id, req.body))
    res.json(parseRow(await issueQuery(req.farmId).where('h.id', req.params.id).first()))
  } catch (err) {
    next(err)
  }
})

// DELETE /api/health-issues/:id — admin only; its treatments go with it
router.delete('/:id', requireAdmin, async (req, res, next) => {
  try {
    await withWrite(req, (ctx) => issueWrites.remove(ctx, req.params.id))
    res.json({ message: 'Health issue deleted' })
  } catch (err) {
    next(err)
  }
})

// --- Comments ---

// GET /api/health-issues/:id/comments
router.get('/:id/comments', authorize('can_log_issues'), async (req, res, next) => {
  try {
    const rows = await db('health_issue_comments as c')
      .where('c.farm_id', req.farmId)
      .join('users as u', 'c.user_id', 'u.id')
      .where('c.health_issue_id', req.params.id)
      .orderBy('c.created_at', 'asc')
      .select('c.*', 'u.full_name as author_name')
    res.json(rows)
  } catch (err) {
    next(err)
  }
})

// POST /api/health-issues/:id/comments
router.post('/:id/comments', authorize('can_log_issues'), async (req, res, next) => {
  try {
    const row = await withWrite(req, (ctx) => issueWrites.addComment(ctx, req.params.id, req.body))
    const created = await db('health_issue_comments as c')
      .join('users as u', 'c.user_id', 'u.id')
      .where('c.id', row.id)
      .where('c.farm_id', req.farmId)
      .select('c.*', 'u.full_name as author_name')
      .first()
    res.status(201).json(created)
  } catch (err) {
    next(err)
  }
})

// DELETE /api/health-issues/:id/comments/:commentId — admin only
router.delete('/:id/comments/:commentId', requireAdmin, async (req, res, next) => {
  try {
    await withWrite(req, (ctx) =>
      issueWrites.removeComment(ctx, req.params.id, req.params.commentId)
    )
    res.json({ message: 'Comment deleted' })
  } catch (err) {
    next(err)
  }
})

module.exports = router
