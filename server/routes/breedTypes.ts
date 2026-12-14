const express = require('express')
const Joi = require('joi')
const db = require('../config/database')
const authenticate = require('../middleware/auth')
const { requireAdmin } = require('../middleware/authorize')
const tenantScope = require('../middleware/tenantScope')
const breedTypeWrites = require('../services/writes/breedTypes')
const { withWrite } = require('../services/writes/context')
const { joiMsg, validateQuery } = require('../helpers/constants')

const router = express.Router()
router.use(authenticate)
router.use(tenantScope)

// ── Validation ───────────────────────────────────────────────────────────────

const breedTypeQuerySchema = Joi.object({
  all: Joi.string().valid('0', '1'),
  species_id: Joi.string().uuid(),
})

// ── Routes ───────────────────────────────────────────────────────────────────

// GET /api/breed-types — active only by default; ?all=1 for all
router.get('/', async (req, res, next) => {
  try {
    const { error: qError } = validateQuery(breedTypeQuerySchema, req.query)
    if (qError) return res.status(400).json({ error: joiMsg(qError) })

    const showAll =
      req.query.all === '1' && (req.user.role === 'admin' || req.user.role === 'super_admin')
    const query = db('breed_types')
      .where('farm_id', req.farmId)
      .where(showAll ? {} : { is_active: true })
      .orderBy('sort_order')
      .orderBy('name')

    if (req.query.species_id) query.where('species_id', req.query.species_id)

    const rows = await query
    res.json(rows)
  } catch (err) {
    next(err)
  }
})

// POST — admin only; client may supply `id` (idempotent retry)
router.post('/', requireAdmin, async (req, res, next) => {
  try {
    const { created, row } = await withWrite(req, (ctx) => breedTypeWrites.create(ctx, req.body))
    // Coerce booleans to 0/1 to match SQLite's stored representation
    res.status(created ? 201 : 200).json({
      ...row,
      is_active: row.is_active ? 1 : 0,
    })
  } catch (err) {
    next(err)
  }
})

// PUT /:id — admin only (code is immutable)
router.put('/:id', requireAdmin, async (req, res, next) => {
  try {
    res.json(await withWrite(req, (ctx) => breedTypeWrites.update(ctx, req.params.id, req.body)))
  } catch (err) {
    next(err)
  }
})

// DELETE /:id — admin only; blocked while records use this type
router.delete('/:id', requireAdmin, async (req, res, next) => {
  try {
    await withWrite(req, (ctx) => breedTypeWrites.remove(ctx, req.params.id))
    res.json({ message: 'Breed type deleted' })
  } catch (err) {
    next(err)
  }
})

module.exports = router
