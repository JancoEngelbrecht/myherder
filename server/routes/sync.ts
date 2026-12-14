const express = require('express')
const Joi = require('joi')
const rateLimit = require('express-rate-limit')
const authenticate = require('../middleware/auth')
const tenantScope = require('../middleware/tenantScope')
const db = require('../config/database')
const { processChange, pullData, logSync } = require('../services/syncService')
const { joiMsg, validateBody, validateQuery } = require('../helpers/constants')

const router = express.Router()

const syncPushLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  message: { error: 'Too many sync pushes, please try again later' },
})

// ── Validation ──────────────────────────────────────────────────

const pushSchema = Joi.object({
  deviceId: Joi.string().uuid().required(),
  changes: Joi.array()
    .items(
      Joi.object({
        entityType: Joi.string()
          .valid(
            'animals',
            'cows', // backward compat alias — accept for 1 release cycle
            'medications',
            'treatments',
            'healthIssues',
            'milkRecords',
            'breedingEvents',
            'breedTypes',
            'issueTypes'
          )
          .required(),
        action: Joi.string().valid('create', 'update', 'delete').required(),
        id: Joi.string().uuid().required(),
        data: Joi.object().allow(null),
        // Server updated_at the phone last saw (clash detection); absent for offline-created records
        baseUpdatedAt: Joi.string().isoDate().allow(null),
        // Legacy phone clock timestamp — accepted but no longer used for conflict resolution
        updatedAt: Joi.string().isoDate().allow(null),
      })
    )
    .min(1)
    .max(100)
    .required(),
})

const pullQuerySchema = Joi.object({
  since: Joi.string().isoDate().optional(),
  full: Joi.string().valid('1').optional(),
  deviceId: Joi.string().uuid().optional(),
})

// ── Routes ──────────────────────────────────────────────────────

// GET /api/sync/health — lightweight connectivity check (no auth)
router.get('/health', (_req, res) => {
  res.json({ ok: true, timestamp: new Date().toISOString() })
})

// POST /api/sync/push — push client changes to server
router.post('/push', syncPushLimiter, authenticate, tenantScope, async (req, res, next) => {
  try {
    const { error, value } = validateBody(pushSchema, req.body)
    if (error) return res.status(400).json({ error: joiMsg(error) })

    const { deviceId, changes } = value

    // Changes apply in queue order. Each runs in its own savepoint inside this
    // transaction: a failed item rolls back only itself (partial success is by design).
    const results = await db.transaction(async (trx) => {
      const batchResults = []
      for (const change of changes) {
        batchResults.push(await processChange(change, req.user, req.farmId, trx))
      }
      return batchResults
    })

    // Determine overall status
    const errorCount = results.filter((r) => r.status === 'error').length
    let status = 'success'
    if (errorCount === changes.length) status = 'failed'
    else if (errorCount > 0) status = 'partial'

    try {
      await logSync(req.user.id, deviceId, 'push', changes.length, status, null, req.farmId)
    } catch (e) {
      console.error('[sync] logSync failed:', e.message)
    }

    res.json({ results })
  } catch (err) {
    next(err)
  }
})

// GET /api/sync/pull — pull server data to client
router.get('/pull', authenticate, tenantScope, async (req, res, next) => {
  try {
    const { error, value } = validateQuery(pullQuerySchema, req.query)
    if (error) return res.status(400).json({ error: joiMsg(error) })

    const data = await pullData(value.since, value.full === '1', req.farmId, req.user)

    // Count total records for logging
    const totalRecords = Object.entries(data)
      .filter(([key]) => !['syncedAt', 'deleted', 'species', 'farmSpecies'].includes(key))
      .reduce((sum, [, records]) => sum + (Array.isArray(records) ? records.length : 0), 0)

    const deviceId = value.deviceId || 'unknown'
    try {
      await logSync(req.user.id, deviceId, 'pull', totalRecords, 'success', null, req.farmId)
    } catch (e) {
      console.error('[sync] logSync failed:', e.message)
    }

    res.json(data)
  } catch (err) {
    next(err)
  }
})

module.exports = router
