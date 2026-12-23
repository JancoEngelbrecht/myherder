import jwt from 'jsonwebtoken'
const db = require('../config/database')
const { jwtSecret } = require('../config/env')
import type { Request, Response, NextFunction } from 'express'

/** Response header telling the app its login is out of date: renew it quietly. */
const SESSION_REFRESH_HEADER = 'X-Session-Refresh'

function parsePermissions(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String)
  if (typeof value !== 'string') return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.map(String) : []
  } catch {
    return []
  }
}

const sameSet = (a: string[], b: string[]) => {
  const left = new Set(a)
  const right = new Set(b)
  return left.size === right.size && [...left].every((p) => right.has(p))
}

/**
 * Phase 27: role and permissions come from the user row, not the token, so an
 * admin's change applies on the worker's next request. When they differ from the
 * token the app is told to renew its login. Super-admin tokens (also farm-entered
 * ones, which carry the super-admin's own id) are left as they are.
 */
function applyCurrentPermissions(
  req: Request,
  res: Response,
  decoded: any,
  user: { role: string; permissions: unknown }
): void {
  if (decoded.role === 'super_admin' || user.role === 'super_admin') return
  const permissions = parsePermissions(user.permissions)
  const tokenPermissions = Array.isArray(decoded.permissions) ? decoded.permissions : []
  if (decoded.role !== user.role || !sameSet(tokenPermissions, permissions)) {
    res.set(SESSION_REFRESH_HEADER, '1')
  }
  req.user = { ...decoded, role: user.role, permissions }
}

module.exports = async function auth(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const header = req.headers.authorization
  if (!header || !header.startsWith('Bearer ')) {
    res.status(401).json({ error: 'No token provided' })
    return
  }

  const token = header.slice(7)
  let decoded: any
  try {
    decoded = jwt.verify(token, jwtSecret)
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' })
    return
  }

  // Temp tokens (2FA flow) cannot access regular endpoints
  if (decoded.type === 'temp') {
    res.status(401).json({ error: 'Temporary token not valid for this endpoint' })
    return
  }

  req.user = decoded

  // Verify token_version against DB (catches revoked sessions)
  try {
    const user = await db('users')
      .where('id', decoded.id)
      .select('token_version', 'is_active', 'role', 'permissions')
      .first()
    if (!user || !user.is_active) {
      res.status(401).json({ error: 'User not found or inactive' })
      return
    }
    if (typeof decoded.token_version !== 'number' || decoded.token_version !== user.token_version) {
      res.status(401).json({ error: 'Token revoked' })
      return
    }
    applyCurrentPermissions(req, res, decoded, user)
    next()
  } catch (err) {
    next(err)
  }
}
