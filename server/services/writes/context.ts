// ── Write context + domain errors ────────────────────────────────
//
// Every domain write (REST route or sync push) runs through a service in
// services/writes/ with a WriteContext. The caller owns the transaction.

export interface WriteUser {
  id: string
  role: 'admin' | 'worker' | 'super_admin'
  farm_id: string | null
  permissions?: string[]
  full_name?: string
}

export interface WriteContext {
  user: WriteUser
  farmId: string
  trx: any // Knex transaction
  source: 'rest' | 'sync'
}

interface DomainErrorOptions {
  code?: string
  /** Server copy of the record (sync returns it as serverData on conflicts). */
  data?: Record<string, unknown>
  /** Extra fields merged into the REST error body. */
  body?: Record<string, unknown>
  /** Whether a sync client should retry later. Validation/permission errors never are. */
  retryable?: boolean
}

export class DomainError extends Error {
  status: number
  code: string
  data?: Record<string, unknown>
  body?: Record<string, unknown>
  retryable: boolean

  constructor(status: number, message: string, options: DomainErrorOptions = {}) {
    super(message)
    this.name = 'DomainError'
    this.status = status
    this.code = options.code || defaultCode(status)
    this.data = options.data
    this.body = options.body
    this.retryable = options.retryable ?? false
  }
}

function defaultCode(status: number): string {
  if (status === 400) return 'VALIDATION'
  if (status === 403) return 'FORBIDDEN'
  if (status === 404) return 'NOT_FOUND'
  if (status === 409) return 'DUPLICATE'
  return 'ERROR'
}

/** Code used when an update is based on an outdated copy of the record. */
export const STALE_CODE = 'STALE'

/** Build a context from an authenticated, tenant-scoped Express request. */
export function contextFromRequest(req: any, trx: any): WriteContext {
  return { user: req.user, farmId: req.farmId, trx, source: 'rest' }
}

/** Run a REST write inside one transaction with a request-derived context. */
export function withWrite<T>(req: any, fn: (ctx: WriteContext) => Promise<T>): Promise<T> {
  const db = require('../../config/database')
  return db.transaction((trx: any) => fn(contextFromRequest(req, trx)))
}

/**
 * Joi validation → DomainError(400) with the project's standard message format.
 * `partial`: every key optional and no defaults applied — used for updates so a
 * patch never resets fields it didn't mention (e.g. sex → 'female').
 */
export function validate<T>(schema: any, input: unknown, options: { partial?: boolean } = {}): T {
  const target = options.partial ? toPartial(schema) : schema
  const { error, value } = target.validate(input, {
    abortEarly: false,
    stripUnknown: true,
    noDefaults: !!options.partial,
  })
  if (error) {
    throw new DomainError(400, error.details[0].message.replace(/['"]/g, ''))
  }
  return value as T
}

const partialCache = new WeakMap<object, any>()

function toPartial(schema: any): any {
  let partial = partialCache.get(schema)
  if (!partial) {
    const keys = Object.keys(schema.describe().keys || {})
    partial = schema.fork(keys, (s: any) => s.optional())
    partialCache.set(schema, partial)
  }
  return partial
}

module.exports = { DomainError, STALE_CODE, contextFromRequest, withWrite, validate }
