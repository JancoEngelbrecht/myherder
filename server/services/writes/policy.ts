// ── Single source of truth for role/permission checks ────────────
//
// Used by the authorize middleware (REST early-exit) and by every write
// service (authoritative for both REST and sync).
const { DomainError } = require('./context')
import type { WriteContext, WriteUser } from './context'

export function isAdmin(user: Partial<WriteUser> | undefined | null): boolean {
  return !!user && (user.role === 'admin' || user.role === 'super_admin')
}

export function hasPermission(
  user: Partial<WriteUser> | undefined | null,
  permission: string
): boolean {
  if (!user) return false
  if (isAdmin(user)) return true
  return Array.isArray(user.permissions) && user.permissions.includes(permission)
}

export interface Rule {
  /** Admin role required (admins and super-admins pass). */
  adminOnly?: boolean
  /** Permission required for workers (admins always pass). */
  permission?: string
}

export function assertAllowed(ctx: WriteContext, rule: Rule): void {
  if (rule.adminOnly && !isAdmin(ctx.user)) {
    throw new DomainError(403, 'Admin access required')
  }
  if (rule.permission && !hasPermission(ctx.user, rule.permission)) {
    throw new DomainError(403, 'Insufficient permissions')
  }
}

/** Non-admins may only touch records they own (recorded_by / reported_by / ...). */
export function assertOwnerOrAdmin(
  ctx: WriteContext,
  row: Record<string, unknown>,
  ownerField: string,
  message = 'Not authorised to modify this record'
): void {
  if (isAdmin(ctx.user)) return
  if (row[ownerField] !== ctx.user.id) throw new DomainError(403, message)
}

module.exports = { isAdmin, hasPermission, assertAllowed, assertOwnerOrAdmin }
