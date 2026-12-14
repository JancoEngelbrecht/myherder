// ── Audit helper for write services (same transaction as the write) ──
const { logAudit } = require('../auditService')
import type { WriteContext } from './context'

export function audit(
  ctx: WriteContext,
  action: string,
  entityType: string,
  entityId: string,
  values: {
    oldValues?: Record<string, unknown> | null
    newValues?: Record<string, unknown> | null
  } = {}
): Promise<void> {
  return logAudit({
    farmId: ctx.farmId,
    userId: ctx.user.id,
    action,
    entityType,
    entityId,
    oldValues: values.oldValues ?? null,
    newValues: values.newValues ?? null,
    qb: ctx.trx,
  })
}

module.exports = { audit }
