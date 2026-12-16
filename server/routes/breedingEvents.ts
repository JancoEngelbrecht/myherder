// @ts-nocheck
const express = require('express')
const db = require('../config/database')
const authenticate = require('../middleware/auth')
const authorize = require('../middleware/authorize')
const { requireAdmin } = authorize
const { joiMsg, MS_PER_DAY, validateQuery } = require('../helpers/constants')
const breedingWrites = require('../services/writes/breedingEvents')
const { withWrite } = require('../services/writes/context')
const {
  VALID_EVENT_TYPES,
  BIRTH_EVENT_TYPES,
  ALERT_CLEARED_BY,
  breedingQuerySchema,
} = require('../helpers/breedingSchemas')

const tenantScope = require('../middleware/tenantScope')

const router = express.Router()
router.use(authenticate)
router.use(tenantScope)

// ── Constants ─────────────────────────────────────────────────────────────────

const UPCOMING_HEAT_DAYS = 7
const UPCOMING_CALVING_DAYS = 14
const OVERDUE_LOOKBACK_DAYS = 30

// ── Query helpers ─────────────────────────────────────────────────────────────

function breedingQuery(farmId) {
  return db('breeding_events as be')
    .where('be.farm_id', farmId)
    .join('animals as c', 'be.animal_id', 'c.id')
    .leftJoin('animals as sire', 'be.sire_id', 'sire.id')
    .leftJoin('users as u', 'be.recorded_by', 'u.id')
    .whereNull('c.deleted_at')
    .select(
      'be.*',
      'c.tag_number',
      'c.name as animal_name',
      'c.status as animal_status',
      'sire.tag_number as sire_tag',
      'sire.name as sire_name',
      'u.full_name as recorded_by_name'
    )
}

const parseJsonFields = breedingWrites.parseRow

// Alert type raised by each expected-date column
const ALERT_FOR_COLUMN = {
  expected_next_heat: 'heat',
  expected_preg_check: 'preg_check',
  expected_calving: 'calving',
  expected_dry_off: 'dry_off',
}

// An alert from `be` clears once the animal has a later event (event_date >) of the
// alert's clearing set: a heat alert after a positive check, a calving alert once
// the calving is logged, a backfilled old insemination followed by its calving.
function whereNotReplaced(q, alertType) {
  return q.whereNotExists(function () {
    this.select(db.raw('1'))
      .from('breeding_events as later')
      .whereRaw('later.farm_id = be.farm_id')
      .whereRaw('later.animal_id = be.animal_id')
      .whereRaw('later.event_date > be.event_date')
      .whereIn('later.event_type', ALERT_CLEARED_BY[alertType])
    // A positive check replaces calving/dry-off alerts only with its own dates
    if (alertType === 'calving' || alertType === 'dry_off') {
      this.where((w) =>
        w
          .whereNot('later.event_type', 'preg_check_positive')
          .orWhereNotNull('later.expected_calving')
      )
    }
  })
}

// ── Routes ────────────────────────────────────────────────────────────────────

// GET /api/breeding-events/upcoming — events with alert dates in the next 14 days
// Returns: { heats, calvings, pregChecks, dryOffs, needsAttention }
// - heats/calvings/pregChecks/dryOffs: upcoming items within their lookahead window
// - needsAttention: overdue items from the past 30 days with is_overdue flag
// - All categories exclude dismissed events and deduplicate to latest event per cow
// - An alert clears once a later event replaces it (whereNotReplaced)
router.get('/upcoming', authorize('can_log_breeding'), async (req, res, next) => {
  try {
    const today = new Date().toISOString().slice(0, 10)
    const yesterday = new Date(Date.now() - MS_PER_DAY).toISOString().slice(0, 10)
    const heatDeadline = new Date(Date.now() + UPCOMING_HEAT_DAYS * MS_PER_DAY)
      .toISOString()
      .slice(0, 10)
    const calvingDeadline = new Date(Date.now() + UPCOMING_CALVING_DAYS * MS_PER_DAY)
      .toISOString()
      .slice(0, 10)
    const overdueCutoff = new Date(Date.now() - OVERDUE_LOOKBACK_DAYS * MS_PER_DAY)
      .toISOString()
      .slice(0, 10)

    // Base query: join cow+sire+user, exclude dismissed events
    const baseQuery = () => breedingQuery(req.farmId).whereNull('be.dismissed_at')

    // Build a date-range query for a specific auto-date column.
    // extraFilters: optional callback to add category-specific conditions (e.g. dry-off checks cow status)
    function dateRangeQuery(dateCol, from, to, extraFilters) {
      const q = baseQuery()
        .whereNotNull(`be.${dateCol}`)
        .where(`be.${dateCol}`, '>=', from)
        .where(`be.${dateCol}`, '<=', to)
        .orderBy(`be.${dateCol}`, 'asc')
      whereNotReplaced(q, ALERT_FOR_COLUMN[dateCol])
      if (extraFilters) extraFilters(q)
      return q
    }

    // Dry-off only applies to pregnant cows that aren't already dry
    const dryOffFilters = (q) => q.where('c.status', 'pregnant')

    // Fetch upcoming + overdue for all categories in parallel
    const [
      heatsRaw,
      calvingsRaw,
      pregChecksRaw,
      dryOffsRaw,
      overdueHeats,
      overdueCalvings,
      overduePregChecks,
      overdueDryOffs,
    ] = await Promise.all([
      // Upcoming
      dateRangeQuery('expected_next_heat', today, heatDeadline),
      dateRangeQuery('expected_calving', today, calvingDeadline),
      dateRangeQuery('expected_preg_check', today, heatDeadline),
      dateRangeQuery('expected_dry_off', today, calvingDeadline, dryOffFilters),
      // Overdue (past 30 days, strictly before today)
      dateRangeQuery('expected_next_heat', overdueCutoff, yesterday),
      dateRangeQuery('expected_calving', overdueCutoff, yesterday),
      dateRangeQuery('expected_preg_check', overdueCutoff, yesterday),
      dateRangeQuery('expected_dry_off', overdueCutoff, yesterday, dryOffFilters),
    ])

    // Deduplicate: keep only the latest event per cow for each category
    const latestPerCow = (rows, dateField) => {
      const map = {}
      for (const row of rows) {
        if (!map[row.animal_id] || row[dateField] > map[row.animal_id][dateField]) {
          map[row.animal_id] = row
        }
      }
      return Object.values(map).sort((a, b) =>
        String(a[dateField] ?? '').localeCompare(String(b[dateField] ?? ''))
      )
    }

    // Build needs-attention list: overdue items with alert metadata
    const toOverdueItems = (rows, alertType, dateField) =>
      latestPerCow(rows, dateField).map((row) => ({
        ...parseJsonFields(row),
        alert_type: alertType,
        alert_date: row[dateField],
        is_overdue: true,
      }))

    const needsAttention = [
      ...toOverdueItems(overdueHeats, 'heat', 'expected_next_heat'),
      ...toOverdueItems(overduePregChecks, 'preg_check', 'expected_preg_check'),
      ...toOverdueItems(overdueCalvings, 'calving', 'expected_calving'),
      ...toOverdueItems(overdueDryOffs, 'dry_off', 'expected_dry_off'),
    ].sort((a, b) => String(a.alert_date ?? '').localeCompare(String(b.alert_date ?? '')))

    res.json({
      heats: latestPerCow(heatsRaw, 'expected_next_heat').map(parseJsonFields),
      calvings: latestPerCow(calvingsRaw, 'expected_calving').map(parseJsonFields),
      pregChecks: latestPerCow(pregChecksRaw, 'expected_preg_check').map(parseJsonFields),
      dryOffs: latestPerCow(dryOffsRaw, 'expected_dry_off').map(parseJsonFields),
      needsAttention,
    })
  } catch (err) {
    next(err)
  }
})

// GET /api/breeding-events?animal_id=X&event_type=X&animal_status=X&date_from=X&date_to=X&page=N&limit=N
// - With animal_id only (no page/limit): returns plain array (per-animal repro views)
// - With page/limit (with or without animal_id): returns { data: [...], total: N } with server-side pagination
// - event_type: single value or comma-separated (e.g. "ai_insemination,bull_service")
// - animal_status: 'active', 'pregnant', or 'dry'
// - date_from / date_to: ISO date strings to filter event_date range
router.get('/', authorize('can_log_breeding'), async (req, res, next) => {
  try {
    const { error: qError, value: qValue } = validateQuery(breedingQuerySchema, req.query)
    if (qError) return res.status(400).json({ error: joiMsg(qError) })

    const { cow_id, event_type, cow_status, date_from, date_to } = qValue
    // Support both legacy cow_id and new animal_id query params
    const animal_id = qValue.animal_id || cow_id
    const animal_status = qValue.animal_status || cow_status
    const types = event_type ? event_type.split(',') : null

    // Validate event_type values
    if (types) {
      for (const t of types) {
        if (!VALID_EVENT_TYPES.includes(t)) {
          return res.status(400).json({ error: `Invalid event_type: ${t}` })
        }
      }
    }

    const applyTypeFilter = (q) => {
      if (types) q.whereIn('be.event_type', types)
    }

    const applyFilters = (q) => {
      applyTypeFilter(q)
      if (animal_status) {
        q.where('c.status', animal_status)
      }
      if (date_from) q.where('be.event_date', '>=', date_from)
      if (date_to) q.where('be.event_date', '<=', date_to)
    }

    // Per-animal query without pagination: plain array (used by AnimalReproView)
    if (animal_id && !qValue.page && !qValue.limit) {
      const query = breedingQuery(req.farmId)
        .orderBy('be.event_date', 'desc')
        .where('be.animal_id', animal_id)
      applyFilters(query)
      const rows = await query
      return res.json(rows.map(parseJsonFields))
    }

    // Paginated list (global or per-animal with page/limit)
    const page = Math.max(1, Number(qValue.page) || 1)
    const limit = Math.min(100, Math.max(1, Number(qValue.limit) || 20))
    const offset = (page - 1) * limit

    const applyAllFilters = (q) => {
      applyFilters(q)
      if (animal_id) q.where('be.animal_id', animal_id)
    }

    const [rows, [{ count }]] = await Promise.all([
      breedingQuery(req.farmId)
        .modify(applyAllFilters)
        .orderBy('be.event_date', 'desc')
        .orderBy('be.id', 'desc')
        .limit(limit)
        .offset(offset),
      db('breeding_events as be')
        .where('be.farm_id', req.farmId)
        .join('animals as c', 'be.animal_id', 'c.id')
        .whereNull('c.deleted_at')
        .modify(applyAllFilters)
        .count('be.id as count'),
    ])

    res.json({ data: rows.map(parseJsonFields), total: Number(count) })
  } catch (err) {
    next(err)
  }
})

// GET /api/breeding-events/:id
router.get('/:id', authorize('can_log_breeding'), async (req, res, next) => {
  try {
    const row = await breedingQuery(req.farmId).where('be.id', req.params.id).first()
    if (!row) return res.status(404).json({ error: 'Breeding event not found' })

    const parsed = parseJsonFields(row)

    // For birth events, include count of registered offspring
    if (BIRTH_EVENT_TYPES.includes(row.event_type)) {
      const countResult = await db('animals')
        .where({ birth_event_id: row.id, farm_id: req.farmId })
        .whereNull('deleted_at')
        .count('* as count')
        .first()
      parsed.registered_offspring = Number(countResult?.count ?? 0)
    }

    res.json(parsed)
  } catch (err) {
    next(err)
  }
})

// POST /api/breeding-events — client may supply `id` (idempotent retry)
router.post('/', authorize('can_log_breeding'), async (req, res, next) => {
  try {
    const { created, row } = await withWrite(req, (ctx) => breedingWrites.create(ctx, req.body))
    const result = await breedingQuery(req.farmId).where('be.id', row.id).first()
    res.status(created ? 201 : 200).json(parseJsonFields(result))
  } catch (err) {
    next(err)
  }
})

// PATCH /api/breeding-events/dismiss-batch — dismiss multiple events at once
// Must be defined before /:id to avoid Express matching "dismiss-batch" as :id
router.patch('/dismiss-batch', authorize('can_log_breeding'), async (req, res, next) => {
  try {
    const dismissed = await withWrite(req, (ctx) => breedingWrites.dismissBatch(ctx, req.body))
    res.json({ dismissed })
  } catch (err) {
    next(err)
  }
})

// PATCH /api/breeding-events/:id — admin only
router.patch('/:id', requireAdmin, async (req, res, next) => {
  try {
    await withWrite(req, (ctx) => breedingWrites.update(ctx, req.params.id, req.body))
    res.json(parseJsonFields(await breedingQuery(req.farmId).where('be.id', req.params.id).first()))
  } catch (err) {
    next(err)
  }
})

// PATCH /api/breeding-events/:id/dismiss
router.patch('/:id/dismiss', authorize('can_log_breeding'), async (req, res, next) => {
  try {
    await withWrite(req, (ctx) => breedingWrites.dismiss(ctx, req.params.id, req.body))
    res.json(parseJsonFields(await breedingQuery(req.farmId).where('be.id', req.params.id).first()))
  } catch (err) {
    next(err)
  }
})

// DELETE /api/breeding-events/:id — admin only
router.delete('/:id', requireAdmin, async (req, res, next) => {
  try {
    await withWrite(req, (ctx) => breedingWrites.remove(ctx, req.params.id))
    res.json({ message: 'Breeding event deleted' })
  } catch (err) {
    next(err)
  }
})

module.exports = router
