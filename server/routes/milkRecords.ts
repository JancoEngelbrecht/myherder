const express = require('express')
const Joi = require('joi')
const db = require('../config/database')
const authenticate = require('../middleware/auth')
const tenantScope = require('../middleware/tenantScope')
const authorize = require('../middleware/authorize')
const {
  ISO_DATE_RE,
  MAX_SEARCH_LENGTH,
  MAX_PAGE_SIZE,
  joiMsg,
  validateQuery,
} = require('../helpers/constants')
const milkWrites = require('../services/writes/milkRecords')
const { withWrite } = require('../services/writes/context')
const { activeMilkWithdrawals } = require('../services/treatmentReads')
const { milkSums, takenOut } = require('../helpers/usableMilk')
const { VALID_SESSIONS } = milkWrites

const router = express.Router()
router.use(authenticate)
router.use(tenantScope)

const VALID_SORT_FIELDS = ['recording_date', 'litres', 'tag_number']
const VALID_ORDERS = ['asc', 'desc']

// ── Validation ──────────────────────────────────────────────────────────────

const querySchema = Joi.object({
  date: Joi.string().pattern(ISO_DATE_RE),
  from: Joi.string().pattern(ISO_DATE_RE),
  to: Joi.string().pattern(ISO_DATE_RE),
  session: Joi.string().valid(...VALID_SESSIONS),
  animal_id: Joi.string().uuid(),
  recorded_by: Joi.string().uuid(),
  search: Joi.string().max(MAX_SEARCH_LENGTH).allow(''),
  discarded: Joi.boolean(),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(MAX_PAGE_SIZE),
  sort: Joi.string().valid(...VALID_SORT_FIELDS),
  order: Joi.string().valid(...VALID_ORDERS),
})

function milkQuery(farmId) {
  return db('milk_records as mr')
    .where('mr.farm_id', farmId)
    .join('animals as c', 'mr.animal_id', 'c.id')
    .join('users as u', 'mr.recorded_by', 'u.id')
    .whereNull('c.deleted_at')
    .select(
      'mr.*',
      'c.tag_number',
      'c.name as animal_name',
      'c.status as animal_status',
      'u.full_name as recorded_by_name'
    )
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function applyFilters(query, params) {
  const { date, from, to, session, animal_id, recorded_by, search, discarded } = params
  if (date) query.where('mr.recording_date', date)
  if (from) query.where('mr.recording_date', '>=', from)
  if (to) query.where('mr.recording_date', '<=', to)
  if (session) query.where('mr.session', session)
  if (animal_id) query.where('mr.animal_id', animal_id)
  if (recorded_by) query.where('mr.recorded_by', recorded_by)
  if (search) {
    const s = `%${search}%`
    query.where(function () {
      this.where('c.tag_number', 'like', s)
        .orWhere('c.name', 'like', s)
        .orWhere('u.full_name', 'like', s)
        .orWhere('mr.sample_number', 'like', s)
    })
  }
  if (discarded != null) query.where('mr.milk_discarded', discarded ? 1 : 0)
}

const SORT_COLUMN_MAP = {
  recording_date: 'mr.recording_date',
  litres: 'mr.litres',
  tag_number: 'c.tag_number',
}

// ── Routes ──────────────────────────────────────────────────────────────────

// GET /api/milk-records
// Legacy: ?date&session&cow_id → plain array
// Enhanced: ?from&to&recorded_by&page&limit&sort&order → { data, total }
router.get('/', authorize('can_record_milk'), async (req, res, next) => {
  try {
    const { error, value } = validateQuery(querySchema, req.query)
    if (error) return res.status(400).json({ error: joiMsg(error) })

    const paginated = value.page != null || value.limit != null

    // Guard: legacy (non-paginated) callers must supply at least one date/animal filter
    // to prevent full-table scans on large farms.
    if (!paginated && !value.date && !value.from && !value.to && !value.animal_id) {
      return res.status(400).json({ error: 'date, from, to, animal_id, or pagination required' })
    }

    const sortCol = SORT_COLUMN_MAP[value.sort || 'recording_date']
    const order = value.order || 'desc'

    // mr.id breaks ties (same date), so a row never shows on two pages or none
    const query = milkQuery(req.farmId).orderBy(sortCol, order).orderBy('mr.id', order)
    applyFilters(query, value)

    if (!paginated) {
      // Legacy mode: default sort by tag_number asc for recording page
      query.clear('order').orderBy('c.tag_number', 'asc').orderBy('mr.id', 'asc')
      return res.json(await query)
    }

    const page = value.page || 1
    const limit = value.limit || 25

    // Count total matching rows
    const countQuery = db('milk_records as mr')
      .where('mr.farm_id', req.farmId)
      .join('animals as c', 'mr.animal_id', 'c.id')
      .join('users as u', 'mr.recorded_by', 'u.id')
      .whereNull('c.deleted_at')
    applyFilters(countQuery, value)

    const [[{ cnt }], data] = await Promise.all([
      countQuery.count('mr.id as cnt'),
      query.limit(limit).offset((page - 1) * limit),
    ])
    res.json({ data, total: Number(cnt) })
  } catch (err) {
    next(err)
  }
})

// GET /api/milk-records/withdrawals — cows whose milk may not go into the tank, and until when.
// For everyone who records milk, also without can_log_treatments: only the cow and the date.
router.get('/withdrawals', authorize('can_record_milk'), async (req, res, next) => {
  try {
    res.json(await activeMilkWithdrawals(req.farmId))
  } catch (err) {
    next(err)
  }
})

// GET /api/milk-records/recorders — distinct users who have recorded milk on this farm
router.get('/recorders', authorize('can_record_milk'), async (req, res, next) => {
  try {
    const rows = await db('milk_records as mr')
      .where('mr.farm_id', req.farmId)
      .join('users as u', 'mr.recorded_by', 'u.id')
      .distinct('u.id', 'u.full_name')
      .orderBy('u.full_name', 'asc')
    res.json(rows)
  } catch (err) {
    next(err)
  }
})

// GET /api/milk-records/summary?date=YYYY-MM-DD
// Per session and day: total (= milk given), discarded, count; and since Phase 29 the
// split of the discarded milk (withdrawal, calf), taken_out (part B) and
// usable = total − discarded − taken out (not clamped: a negative total shows).
router.get('/summary', authorize('can_record_milk'), async (req, res, next) => {
  try {
    const { date } = req.query
    if (!date) return res.status(400).json({ error: 'date query param required' })
    if (!ISO_DATE_RE.test(date))
      return res.status(400).json({ error: 'Invalid date format — expected YYYY-MM-DD' })

    const sums = milkSums('mr')
    const rows = await db('milk_records as mr')
      .where('mr.farm_id', req.farmId)
      .join('animals as c', 'mr.animal_id', 'c.id')
      .whereNull('c.deleted_at')
      .where('mr.recording_date', date)
      .select(
        'mr.session',
        db.raw(`${sums.given} as total`),
        db.raw('COUNT(*) as count'),
        db.raw(`${sums.discarded} as discarded`),
        db.raw(`${sums.withdrawal} as withdrawal`),
        db.raw(`${sums.calf} as calf`),
        db.raw(`${sums.usable} as usable`)
      )
      .groupBy('mr.session')
    const outRows = await takenOut(db, req.farmId)
      .where('recording_date', date)
      .select('session')
      .sum('litres as litres')
      .groupBy('session')

    const round = (n) => Math.round(n * 100) / 100
    const FIELDS = ['total', 'discarded', 'withdrawal', 'calf', 'taken_out', 'usable']
    const empty = () => ({ ...Object.fromEntries(FIELDS.map((f) => [f, 0])), count: 0 })
    const summary = {
      ...Object.fromEntries(VALID_SESSIONS.map((s) => [s, empty()])),
      day: empty(),
    }

    for (const row of rows) {
      const entry = { ...empty(), count: Number(row.count) || 0 }
      for (const f of FIELDS) entry[f] = round(Number(row[f]) || 0)
      summary[row.session] = entry
    }
    for (const row of outRows) {
      const entry = summary[row.session] ?? (summary[row.session] = empty())
      entry.taken_out = round(Number(row.litres) || 0)
      entry.usable = round(entry.usable - entry.taken_out)
    }
    for (const [session, entry] of Object.entries(summary)) {
      if (session === 'day') continue
      summary.day.count += entry.count
      for (const f of FIELDS) summary.day[f] += entry[f]
    }
    for (const f of FIELDS) summary.day[f] = round(summary.day[f])

    res.json({ date, sessions: summary })
  } catch (err) {
    next(err)
  }
})

// GET /api/milk-records/:id
router.get('/:id', authorize('can_record_milk'), async (req, res, next) => {
  try {
    const row = await milkQuery(req.farmId).where('mr.id', req.params.id).first()
    if (!row) return res.status(404).json({ error: 'Milk record not found' })
    res.json(row)
  } catch (err) {
    next(err)
  }
})

// POST /api/milk-records — client may supply `id` (idempotent retry)
router.post('/', authorize('can_record_milk'), async (req, res, next) => {
  try {
    const { created, row } = await withWrite(req, (ctx) => milkWrites.create(ctx, req.body))
    const result = await milkQuery(req.farmId).where('mr.id', row.id).first()
    res.status(created ? 201 : 200).json(result)
  } catch (err) {
    next(err)
  }
})

// PUT /api/milk-records/:id
router.put('/:id', authorize('can_record_milk'), async (req, res, next) => {
  try {
    await withWrite(req, (ctx) => milkWrites.update(ctx, req.params.id, req.body))
    res.json(await milkQuery(req.farmId).where('mr.id', req.params.id).first())
  } catch (err) {
    next(err)
  }
})

// DELETE /api/milk-records/:id — the recorder or an admin (checked in the write service)
router.delete('/:id', authorize('can_record_milk'), async (req, res, next) => {
  try {
    await withWrite(req, (ctx) => milkWrites.remove(ctx, req.params.id))
    res.json({ message: 'Milk record deleted' })
  } catch (err) {
    next(err)
  }
})

module.exports = router
