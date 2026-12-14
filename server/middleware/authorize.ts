import type { Request, Response, NextFunction, RequestHandler } from 'express'
const { isAdmin, hasPermission } = require('../services/writes/policy')

function authorize(permission: string): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }

    if (hasPermission(req.user, permission)) {
      next()
      return
    }

    res.status(403).json({ error: 'Insufficient permissions' })
  }
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (isAdmin(req.user)) {
    next()
    return
  }
  res.status(403).json({ error: 'Admin access required' })
}

module.exports = authorize
module.exports.requireAdmin = requireAdmin
