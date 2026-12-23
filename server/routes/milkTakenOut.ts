// Milk taken out (Phase 29 part B): milk taken out of a session's usable milk.
// Writes go through services/writes/milkTakenOut.ts (also used by sync push).
const express = require('express')
const Joi = require('joi')
const db = require('../config/database')
const authenticate = require('../middleware/auth')
const tenantScope = require('../middleware/tenantScope')
const authorize = require('../middleware/authorize')
const { ISO_DATE_RE, joiMsg, validateQuery } = require('../helpers/constants')
const { MILK_SESSIONS, sessionOrderSql } = require('../helpers/milkSessions')
const takenOutWrites = require('../services/writes/milkTakenOut')
const { withWrite } = require('../services/writes/context')

const router = express.Router()
router.use(authenticate)
router.use(tenantScope)

// ── Validation ──────────────────────────────────────────────────────────────

const querySchema = Joi.object({
  date: Joi.string().pattern(ISO_DATE_RE),
  session: Joi.string().valid(...MILK_SESSIONS),
  from: Joi.string().pattern(ISO_DATE_RE),
  to: Joi.string().pattern(ISO_DATE_RE),
})

function takenOutQuery(farmId) {
  return db('milk_taken_out as t')
    .where('t.farm_id', farmId)
    .leftJoin('users as u', 't.recorded_by', 'u.id')
    .select('t.*', 'u.full_name as recorded_by_name')
}

// ── Routes ──────────────────────────────────────────────────────────────────

// GET /api/milk-taken-out?date&session or ?from&to
router.get('/', authorize('can_record_milk'), async (req, res, next) => {
  try {
    const { error, value: q } = validateQuery(querySchema, req.query)
    if (error) return res.status(400).json({ error: joiMsg(error) })
    // Always a date or a range: never the whole table
    if (!q.date && !(q.from && q.to)) {
      return res.status(400).json({ error: 'date, or from and to, is required' })
    }
    const query = takenOutQuery(req.farmId)
    if (q.date) query.where('t.recording_date', q.date)
    if (q.from) query.where('t.recording_date', '>=', q.from)
    if (q.to) query.where('t.recording_date', '<=', q.to)
    if (q.session) query.where('t.session', q.session)
    query
      .orderBy('t.recording_date')
      .orderByRaw(sessionOrderSql('t.session'))
      .orderBy('t.created_at')
      .orderBy('t.id')
    res.json(await query)
  } catch (err) {
    next(err)
  }
})

// POST /api/milk-taken-out — client uuid: the same id again returns the saved row (200)
router.post('/', authorize('can_record_milk'), async (req, res, next) => {
  try {
    const { created, row } = await withWrite(req, (ctx) => takenOutWrites.create(ctx, req.body))
    res
      .status(created ? 201 : 200)
      .json(await takenOutQuery(req.farmId).where('t.id', row.id).first())
  } catch (err) {
    next(err)
  }
})

// PUT /api/milk-taken-out/:id — litres, reason, note; the recorder or an admin
router.put('/:id', authorize('can_record_milk'), async (req, res, next) => {
  try {
    await withWrite(req, (ctx) => takenOutWrites.update(ctx, req.params.id, req.body))
    res.json(await takenOutQuery(req.farmId).where('t.id', req.params.id).first())
  } catch (err) {
    next(err)
  }
})

// DELETE /api/milk-taken-out/:id — the recorder or an admin
router.delete('/:id', authorize('can_record_milk'), async (req, res, next) => {
  try {
    await withWrite(req, (ctx) => takenOutWrites.remove(ctx, req.params.id))
    res.json({ message: 'Milk taken out deleted' })
  } catch (err) {
    next(err)
  }
})

module.exports = router
