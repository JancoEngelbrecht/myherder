// @ts-nocheck
const express = require('express')
const Joi = require('joi')
const bcrypt = require('bcryptjs')
const rateLimit = require('express-rate-limit')
const { Secret } = require('otpauth')
const db = require('../../config/database')
const { joiMsg, validateBody } = require('../../helpers/constants')
const { lockoutDuration, lockoutThreshold } = require('../../config/env')
const {
  isLockedOut,
  enrichWithSpecies,
  buildUserResponse,
  issueFullToken,
  verifyTempToken,
  generateRecoveryCodes,
  createTOTP,
} = require('./helpers')

const router = express.Router()

// ── Validation schemas ──────────────────────────────────────────

const verify2faSchema = Joi.object({
  code: Joi.string().min(6).max(20).required(),
})

const twoFactorLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'Too many 2FA attempts, please try again later' },
})

// ── POST /api/auth/setup-2fa — generate TOTP secret + recovery codes ────

router.post('/setup-2fa', twoFactorLimiter, async (req, res, next) => {
  try {
    const decoded = verifyTempToken(req, res)
    if (!decoded) return

    const user = await db('users').where({ id: decoded.id, is_active: true }).first()
    if (!user || user.role !== 'super_admin') {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    if (user.totp_enabled) {
      return res.status(409).json({ error: '2FA is already enabled' })
    }

    const secret = new Secret({ size: 20 })
    const totp = createTOTP(secret.base32, user.username)

    const plainCodes = generateRecoveryCodes()
    const hashedCodes = await Promise.all(plainCodes.map((code) => bcrypt.hash(code, 10)))

    await db('users')
      .where({ id: user.id })
      .update({
        totp_secret: secret.base32,
        recovery_codes: JSON.stringify(hashedCodes),
      })

    res.json({
      qr_uri: totp.toString(),
      secret: secret.base32,
      recovery_codes: plainCodes,
    })
  } catch (err) {
    next(err)
  }
})

// ── POST /api/auth/confirm-2fa — verify first TOTP code + enable 2FA ────

router.post('/confirm-2fa', twoFactorLimiter, async (req, res, next) => {
  try {
    const decoded = verifyTempToken(req, res)
    if (!decoded) return

    const { error, value } = validateBody(verify2faSchema, req.body)
    if (error) return res.status(400).json({ error: joiMsg(error) })

    const user = await db('users').where({ id: decoded.id, is_active: true }).first()
    if (!user || user.role !== 'super_admin' || !user.totp_secret) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    const totp = createTOTP(user.totp_secret, user.username)
    const delta = totp.validate({ token: value.code, window: 1 })

    if (delta === null) {
      return res.status(401).json({ error: 'Invalid code' })
    }

    await db('users').where({ id: user.id }).update({ totp_enabled: true })

    const freshUser = await db('users').where({ id: user.id }).first()
    await enrichWithSpecies(freshUser)
    const userPayload = buildUserResponse(freshUser)
    const token = issueFullToken(userPayload, 'password')

    res.json({ token, user: userPayload })
  } catch (err) {
    next(err)
  }
})

// ── POST /api/auth/verify-2fa — verify TOTP code or recovery code ───────

router.post('/verify-2fa', twoFactorLimiter, async (req, res, next) => {
  try {
    const decoded = verifyTempToken(req, res)
    if (!decoded) return

    const { error, value } = validateBody(verify2faSchema, req.body)
    if (error) return res.status(400).json({ error: joiMsg(error) })

    const user = await db('users').where({ id: decoded.id, is_active: true }).first()
    if (!user || user.role !== 'super_admin' || !user.totp_secret) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    if (isLockedOut(user)) {
      return res.status(423).json({ error: 'Account temporarily locked' })
    }

    const { code } = value

    // Try TOTP first
    const totp = createTOTP(user.totp_secret, user.username)
    const delta = totp.validate({ token: code, window: 1 })

    if (delta !== null) {
      // Reset failed attempts on successful TOTP
      if (user.failed_attempts > 0) {
        await db('users').where({ id: user.id }).update({ failed_attempts: 0, locked_until: null })
      }
      await enrichWithSpecies(user)
      const userPayload = buildUserResponse(user)
      const token = issueFullToken(userPayload, 'password')
      return res.json({ token, user: userPayload })
    }

    // Try recovery codes
    let recoveryCodes
    try {
      recoveryCodes = JSON.parse(user.recovery_codes || '[]')
    } catch {
      recoveryCodes = []
    }

    let matchedIndex = -1
    for (let i = 0; i < recoveryCodes.length; i++) {
      const match = await bcrypt.compare(code.toUpperCase(), recoveryCodes[i])
      if (match) {
        matchedIndex = i
        break
      }
    }

    if (matchedIndex === -1) {
      // Increment failed attempts on invalid 2FA code
      const attempts = (user.failed_attempts || 0) + 1
      const update = { failed_attempts: attempts }
      if (attempts >= lockoutThreshold) {
        update.locked_until = new Date(Date.now() + lockoutDuration).toISOString()
      }
      await db('users').where({ id: user.id }).update(update)
      return res.status(401).json({ error: 'Invalid code' })
    }

    // Consume the recovery code atomically
    recoveryCodes.splice(matchedIndex, 1)
    await db('users')
      .where({ id: user.id })
      .update({
        recovery_codes: JSON.stringify(recoveryCodes),
        failed_attempts: 0,
        locked_until: null,
      })

    await enrichWithSpecies(user)
    const userPayload = buildUserResponse(user)
    const token = issueFullToken(userPayload, 'password')
    res.json({ token, user: userPayload })
  } catch (err) {
    next(err)
  }
})

module.exports = router
