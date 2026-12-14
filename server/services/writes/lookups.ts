// ── Shared lookups used by write services ────────────────────────
const { DomainError, STALE_CODE } = require('./context')
const { assertOwnerOrAdmin } = require('./policy')
import type { WriteContext } from './context'

interface FindAnimalOptions {
  /** Reject male animals with this message (milk, breeding). */
  femaleOnlyMessage?: string
  notFoundMessage?: string
}

/** Load a non-deleted animal in the caller's farm, or throw 404/400. */
export async function findAnimal(
  ctx: WriteContext,
  id: string | null | undefined,
  options: FindAnimalOptions = {}
): Promise<Record<string, any>> {
  const animal = id
    ? await ctx
        .trx('animals')
        .where({ id })
        .where('farm_id', ctx.farmId)
        .whereNull('deleted_at')
        .first()
    : null
  if (!animal) throw new DomainError(404, options.notFoundMessage || 'Animal not found')
  if (options.femaleOnlyMessage && animal.sex === 'male') {
    throw new DomainError(400, options.femaleOnlyMessage)
  }
  return animal
}

/** Load a row of `table` in the caller's farm, or throw 404. */
export async function findInFarm(
  ctx: WriteContext,
  table: string,
  id: string,
  notFoundMessage: string
): Promise<Record<string, any>> {
  const row = await ctx.trx(table).where({ id }).where('farm_id', ctx.farmId).first()
  if (!row) throw new DomainError(404, notFoundMessage)
  return row
}

/**
 * Idempotent create: if a row with this client-supplied id already exists in the
 * farm, return it (owner-checked) so REST retries and queued sync copies converge
 * on one record instead of inserting a duplicate.
 */
export async function findExistingForCreate(
  ctx: WriteContext,
  table: string,
  id: string | undefined,
  ownerField?: string
): Promise<Record<string, any> | undefined> {
  if (!id) return undefined
  const existing = await ctx.trx(table).where({ id }).first()
  if (!existing) return undefined
  if (existing.farm_id !== ctx.farmId) throw new DomainError(409, 'Id already in use')
  // A retried create for a record deleted meanwhile must not report success
  if (existing.deleted_at) {
    throw new DomainError(409, 'This record was deleted', { code: 'DELETED' })
  }
  if (ownerField) {
    assertOwnerOrAdmin(ctx, existing, ownerField, 'Cannot access records owned by another user')
  }
  return existing
}

function toSeconds(value: unknown): number {
  const ms = value instanceof Date ? value.getTime() : new Date(String(value)).getTime()
  return Math.floor(ms / 1000)
}

/**
 * Optimistic concurrency: refuse an update built on an outdated copy.
 * Compared at second precision — MySQL DATETIME drops milliseconds.
 * No base (REST edits, legacy queued items) means no check.
 */
export function assertNotStale(existing: Record<string, any>, baseUpdatedAt?: string | null): void {
  if (!baseUpdatedAt || !existing.updated_at) return
  const server = toSeconds(existing.updated_at)
  const base = toSeconds(baseUpdatedAt)
  if (Number.isNaN(server) || Number.isNaN(base)) return
  if (server > base) {
    throw new DomainError(409, 'Record was changed by someone else', {
      code: STALE_CODE,
      data: existing,
    })
  }
}

/** Only keep keys present in `patch` whose value differs from `existing`. */
export function changedFields(
  existing: Record<string, any>,
  patch: Record<string, any>
): Record<string, any> {
  const out: Record<string, any> = {}
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    if (!sameValue(existing[key], value)) out[key] = value
  }
  return out
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if ((a === null || a === undefined || a === '') && (b === null || b === undefined || b === ''))
    return true
  // SQLite booleans come back as 0/1
  if (typeof b === 'boolean' && (a === 0 || a === 1)) return Boolean(a) === b
  if (typeof b === 'number' && typeof a === 'string') return Number(a) === b
  if (typeof b === 'string' && typeof a === 'number') return a === Number(b)
  if (typeof b === 'object' && b !== null) {
    const left = typeof a === 'string' ? a : JSON.stringify(a)
    return left === JSON.stringify(b)
  }
  if (a instanceof Date && typeof b === 'string') return a.toISOString() === b
  return false
}

module.exports = { findAnimal, findInFarm, findExistingForCreate, assertNotStale, changedFields }
