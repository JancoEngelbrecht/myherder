// ── Write-through for offline-capable stores ─────────────────────
//
// One place decides whether a write goes to the REST API now or into the sync
// queue. Stores only describe the change; they never touch the queue directly.
//
//   • Record has unsent local changes → queue (they must reach the server first,
//     in order — e.g. an edit of a record created offline).
//   • Otherwise call the API. A network failure/timeout queues the same change
//     with the same client id, so a request the server did receive converges on
//     one record instead of a duplicate (creates are idempotent by id).
//   • Any other API error (validation, permission, 409) is thrown to the caller.
import { enqueue, enqueueMany, hasPending, isOfflineError } from './syncManager'

type Action = 'create' | 'update' | 'delete'

interface WriteThroughOptions<T> {
  entityType: string
  action: Action
  id: string
  /** create: full payload incl. id · update: only the changed fields · delete: { id } */
  data: Record<string, unknown>
  /** update only: the server updated_at this edit is based on (clash detection) */
  baseUpdatedAt?: string | null
  request: () => Promise<T>
}

export async function writeThrough<T>(
  options: WriteThroughOptions<T>
): Promise<{ result: T | null; queued: boolean }> {
  const { entityType, action, id, data, baseUpdatedAt, request } = options
  if (!(await hasPending(entityType, id))) {
    try {
      return { result: await request(), queued: false }
    } catch (err) {
      if (!isOfflineError(err)) throw err
    }
  }
  await enqueue(entityType, action, id, data, { baseUpdatedAt })
  return { result: null, queued: true }
}

/**
 * Create twin of writeThroughBatch: one REST call that creates several records
 * (e.g. "treat a group"). Offline, or on any network failure, each record is
 * queued as its own create with its client id, so a request the server did
 * receive converges on the same records instead of duplicating them.
 *
 * `maybeOnServer`: the request was sent while the device was online and failed
 * without an answer (timeout, signal lost mid-request, dropped reply), so the server
 * may already hold the records. Whoever undoes them must also delete them on the
 * server. Judged by whether the device was online when the request STARTED: by the
 * time a lost-signal error arrives, navigator.onLine is already false.
 * All creates are queued in one transaction: all or none.
 */
export async function writeThroughCreateBatch<T>(options: {
  entityType: string
  creates: Array<{ id: string; data: Record<string, unknown> }>
  request: () => Promise<T>
}): Promise<{ result: T | null; queued: boolean; maybeOnServer: boolean }> {
  const { entityType, creates, request } = options
  let maybeOnServer = false
  // Fresh client ids never have queued changes, but stay consistent with writeThrough
  const pending = await Promise.all(creates.map((c) => hasPending(entityType, c.id)))
  if (!pending.some(Boolean)) {
    const onlineAtStart = navigator.onLine !== false
    try {
      return { result: await request(), queued: false, maybeOnServer: false }
    } catch (err) {
      if (!isOfflineError(err)) throw err
      maybeOnServer = onlineAtStart
    }
  }
  await enqueueMany(entityType, 'create', creates)
  return { result: null, queued: true, maybeOnServer }
}

/**
 * Queue deletes for many records in one transaction, without a request (the caller
 * already knows the server can't be reached, or the records were never sent: a
 * delete of a record with a queued create drops both).
 */
export async function queueDeletes(entityType: string, ids: string[]): Promise<void> {
  await enqueueMany(
    entityType,
    'delete',
    ids.map((id) => ({ id, data: { id } }))
  )
}

/**
 * Batch form for one REST call covering several records (e.g. dismiss-batch).
 * Offline — or when any record has unsent changes — each record is queued as
 * its own update so sync applies them individually.
 */
export async function writeThroughBatch<T>(options: {
  entityType: string
  changes: Array<{ id: string; data: Record<string, unknown>; baseUpdatedAt?: string | null }>
  request: () => Promise<T>
}): Promise<{ result: T | null; queued: boolean }> {
  const { entityType, changes, request } = options
  const pending = await Promise.all(changes.map((c) => hasPending(entityType, c.id)))
  if (!pending.some(Boolean)) {
    try {
      return { result: await request(), queued: false }
    } catch (err) {
      if (!isOfflineError(err)) throw err
    }
  }
  for (const change of changes) {
    await enqueue(entityType, 'update', change.id, change.data, {
      baseUpdatedAt: change.baseUpdatedAt,
    })
  }
  return { result: null, queued: true }
}
