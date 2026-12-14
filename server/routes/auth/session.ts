// @ts-nocheck
const express = require('express')
const Joi = require('joi')
const bcrypt = require('bcryptjs')
const jwt = require('jsonwebtoken')
const rateLimit = require('express-rate-limit')
const db = require('../../config/database')
const { joiMsg, validateBody } = require('../../helpers/constants')
const { jwtSecret, loginRateLimitWindow, loginRateLimitMax } = require('../../config/env')
const {
  SKIP_SUPER_ADMIN_2FA,
  DUMMY_HASH,
  buildUserResponse,
  enrichWithSpecies,
  isLockedOut,
  checkAndApplyLockout,
  resolveFarm,
  issueTempToken,
  issueFullToken,
} = require('./helpers')

const router = express.Router()

// ── Validation schemas ──────────────────────────────────────────

const loginSchema = Joi.object({
  username: Joi.string().max(100).required(),
  password: Joi.string().max(128).required(),
  farm_code: Joi.string().max(20).uppercase().trim().allow('', null).optional(),
  remember_me: Joi.boolean().optional(),
})

const pinLoginSchema = Joi.object({
  username: Joi.string().max(100).required(),
  pin: Joi.string()
    .pattern(/^\d{4}$/)
    .required(),
  farm_code: Joi.string()
    .max(20)
    .uppercase()
    .trim()
    .required()
    .messages({ 'any.required': 'Farm code is required for PIN login' }),
  remember_me: Joi.boolean().optional(),
})

const loginLimiter = rateLimit({
  windowMs: loginRateLimitWindow,
  max: loginRateLimitMax,
  message: { error: 'Too many login attempts, try again later' },
})

const refreshLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: { error: 'Too many refresh attempts, please try again later' },
})

// ── POST /api/auth/login — password login ───────────────────────

router.post('/login', loginLimiter, async (req, res, next) => {
  try {
    const { error, value } = validateBody(loginSchema, req.body)
    if (error) return res.status(400).json({ error: joiMsg(error) })
    const { username, password, farm_code, remember_me } = value

    let user

    if (farm_code) {
      const farm = await resolveFarm(farm_code)
      if (!farm) {
        await bcrypt.compare(password, DUMMY_HASH)
        return res.status(401).json({ error: 'Invalid farm code' })
      }
      user = await db('users').where({ farm_id: farm.id, username, is_active: true }).first()
    } else {
      // No farm code — super-admin login only
      user = await db('users').where({ role: 'super_admin', username, is_active: true }).first()
    }

    if (!user || !user.password_hash) {
      await bcrypt.compare(password, DUMMY_HASH)
      return res.status(401).json({ error: 'Invalid credentials' })
    }

    if (isLockedOut(user)) {
      return res.status(423).json({ error: 'Account temporarily locked' })
    }

    const valid = await bcrypt.compare(password, user.password_hash)
    await checkAndApplyLockout(user, valid)

    if (!valid) {
      return res.status(401).json({ error: 'Invalid credentials' })
    }

    // Super-admin 2FA flow — always enforced unless SKIP_2FA=true (dev only)
    if (user.role === 'super_admin' && !SKIP_SUPER_ADMIN_2FA) {
      const tempToken = issueTempToken(user)
      if (!user.totp_enabled) {
        return res.json({ requires_totp_setup: true, temp_token: tempToken })
      }
      return res.json({ requires_2fa: true, temp_token: tempToken })
    }

    await enrichWithSpecies(user)
    const userPayload = buildUserResponse(user)
    const token = issueFullToken(userPayload, 'password', !!remember_me)
    res.json({ token, user: userPayload })
  } catch (err) {
    next(err)
  }
})

// ── POST /api/auth/login-pin — PIN login ────────────────────────

router.post('/login-pin', loginLimiter, async (req, res, next) => {
  try {
    const { error, value } = validateBody(pinLoginSchema, req.body)
    if (error) return res.status(400).json({ error: joiMsg(error) })
    const { username, pin, farm_code, remember_me } = value

    const farm = await resolveFarm(farm_code)
    if (!farm) {
      await bcrypt.compare(String(pin), DUMMY_HASH)
      return res.status(401).json({ error: 'Invalid farm code' })
    }

    const user = await db('users').where({ farm_id: farm.id, username, is_active: true }).first()

    if (!user || !user.pin_hash) {
      await bcrypt.compare(String(pin), DUMMY_HASH)
      return res.status(401).json({ error: 'Invalid credentials' })
    }

    if (isLockedOut(user)) {
      return res.status(423).json({ error: 'Account temporarily locked' })
    }

    const valid = await bcrypt.compare(String(pin), user.pin_hash)
    await checkAndApplyLockout(user, valid)

    if (!valid) {
      return res.status(401).json({ error: 'Invalid credentials' })
    }

    await enrichWithSpecies(user)
    const userPayload = buildUserResponse(user)
    const token = issueFullToken(userPayload, 'pin', !!remember_me)
    res.json({ token, user: userPayload })
  } catch (err) {
    next(err)
  }
})

// ── POST /api/auth/refresh — refresh JWT ────────────────────────

router.post('/refresh', refreshLimiter, async (req, res, next) => {
  try {
    const header = req.headers.authorization
    if (!header || !header.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'No token provided' })
    }

    let decoded
    try {
      decoded = jwt.verify(header.slice(7), jwtSecret)
    } catch {
      return res.status(401).json({ error: 'Invalid or expired token' })
    }

    if (decoded.type === 'temp') {
      return res.status(401).json({ error: 'Temporary tokens cannot be refreshed' })
    }

    const user = await db('users').where({ id: decoded.id, is_active: true }).first()
    if (!user) {
      return res.status(401).json({ error: 'User not found or inactive' })
    }

    if (typeof decoded.token_version !== 'number' || decoded.token_version !== user.token_version) {
      return res.status(401).json({ error: 'Token revoked' })
    }

    if (isLockedOut(user)) {
      return res.status(423).json({ error: 'Account temporarily locked' })
    }

    await enrichWithSpecies(user)
    const userPayload = buildUserResponse(user)
    const loginType = decoded.login_type || (decoded.role === 'admin' ? 'password' : 'pin')
    const token = issueFullToken(userPayload, loginType, !!decoded.remember_me)

    res.json({ token, user: userPayload })
  } catch (err) {
    next(err)
  }
})

module.exports = router
