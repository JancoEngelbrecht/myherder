// ── Write-through for offline-capable stores ─────────────────────
//
// One place decides whether a write goes to the REST API now or into the sync
// queue. Stores only describe the change; they never touch the queue directly.
//
//   • Connection not online (offline, or a weak signal) → queue at once, no request:
//     the farmer never waits on a link that is known to be bad.
//   • Record has unsent local changes → queue (they must reach the server first,
//     in order — e.g. an edit of a record created offline).
//   • Otherwise call the API, with WRITE_TIMEOUT_MS to answer. A network failure or
//     timeout queues the same change with the same client id, so a request the
//     server did receive converges on one record instead of a duplicate (creates
//     are idempotent by id; a replayed update the server already holds is dropped
//     quietly by the sync).
//   • Any other API error (validation, permission, 409) is thrown to the caller.
import {
  WRITE_TIMEOUT_MS,
  connection,
  enqueue,
  enqueueMany,
  hasPending,
  isOfflineError,
  noteUnreachable,
} from './syncManager'

type Action = 'create' | 'update' | 'delete'

/** Passed to every request callback: hand it to axios so the request itself stops too. */
interface WriteRequestConfig {
  timeout: number
}
type WriteRequest<T> = (config: WriteRequestConfig) => Promise<T>

/**
 * Run the request, giving up after WRITE_TIMEOUT_MS even if the callback ignores
 * the config (the request may still land later: the queued copy then converges
 * on it, see above). The give-up looks like an axios timeout to isOfflineError.
 */
async function requestWithin<T>(request: WriteRequest<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          Object.assign(new Error(`timeout of ${WRITE_TIMEOUT_MS}ms exceeded`), {
            code: 'ECONNABORTED',
          })
        ),
      WRITE_TIMEOUT_MS
    )
  })
  try {
    return await Promise.race([request({ timeout: WRITE_TIMEOUT_MS }), deadline])
  } finally {
    clearTimeout(timer)
  }
}

/** A failed save: no answer marks the connection weak (or offline); anything else is the caller's. */
function queueOnNoAnswer(err: unknown) {
  if (!isOfflineError(err)) throw err
  noteUnreachable()
}

interface WriteThroughOptions<T> {
  entityType: string
  action: Action
  id: string
  /** create: full payload incl. id · update: only the changed fields · delete: { id } */
  data: Record<string, unknown>
  /** update only: the server updated_at this edit is based on (clash detection) */
  baseUpdatedAt?: string | null
  request: WriteRequest<T>
}

export async function writeThrough<T>(
  options: WriteThroughOptions<T>
): Promise<{ result: T | null; queued: boolean }> {
  const { entityType, action, id, data, baseUpdatedAt, request } = options
  if (connection.value === 'online' && !(await hasPending(entityType, id))) {
    try {
      return { result: await requestWithin(request), queued: false }
    } catch (err) {
      queueOnNoAnswer(err)
    }
  }
  await enqueue(entityType, action, id, data, { baseUpdatedAt })
  return { result: null, queued: true }
}

/**
 * Create twin of writeThroughBatch: one REST call that creates several records
 * (e.g. "treat a group"). Not online, or on any network failure, each record is
 * queued as its own create with its client id, so a request the server did
 * receive converges on the same records instead of duplicating them.
 *
 * `maybeOnServer`: the request was sent while the device was online and failed
 * without an answer (timeout, signal lost mid-request, dropped reply), so the server
 * may already hold the records. Whoever undoes them must also delete them on the
 * server. Judged by whether the device was online when the request STARTED: by the
 * time a lost-signal error arrives, navigator.onLine is already false. False when no
 * request was sent (not online: queued at once).
 * All creates are queued in one transaction: all or none.
 */
export async function writeThroughCreateBatch<T>(options: {
  entityType: string
  creates: Array<{ id: string; data: Record<string, unknown> }>
  request: WriteRequest<T>
}): Promise<{ result: T | null; queued: boolean; maybeOnServer: boolean }> {
  const { entityType, creates, request } = options
  let maybeOnServer = false
  // Fresh client ids never have queued changes, but stay consistent with writeThrough
  const pending =
    connection.value === 'online'
      ? await Promise.all(creates.map((c) => hasPending(entityType, c.id)))
      : null
  if (pending && !pending.some(Boolean)) {
    const onlineAtStart = navigator.onLine !== false
    try {
      return { result: await requestWithin(request), queued: false, maybeOnServer: false }
    } catch (err) {
      queueOnNoAnswer(err)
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
 * Not online — or when any record has unsent changes — each record is queued as
 * its own update so sync applies them individually.
 */
export async function writeThroughBatch<T>(options: {
  entityType: string
  changes: Array<{ id: string; data: Record<string, unknown>; baseUpdatedAt?: string | null }>
  request: WriteRequest<T>
}): Promise<{ result: T | null; queued: boolean }> {
  const { entityType, changes, request } = options
  const pending =
    connection.value === 'online'
      ? await Promise.all(changes.map((c) => hasPending(entityType, c.id)))
      : null
  if (pending && !pending.some(Boolean)) {
    try {
      return { result: await requestWithin(request), queued: false }
    } catch (err) {
      queueOnNoAnswer(err)
    }
  }
  for (const change of changes) {
    await enqueue(entityType, 'update', change.id, change.data, {
      baseUpdatedAt: change.baseUpdatedAt,
    })
  }
  return { result: null, queued: true }
}
