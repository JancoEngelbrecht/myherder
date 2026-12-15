// @ts-nocheck
const express = require('express')
const Joi = require('joi')
const db = require('../config/database')
const auth = require('../middleware/auth')
const tenantScope = require('../middleware/tenantScope')
const authorize = require('../middleware/authorize')
const { requireAdmin } = authorize
const animalWrites = require('../services/writes/animals')
const { withWrite } = require('../services/writes/context')
const {
  ISO_DATE_RE,
  MAX_SEARCH_LENGTH,
  MAX_PAGE_SIZE,
  DEFAULT_PAGE_SIZE,
  parsePagination,
  ANIMAL_STATUSES,
  joiMsg,
  validateQuery,
} = require('../helpers/constants')
const { isMySQL } = require('./analytics/helpers')

const router = express.Router()
router.use(auth)
router.use(tenantScope)

// ── Validation schemas ──────────────────────────────────────────

const animalQuerySchema = Joi.object({
  search: Joi.string().max(100).allow(''),
  status: Joi.string().valid(...ANIMAL_STATUSES),
  sex: Joi.string().valid('female', 'male'),
  breed_type_id: Joi.string().max(36),
  life_phase: Joi.string().valid(
    'calf',
    'heifer',
    'cow',
    'young_bull',
    'bull',
    'lamb',
    'ewe',
    'ram'
  ),
  species_id: Joi.string().uuid(),
  birth_event_id: Joi.string().uuid(),
  pregnant: Joi.string().valid('0', '1', 'true', 'false'),
  dim_min: Joi.number().integer().min(0),
  dim_max: Joi.number().integer().min(0),
  calving_after: Joi.string().pattern(ISO_DATE_RE),
  calving_before: Joi.string().pattern(ISO_DATE_RE),
  yield_min: Joi.number().min(0),
  yield_max: Joi.number().min(0),
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(MAX_PAGE_SIZE),
  sort: Joi.string().valid('tag_number', 'name', 'dob', 'status'),
  order: Joi.string().valid('asc', 'desc'),
})

// ── Routes ──────────────────────────────────────────────────────

// ── Life-phase SQL CASE expression ───
// Mirrors computeLifePhase() (server/helpers/lifePhase.ts) using breed-specific thresholds.
// Female cattle are calf → heifer by age; only life_phase_override = 'cow' (set by a
// calving, or by hand) makes a cow.
// Species-aware: uses lamb/ewe/ram for sheep, calf/heifer/cow/young_bull/bull for cattle
// Portable: uses DATEDIFF on MySQL, julianday on SQLite
function lifePhaseSql() {
  const ageMonths = isMySQL()
    ? 'DATEDIFF(NOW(), c.dob) / 30.44'
    : "(julianday('now') - julianday(c.dob)) / 30.44"
  return `CASE
    WHEN c.life_phase_override IS NOT NULL THEN c.life_phase_override
    WHEN sp.code = 'sheep' THEN CASE
      WHEN c.dob IS NULL AND c.sex = 'male' THEN 'ram'
      WHEN c.dob IS NULL THEN 'ewe'
      WHEN c.sex = 'male' AND ${ageMonths} < COALESCE(bt.calf_max_months, 6) THEN 'lamb'
      WHEN c.sex = 'male' AND ${ageMonths} < COALESCE(bt.young_bull_min_months, 12) THEN 'ram'
      WHEN c.sex = 'male' THEN 'ram'
      WHEN ${ageMonths} < COALESCE(bt.calf_max_months, 6) THEN 'lamb'
      WHEN ${ageMonths} < COALESCE(bt.heifer_min_months, 12) THEN 'ewe'
      ELSE 'ewe'
    END
    ELSE CASE
      WHEN c.dob IS NULL AND c.sex = 'male' THEN 'bull'
      WHEN c.dob IS NULL THEN 'heifer'
      WHEN c.sex = 'male' AND ${ageMonths} < COALESCE(bt.calf_max_months, 6) THEN 'calf'
      WHEN c.sex = 'male' AND ${ageMonths} < COALESCE(bt.young_bull_min_months, 15) THEN 'young_bull'
      WHEN c.sex = 'male' THEN 'bull'
      WHEN ${ageMonths} < COALESCE(bt.calf_max_months, 6) THEN 'calf'
      ELSE 'heifer'
    END
  END`
}

// ── Last calving date subquery (plain string) ───
const LAST_CALVING_SQL = `(
    SELECT MAX(be.event_date)
    FROM breeding_events be
    WHERE be.animal_id = c.id AND be.event_type IN ('calving', 'lambing') AND be.farm_id = c.farm_id
  )`

// GET /api/animals
router.get('/', authorize('can_manage_animals'), async (req, res, next) => {
  try {
    const { error: qError, value: q } = validateQuery(animalQuerySchema, req.query)
    if (qError) return res.status(400).json({ error: joiMsg(qError) })

    const query = db('animals as c')
      .where('c.farm_id', req.farmId)
      .leftJoin('breed_types as bt', 'c.breed_type_id', 'bt.id')
      .leftJoin('species as sp', 'c.species_id', 'sp.id')
      .select(
        'c.*',
        'bt.name as breed_type_name',
        'bt.code as breed_type_code',
        db.raw(`${LAST_CALVING_SQL} as last_calving_date`)
      )
      .whereNull('c.deleted_at')

    // Search with input length guard
    if (q.search) {
      const search = String(q.search).slice(0, MAX_SEARCH_LENGTH)
      const s = `%${search}%`
      query.where(function () {
        this.where('c.tag_number', 'like', s).orWhere('c.name', 'like', s)
      })
    }

    if (q.status) query.where('c.status', q.status)
    if (q.sex) query.where('c.sex', q.sex)
    if (q.species_id) query.where('c.species_id', q.species_id)
    if (q.birth_event_id) query.where('c.birth_event_id', q.birth_event_id)

    // Breed filter: match by code to handle cross-farm breed_type_id mismatches
    // (animals may reference breed types seeded under a different farm_id)
    if (q.breed_type_id) {
      const selectedBt = await db('breed_types').where('id', q.breed_type_id).select('code').first()
      if (selectedBt) {
        const matchingIds = await db('breed_types').where('code', selectedBt.code).pluck('id')
        query.whereIn('c.breed_type_id', matchingIds)
      } else {
        query.where('c.breed_type_id', q.breed_type_id)
      }
    }

    // Life phase filter (SQL-computed from dob/sex/breed thresholds)
    if (q.life_phase) {
      query.whereRaw(`(${lifePhaseSql()}) = ?`, [q.life_phase])
    }

    // Pregnant filter (uses animal.status which is updated by breeding events)
    if (q.pregnant !== undefined) {
      if (q.pregnant === 'true' || q.pregnant === '1') {
        query.where('c.status', 'pregnant')
      } else {
        query.whereNot('c.status', 'pregnant')
      }
    }

    // Days in Milk range (days since last calving)
    if (q.dim_min !== undefined || q.dim_max !== undefined) {
      const dimExpr = isMySQL()
        ? `DATEDIFF(NOW(), ${LAST_CALVING_SQL})`
        : `julianday('now') - julianday(${LAST_CALVING_SQL})`
      if (q.dim_min !== undefined) {
        const dimMin = parseInt(String(q.dim_min), 10)
        if (!isNaN(dimMin) && dimMin >= 0) {
          query.whereRaw(`${dimExpr} >= ?`, [dimMin])
        }
      }
      if (q.dim_max !== undefined) {
        const dimMax = parseInt(String(q.dim_max), 10)
        if (!isNaN(dimMax) && dimMax >= 0) {
          query.whereRaw(`${dimExpr} <= ?`, [dimMax])
        }
      }
    }

    // Last calving date range
    if (q.calving_after) query.whereRaw(`${LAST_CALVING_SQL} >= ?`, [q.calving_after])
    if (q.calving_before) query.whereRaw(`${LAST_CALVING_SQL} <= ?`, [q.calving_before])

    // Average daily milk yield range (last 7 days)
    // Pre-aggregate once via a derived table then LEFT JOIN — avoids one correlated
    // subquery per animal row (O(n) → O(1) extra query).
    if (q.yield_min !== undefined || q.yield_max !== undefined) {
      const sevenDaysAgo = isMySQL() ? 'DATE_SUB(NOW(), INTERVAL 7 DAY)' : "date('now', '-7 days')"

      // Build the derived table: sum litres per (animal, day) then average across days
      const dailyYieldsSub = db
        .from(
          db('milk_records as mr_inner')
            .where('mr_inner.farm_id', req.farmId)
            .whereRaw(`mr_inner.recording_date >= ${sevenDaysAgo}`)
            .select('mr_inner.animal_id')
            .select(db.raw('SUM(mr_inner.litres) as daily_total'))
            .groupBy('mr_inner.animal_id', 'mr_inner.recording_date')
            .as('_daily')
        )
        .select('_daily.animal_id')
        .select(db.raw('AVG(_daily.daily_total) as avg_daily_yield'))
        .groupBy('_daily.animal_id')
        .as('yield_agg')

      query.leftJoin(dailyYieldsSub, 'yield_agg.animal_id', 'c.id')

      if (q.yield_min !== undefined) {
        const yMin = parseFloat(String(q.yield_min))
        if (!isNaN(yMin) && yMin >= 0) query.whereRaw('yield_agg.avg_daily_yield >= ?', [yMin])
      }
      if (q.yield_max !== undefined) {
        const yMax = parseFloat(String(q.yield_max))
        if (!isNaN(yMax) && yMax >= 0) query.whereRaw('yield_agg.avg_daily_yield <= ?', [yMax])
      }
    }

    const sortMap = { tag_number: 'c.tag_number', name: 'c.name', dob: 'c.dob', status: 'c.status' }
    const sortCol = sortMap[String(q.sort)] || 'c.tag_number'
    const sortOrder = q.order === 'desc' ? 'desc' : 'asc'

    // When page/limit not provided, return all animals (used by MilkRecordingView etc.)
    const paginated = q.page !== undefined || q.limit !== undefined

    if (paginated) {
      const { limit, offset } = parsePagination(q, { defaultLimit: DEFAULT_PAGE_SIZE })
      const [countRow, animals] = await Promise.all([
        query.clone().clearSelect().clearOrder().count('* as count').first(),
        query.orderBy(sortCol, sortOrder).limit(limit).offset(offset),
      ])
      const total = Number(countRow?.count ?? 0)
      res.set('X-Total-Count', String(total))
      res.json(animals)
    } else {
      const animals = await query.orderBy(sortCol, sortOrder)
      res.set('X-Total-Count', String(animals.length))
      res.json(animals)
    }
  } catch (err) {
    // Temporary: surface SQL error details for debugging
    if (err.sqlMessage || err.code) {
      console.error(
        'GET /api/animals SQL error:',
        err.sqlMessage || err.message,
        'code:',
        err.code,
        'query:',
        req.query
      )
      return res.status(500).json({ error: err.sqlMessage || err.message })
    }
    next(err)
  }
})

// GET /api/animals/:id
router.get('/:id', authorize('can_manage_animals'), async (req, res, next) => {
  try {
    // Single query with LEFT JOINs to resolve sire/dam names
    const animal = await db('animals as c')
      .where('c.id', req.params.id)
      .where('c.farm_id', req.farmId)
      .whereNull('c.deleted_at')
      .leftJoin('animals as sire', 'c.sire_id', 'sire.id')
      .leftJoin('animals as dam', 'c.dam_id', 'dam.id')
      .leftJoin('breed_types as bt', 'c.breed_type_id', 'bt.id')
      .leftJoin('species as sp', 'c.species_id', 'sp.id')
      .select(
        'c.*',
        db.raw('COALESCE(sire.name, sire.tag_number) as sire_name'),
        db.raw('COALESCE(dam.name, dam.tag_number) as dam_name'),
        'bt.name as breed_type_name',
        'bt.code as breed_type_code',
        'sp.code as species_code'
      )
      .first()

    if (!animal) {
      return res.status(404).json({ error: 'Animal not found' })
    }

    res.json(animal)
  } catch (err) {
    next(err)
  }
})

// POST /api/animals — client may supply `id` (idempotent retry)
router.post('/', authorize('can_manage_animals'), async (req, res, next) => {
  try {
    const { created, row } = await withWrite(req, (ctx) => animalWrites.create(ctx, req.body))
    // Coerce booleans to 0/1 to match SQLite's stored representation
    const response = { ...row }
    if (response.is_external !== undefined) response.is_external = response.is_external ? 1 : 0
    res.status(created ? 201 : 200).json(response)
  } catch (err) {
    next(err)
  }
})

// POST /api/animals/batch — create up to 500 animals in one transaction
router.post('/batch', authorize('can_manage_animals'), async (req, res, next) => {
  try {
    const rows = await withWrite(req, (ctx) => animalWrites.createBatch(ctx, req.body))
    res.status(201).json({ created: rows.length, animals: rows })
  } catch (err) {
    next(err)
  }
})

// POST /api/animals/batch-delete — soft-delete multiple animals, admin only
router.post('/batch-delete', requireAdmin, async (req, res, next) => {
  try {
    const deleted = await withWrite(req, (ctx) => animalWrites.removeMany(ctx, req.body))
    res.json({ deleted })
  } catch (err) {
    next(err)
  }
})

// PUT /api/animals/:id
router.put('/:id', authorize('can_manage_animals'), async (req, res, next) => {
  try {
    const updated = await withWrite(req, (ctx) => animalWrites.update(ctx, req.params.id, req.body))
    res.json(updated)
  } catch (err) {
    next(err)
  }
})

// DELETE /api/animals/:id — soft delete (tag renamed to free it), admin only
router.delete('/:id', requireAdmin, async (req, res, next) => {
  try {
    await withWrite(req, (ctx) => animalWrites.remove(ctx, req.params.id))
    res.json({ message: 'Animal deleted' })
  } catch (err) {
    next(err)
  }
})

module.exports = router
