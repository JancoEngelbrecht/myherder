// @ts-nocheck
const express = require('express')
const db = require('../config/database')
const authenticate = require('../middleware/auth')
const authorize = require('../middleware/authorize')
const { requireAdmin } = authorize
const { joiMsg, validateQuery } = require('../helpers/constants')
const breedingWrites = require('../services/writes/breedingEvents')
const { withWrite } = require('../services/writes/context')
const {
  VALID_EVENT_TYPES,
  BIRTH_EVENT_TYPES,
  breedingQuerySchema,
} = require('../helpers/breedingSchemas')

const tenantScope = require('../middleware/tenantScope')
const {
  getDueByType,
  loadMuted,
  flagMuted,
  ALERT_TYPES,
} = require('../services/breedingDueService')
const { getSettings } = require('../services/breedingAlertSettings')
const { farmClock } = require('../helpers/farmTime')

const router = express.Router()
router.use(authenticate)
router.use(tenantScope)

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

// ── Routes ────────────────────────────────────────────────────────────────────

// GET /api/breeding-events/upcoming — events with alert dates in the next 14 days
// Returns: { heats, calvings, pregChecks, dryOffs, needsAttention, heifersReady }
// - every item carries `muted` (phone alerts off for that animal + type; still listed)
// - heats/calvings/pregChecks/dryOffs: upcoming items within their lookahead window
// - needsAttention: overdue items from the past 30 days with is_overdue flag
// - All categories exclude dismissed events and deduplicate to latest event per cow
// - An alert clears once a later event replaces it (whereNotReplaced)
router.get('/upcoming', authorize('can_log_breeding'), async (req, res, next) => {
  try {
    // The farm's own windows (settings), so the list and the phone alerts agree
    const settings = await getSettings(db, req.farmId)
    const daysAhead = Object.fromEntries(
      ALERT_TYPES.map((type) => [type, settings.types[type].days_ahead])
    )
    // Late heifers are listed only when the farm switched them on
    const types = ALERT_TYPES.filter(
      (type) => type !== 'heifer_ready' || settings.types[type].enabled
    )
    const due = await getDueByType(db, req.farmId, { today: farmClock().date, daysAhead, types })
    res.json(flagMuted(due, await loadMuted(db, req.farmId)))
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
