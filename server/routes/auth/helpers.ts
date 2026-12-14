// @ts-nocheck
const jwt = require('jsonwebtoken')
const crypto = require('crypto')
const { TOTP, Secret } = require('otpauth')
const db = require('../../config/database')
const {
  jwtSecret,
  jwtExpiryPassword,
  jwtExpiryPin,
  lockoutDuration,
  lockoutThreshold,
} = require('../../config/env')

// ── 2FA bypass (dev only, refuse in prod) ───────────────────────
const SKIP_SUPER_ADMIN_2FA = process.env.SKIP_2FA === 'true'
if (SKIP_SUPER_ADMIN_2FA && process.env.NODE_ENV === 'production') {
  throw new Error('SKIP_2FA=true is not permitted in production')
}
if (SKIP_SUPER_ADMIN_2FA) {
  process.stderr.write('[WARNING] SKIP_2FA=true — super_admin 2FA bypassed (dev only)\n')
}

// Pre-hashed dummy value for constant-time comparison when user not found
const DUMMY_HASH = '$2a$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234'

const TEMP_TOKEN_EXPIRY = '10m'
const REMEMBER_ME_EXPIRY = '90d'
const RECOVERY_CODE_COUNT = 8
const RECOVERY_CODE_LENGTH = 8

// ── Helpers ──────────────────────────────────────────────────────

function buildUserResponse(user) {
  let permissions = user.permissions
  if (typeof permissions === 'string') {
    try {
      permissions = JSON.parse(permissions)
    } catch {
      permissions = []
    }
  }
  const resp = {
    id: user.id,
    farm_id: user.farm_id,
    username: user.username,
    full_name: user.full_name,
    role: user.role,
    permissions,
    language: user.language,
    token_version: user.token_version ?? 0,
  }
  // Include species_code when available (joined from farm_species + species)
  if (user.species_code) resp.species_code = user.species_code
  return resp
}

/** Enrich a user row with species_code from farm_species join. */
async function enrichWithSpecies(user) {
  if (!user?.farm_id) return user
  try {
    const fs = await db('farm_species')
      .join('species', 'species.id', 'farm_species.species_id')
      .where('farm_species.farm_id', user.farm_id)
      .select('species.code as species_code')
      .first()
    if (fs) user.species_code = fs.species_code
  } catch {
    // Non-critical — login proceeds without species enrichment
  }
  return user
}

function isLockedOut(user) {
  return user.locked_until && new Date(user.locked_until) > new Date()
}

async function checkAndApplyLockout(user, credentialValid) {
  if (!credentialValid) {
    const attempts = (user.failed_attempts || 0) + 1
    const update = { failed_attempts: attempts }
    if (attempts >= lockoutThreshold) {
      update.locked_until = new Date(Date.now() + lockoutDuration).toISOString()
    }
    await db('users').where({ id: user.id }).update(update)
    return true
  }
  await db('users').where({ id: user.id }).update({ failed_attempts: 0, locked_until: null })
  return false
}

async function resolveFarm(farmCode) {
  if (!farmCode) return null
  return db('farms').where('code', farmCode.toUpperCase()).where('is_active', true).first()
}

function issueTempToken(user) {
  return jwt.sign({ id: user.id, role: user.role, type: 'temp' }, jwtSecret, {
    expiresIn: TEMP_TOKEN_EXPIRY,
  })
}

function issueFullToken(userPayload, loginType, rememberMe = false) {
  // Super-admin sessions never get the extended lifetime (even if 2FA is skipped in dev)
  const remember = rememberMe && userPayload.role !== 'super_admin'
  const payload = { ...userPayload, login_type: loginType, remember_me: remember }
  const defaultExpiry = loginType === 'password' ? jwtExpiryPassword : jwtExpiryPin
  return jwt.sign(payload, jwtSecret, { expiresIn: remember ? REMEMBER_ME_EXPIRY : defaultExpiry })
}

function verifyTempToken(req, res) {
  const header = req.headers.authorization
  if (!header || !header.startsWith('Bearer ')) {
    res.status(401).json({ error: 'No token provided' })
    return null
  }
  try {
    const decoded = jwt.verify(header.slice(7), jwtSecret)
    if (decoded.type !== 'temp') {
      res.status(401).json({ error: 'Invalid token type' })
      return null
    }
    return decoded
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' })
    return null
  }
}

function generateRecoveryCodes() {
  const codes = []
  for (let i = 0; i < RECOVERY_CODE_COUNT; i++) {
    codes.push(
      crypto
        .randomBytes(RECOVERY_CODE_LENGTH / 2 + 1)
        .toString('hex')
        .slice(0, RECOVERY_CODE_LENGTH)
        .toUpperCase()
    )
  }
  return codes
}

function createTOTP(secret, username) {
  return new TOTP({
    issuer: 'MyHerder',
    label: username,
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret: Secret.fromBase32(secret),
  })
}

module.exports = {
  SKIP_SUPER_ADMIN_2FA,
  DUMMY_HASH,
  buildUserResponse,
  enrichWithSpecies,
  isLockedOut,
  checkAndApplyLockout,
  resolveFarm,
  issueTempToken,
  issueFullToken,
  verifyTempToken,
  generateRecoveryCodes,
  createTOTP,
}
