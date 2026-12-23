// @ts-nocheck
// ── Sync push/pull ──────────────────────────────────────────────
//
// Push applies each queued phone change through the same write service the
// REST routes use (services/writes/*), so offline captures get identical
// validation, side effects, permissions, audit and tombstones.
import db from '../config/database'
import { randomUUID as uuidv4 } from 'crypto'
const { SYNC_ENTITIES, PUSH_ENTITIES } = require('./writes')
const { DomainError, STALE_CODE } = require('./writes/context')
const { hasPermission } = require('./writes/policy')
const { decodeJson } = require('./writes/jsonColumns')
const { enrichWithMedications, activeMilkWithdrawals } = require('./treatmentReads')

/** Tombstones (and sync_log) older than this are trimmed; older `since` → full pull. */
const SYNC_RETENTION_MS = 90 * 86400 * 1000

/**
 * `syncedAt` (the phone's next `since`) is taken before the queries and moved
 * back by this much: a row stamped with updated_at just before the pull but
 * committed after its SELECT would otherwise never be pulled. Re-pulling a few
 * rows twice is harmless (upsert by id).
 */
const PULL_OVERLAP_MS = 60 * 1000

interface SyncUser {
  id: string
  role: 'admin' | 'worker' | 'super_admin'
  farm_id: string | null
  permissions?: string[]
}

interface PushChange {
  entityType: string
  action: 'create' | 'update' | 'delete'
  id: string
  data?: Record<string, unknown> | null
  baseUpdatedAt?: string | null
}

interface ChangeResult {
  id: string
  entityType: string
  status: 'applied' | 'conflict' | 'error'
  serverData?: Record<string, unknown>
  error?: string
  code?: string
  retryable?: boolean
}

// ── Push ────────────────────────────────────────────────────────

/**
 * Apply one change inside its own savepoint, so a failure (e.g. the second
 * medication link of a treatment) rolls back only that change.
 */
async function processChange(
  change: PushChange,
  user: SyncUser,
  farmId: string,
  trx: any
): Promise<ChangeResult> {
  const { entityType, action, id } = change
  const service = PUSH_ENTITIES[entityType]
  const base = { id, entityType }
  if (!service) {
    return {
      ...base,
      status: 'error',
      error: `Unknown entity type: ${entityType}`,
      retryable: false,
    }
  }

  const decode = (row) => (row ? decodeJson({ ...row }, service.jsonColumns) : row)
  const data = change.data || {}

  try {
    const serverData = await trx.transaction(async (savepoint) => {
      const ctx = { user, farmId, trx: savepoint, source: 'sync' }
      if (action === 'create') return (await service.create(ctx, { ...data, id })).row
      if (action === 'update') {
        return service.update(ctx, id, data, { baseUpdatedAt: change.baseUpdatedAt })
      }
      if (action === 'delete') {
        await service.remove(ctx, id)
        return undefined
      }
      throw new DomainError(400, `Unknown action: ${action}`)
    })
    return { ...base, status: 'applied', ...(serverData ? { serverData: decode(serverData) } : {}) }
  } catch (err) {
    return toResult(base, action, err, decode)
  }
}

function toResult(base, action, err, decode): ChangeResult {
  if (!(err instanceof DomainError)) {
    console.error(`[sync] ${base.entityType} ${action} ${base.id} failed:`, err.message)
    return { ...base, status: 'error', error: 'Failed to apply change', retryable: true }
  }
  // Someone else changed the record since this phone last saw it, or the same
  // business record (cow/session/day milk) already exists: keep the server copy.
  if (err.code === STALE_CODE || (err.status === 409 && err.data)) {
    return {
      ...base,
      status: 'conflict',
      serverData: decode(err.data),
      error: err.message,
      code: err.code,
    }
  }
  // Deleting something that is already gone is a success
  if (action === 'delete' && err.status === 404) return { ...base, status: 'applied' }
  return { ...base, status: 'error', error: err.message, code: err.code, retryable: err.retryable }
}

// ── Pull ────────────────────────────────────────────────────────

function canRead(user: SyncUser, permission: string | null): boolean {
  return !permission || hasPermission(user, permission)
}

async function pullData(
  since: string | null,
  full: boolean,
  farmId: string,
  user: SyncUser,
  options: { windowed?: boolean; fresh?: string[] } = {}
): Promise<Record<string, unknown>> {
  // A phone that has been away longer than tombstones are kept must start over
  const syncedAt = new Date(Date.now() - PULL_OVERLAP_MS).toISOString()
  const tooOld = since && Date.now() - new Date(since).getTime() > SYNC_RETENTION_MS
  const incremental = !full && !!since && !tooOld

  const entries = Object.entries(SYNC_ENTITIES).filter(([, svc]) =>
    canRead(user, svc.readPermission)
  )

  // Windowed entities (milk records) send only recent history, on every pull: the
  // phone prunes local rows older than `from`. Cutoff uses the UTC date, so near
  // midnight in SAST it can keep one extra day at the old edge: harmless.
  // Only for clients that ask (`windowed=1`): an older build would treat unsent old
  // rows as deleted on a full pull and has no offline guard for old sessions.
  const windows: Record<string, { column: string; from: string }> = {}
  for (const [entityType, svc] of entries) {
    if (!options.windowed || !svc.pullWindow) continue
    const from = new Date(Date.now() - svc.pullWindow.days * 86400 * 1000)
      .toISOString()
      .slice(0, 10)
    windows[entityType] = { column: svc.pullWindow.column, from }
  }

  // A table the phone only just got is sent whole (inside its window): the older app
  // dropped its rows and moved its pull time on. The rest stays incremental.
  const fresh = new Set(options.fresh ?? [])

  const results = await Promise.all(
    entries.map(async ([entityType, svc]) => {
      const sinceOnly = incremental && !fresh.has(entityType)
      let query = db(svc.table).where('farm_id', farmId)
      if (sinceOnly) query = query.where('updated_at', '>', since)
      else if (svc.softDelete) query = query.whereNull('deleted_at')
      const window = windows[entityType]
      if (window) query = query.where(window.column, '>=', window.from)
      const rows = (await query)
        .filter((r) => !r.deleted_at)
        .map((r) => decodeJson(r, svc.jsonColumns))

      let deleted = []
      if (sinceOnly && svc.softDelete) {
        const gone = await db(svc.table)
          .where('farm_id', farmId)
          .whereNotNull('deleted_at')
          .where('deleted_at', '>', since)
          .select('id')
        deleted = gone.map((r) => ({ entityType, id: r.id }))
      }
      return { entityType, rows, deleted }
    })
  )

  const result: Record<string, unknown> = {}
  const deleted = []
  for (const { entityType, rows, deleted: d } of results) {
    result[entityType] = rows
    deleted.push(...d)
  }

  // Every medicine of a treatment (the row itself names only the first), as GET /treatments does
  if (result.treatments) {
    result.treatments = await enrichWithMedications(result.treatments, farmId)
  }
  // Milk taken out lists who added each entry, as GET /milk-taken-out does
  if (Array.isArray(result.milkTakenOut) && result.milkTakenOut.length) {
    const rows = result.milkTakenOut as Array<Record<string, any>>
    const ids = [...new Set(rows.map((r) => r.recorded_by).filter(Boolean))]
    const names = new Map<string, string>()
    for (let i = 0; i < ids.length; i += 500) {
      const users = await db('users')
        .whereIn('id', ids.slice(i, i + 500))
        .select('id', 'full_name')
      for (const u of users) names.set(u.id, u.full_name)
    }
    result.milkTakenOut = rows.map((r) => ({
      ...r,
      recorded_by_name: names.get(r.recorded_by) ?? null,
    }))
  }
  // The milk screen's withdrawal warning without signal: the whole (short) list on every
  // pull, also for milkers who may not see treatments
  if (canRead(user, SYNC_ENTITIES.milkRecords.readPermission)) {
    result.milkWithdrawals = await activeMilkWithdrawals(farmId)
  }

  if (incremental) {
    const readable = new Set(entries.map(([entityType]) => entityType))
    const hardDeletes = await db('sync_tombstones')
      .where('farm_id', farmId)
      .where('deleted_at', '>', since)
      .select('entity_type', 'entity_id')
    for (const t of hardDeletes) {
      if (readable.has(t.entity_type)) deleted.push({ entityType: t.entity_type, id: t.entity_id })
    }
  }

  let species: unknown[] = []
  try {
    species = (await db('species').where('is_active', true).orderBy('sort_order')).map((row) =>
      decodeJson(row, ['config'], { config: {} })
    )
  } catch {
    /* species table may not exist yet */
  }

  let farmSpecies = null
  try {
    farmSpecies = await db('farm_species').where('farm_id', farmId).first()
  } catch {
    /* farm_species table may not exist yet */
  }

  return {
    ...result,
    species,
    farmSpecies,
    deleted,
    windows,
    fullPull: !incremental,
    syncedAt,
  }
}

// ── Sync Log ────────────────────────────────────────────────────

async function logSync(
  userId: string,
  deviceId: string,
  action: string,
  recordsCount: number,
  status: string,
  errorMessage: string | null,
  farmId: string | null
): Promise<void> {
  await db('sync_log').insert({
    id: uuidv4(),
    farm_id: farmId || null,
    user_id: userId,
    device_id: deviceId,
    action,
    records_count: recordsCount,
    status,
    error_message: errorMessage || null,
    synced_at: new Date().toISOString(),
  })
}

module.exports = { processChange, pullData, logSync, SYNC_RETENTION_MS }
