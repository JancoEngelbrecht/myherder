// @ts-nocheck
// ── Breeding alerts: farm rules (and, from Slice 4, per-cow mutes) ─
const express = require('express')
const Joi = require('joi')
const db = require('../config/database')
const authenticate = require('../middleware/auth')
const authorize = require('../middleware/authorize')
const { requireAdmin } = authorize
const tenantScope = require('../middleware/tenantScope')
const { joiMsg, validateBody } = require('../helpers/constants')
const { logAudit } = require('../services/auditService')
const { ALERT_TYPES } = require('../services/breedingDueService')
const { getSettings, saveSettings } = require('../services/breedingAlertSettings')

const router = express.Router()
router.use(authenticate)
router.use(tenantScope)

// ── Validation ───────────────────────────────────────────────────

const typeSchema = Joi.object({
  enabled: Joi.boolean().required(),
  days_ahead: Joi.number().integer().min(0).max(30).required(),
})

const settingsSchema = Joi.object({
  enabled: Joi.boolean().required(),
  types: Joi.object(Object.fromEntries(ALERT_TYPES.map((type) => [type, typeSchema.required()])))
    .required()
    .unknown(false),
  send_times: Joi.array()
    .items(Joi.string().pattern(/^([01]\d|2[0-3]):[0-5]\d$/))
    .min(1)
    .max(4)
    .unique()
    .required(),
  send_days: Joi.array()
    .items(Joi.number().integer().min(1).max(7))
    .min(1)
    .max(7)
    .unique()
    .required(),
})

// ── Settings ─────────────────────────────────────────────────────

// GET /api/breeding-alerts/settings — the farm's rules (defaults if never saved)
router.get('/settings', authorize('can_log_breeding'), async (req, res, next) => {
  try {
    res.json(await getSettings(db, req.farmId))
  } catch (err) {
    next(err)
  }
})

// PUT /api/breeding-alerts/settings — admin only; replaces the rules
router.put('/settings', requireAdmin, async (req, res, next) => {
  try {
    const { error, value } = validateBody(settingsSchema, req.body)
    if (error) return res.status(400).json({ error: joiMsg(error) })
    const settings = {
      ...value,
      send_times: [...value.send_times].sort(),
      send_days: [...value.send_days].sort((a, b) => a - b),
    }
    const before = await getSettings(db, req.farmId)
    await saveSettings(db, req.farmId, settings)
    await logAudit({
      farmId: req.farmId,
      userId: req.user.id,
      action: 'update',
      entityType: 'setting',
      entityId: 'breeding_alert_settings',
      oldValues: before,
      newValues: settings,
    })
    res.json(settings)
  } catch (err) {
    next(err)
  }
})

module.exports = router
