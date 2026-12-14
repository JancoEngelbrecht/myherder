import { recordError } from '../helpers/requestStats'
import type { Request, Response, NextFunction } from 'express'

interface AppError extends Error {
  status?: number
  code?: string
  /** DomainError extras merged into the JSON body (e.g. 409 duplicate details). */
  body?: Record<string, unknown>
}

module.exports = function errorHandler(
  err: AppError,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  const reqId = (req as any).reqId || '?'
  console.error(`[${reqId}]`, err.stack || err.message || err)

  // Database unique constraint violations (SQLite + MySQL)
  if (
    err.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    err.code === 'ER_DUP_ENTRY' ||
    (err.message && err.message.includes('UNIQUE'))
  ) {
    res.status(409).json({ error: 'A record with that value already exists' })
    return
  }

  // Joi / validation errors forwarded with status
  const status = err.status || 500
  const raw =
    status === 500
      ? process.env.NODE_ENV === 'production'
        ? 'Internal server error'
        : err.message || 'Internal server error'
      : err.message
  const message = typeof raw === 'string' ? raw.replace(/['"]/g, '') : raw

  // Record 5xx errors for the system health dashboard (use err.message
  // directly — this data is super-admin-only and in-memory only)
  if (status >= 500) {
    const errorMsg = err.message || 'Internal server error'
    recordError(req.method, req.originalUrl || req.url, status, errorMsg)

    // Persist last 5xx error to system_kv so it survives Passenger restarts.
    // system_kv is farm-agnostic — no farm_id FK required.
    // Fire-and-forget — telemetry must never affect the HTTP response.
    const payload = JSON.stringify({
      at: new Date().toISOString(),
      method: req.method,
      path: req.originalUrl || req.url,
      status,
      message: errorMsg.slice(0, 1000),
    })
    try {
      const dbConn = require('../config/database')
      dbConn('system_kv')
        .insert({ key: '__last_5xx_error', value: payload, updated_at: dbConn.fn.now() })
        .onConflict('key')
        .merge(['value', 'updated_at'])
        .catch(() => {}) // swallow telemetry errors — never break the response path
    } catch {
      // ignore — DB module unavailable
    }
  }

  const response: Record<string, unknown> = { error: message, ...(err.body || {}) }
  if (status === 500 && err.code && process.env.NODE_ENV !== 'production') {
    response.code = err.code
  }

  res.status(status).json(response)
}
