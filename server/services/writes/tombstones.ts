// ── Hard-delete tombstones for sync pull ─────────────────────────
import { randomUUID } from 'crypto'
import type { WriteContext } from './context'

/** Record that `entityType`/`entityId` was hard-deleted, inside the caller's transaction. */
export async function recordTombstone(
  ctx: WriteContext,
  entityType: string,
  entityId: string
): Promise<void> {
  await ctx.trx('sync_tombstones').insert({
    id: randomUUID(),
    farm_id: ctx.farmId,
    entity_type: entityType,
    entity_id: entityId,
    deleted_at: new Date().toISOString(),
  })
}

module.exports = { recordTombstone }
