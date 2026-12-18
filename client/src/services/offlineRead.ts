// ── Local-first reads ────────────────────────────────────────────
//
// A screen shows what the phone already has at once; the server's answer then
// replaces it quietly. Nothing on a farmer's screen waits on a bad connection.
//
//   1. local() → apply(…, { fromCache: true }) the moment the phone has something usable.
//   2. Online (or the farmer tapped Retry): remote({ timeout }) → apply(…, { fromCache: false }).
//      Not online: no request, unless the phone has nothing usable and the caller says to try.
//   3. A request with no answer keeps what is on screen; any other error goes to the caller.
//
// The caller's apply() decides how server data meets what the phone shows (a typed
// value must survive it): this module only orders the steps and drops stale answers.
import axios from 'axios'
import db from '../db/indexedDB'
import { connection, isOfflineError, noteUnreachable, queuedChanges } from './syncManager'

/** A read that has no answer by then gives up; the phone's data stays on screen. */
export const READ_TIMEOUT_MS = 8000

export interface LocalFirstOptions<T> {
  /** The phone's data, or null/undefined when it has nothing usable (then the server is waited for). */
  local: () => Promise<T | null | undefined>
  remote: (config: { timeout: number }) => Promise<T>
  /** The request's own limit when the answer is big (default READ_TIMEOUT_MS). */
  timeout?: number
  apply: (value: T, meta: { fromCache: boolean }) => void | Promise<void>
  /** False once a newer read took over the screen: an older answer is dropped. */
  isLatest?: () => boolean
  /** Ask the server even when not online (the farmer tapped Retry). */
  force?: boolean
  /** False when the server would refuse this user: never asked, the phone's data is the answer. */
  allowed?: boolean
  /** Not online and nothing usable on the phone: ask the server anyway (it may answer). */
  tryServerWithoutLocal?: boolean
}

export interface ReadOutcome {
  /** What the screen got: the server's answer, the phone's data, or nothing. */
  source: 'server' | 'cache' | 'none'
  /** The server was not asked (not online, or not allowed). */
  skipped: boolean
  /** The remote call's error (never set for a dropped, stale answer). */
  error: unknown
  /** The error was a missing answer (timeout, no signal), not a refusal. */
  noAnswer: boolean
  /** A newer read or another farm's session took over: nothing was applied. */
  stale: boolean
}

const STALE: ReadOutcome = {
  source: 'none',
  skipped: false,
  error: null,
  noAnswer: false,
  stale: true,
}

/**
 * A check that is true while the open database is still the one used now. An answer
 * that arrives after logout or a farm switch must not be written into another farm's
 * database or shown on its screens (the app does not reload on a switch).
 */
export function sameFarmDb(): () => boolean {
  const name = db.name
  return () => db.name === name && db.isOpen?.() !== false
}

export async function readLocalFirst<T>(options: LocalFirstOptions<T>): Promise<ReadOutcome> {
  const { local, remote, apply, force, tryServerWithoutLocal, allowed = true } = options
  const sameDb = sameFarmDb()
  const current = () => sameDb() && (options.isLatest?.() ?? true)

  let usedLocal = false
  try {
    const value = await local()
    if (!current()) return STALE
    if (value != null) {
      await apply(value, { fromCache: true })
      usedLocal = true
    }
  } catch (e) {
    // A phone that can't be read must not stop the server read
    console.warn('[offlineRead] local read failed', e)
  }
  if (!current()) return STALE

  const online = connection.value === 'online'
  if (!allowed || (!online && !force && (usedLocal || !tryServerWithoutLocal))) {
    return {
      source: usedLocal ? 'cache' : 'none',
      skipped: true,
      error: null,
      noAnswer: false,
      stale: false,
    }
  }

  let answer: T
  try {
    answer = await remote({ timeout: options.timeout ?? READ_TIMEOUT_MS })
  } catch (err) {
    if (!current()) return STALE
    const noAnswer = !axios.isCancel(err) && isOfflineError(err)
    // The response interceptor marks the connection weak; this covers a remote()
    // that did not go through it, without counting the same failure twice
    if (noAnswer && connection.value === 'online') noteUnreachable()
    return {
      source: usedLocal ? 'cache' : 'none',
      skipped: false,
      error: err,
      noAnswer,
      stale: false,
    }
  }
  if (!current()) return STALE
  await apply(answer, { fromCache: false })
  return { source: 'server', skipped: false, error: null, noAnswer: false, stale: false }
}

/**
 * Take this before a read; call the returned function when the answer arrives. It gives
 * the ids with unsent changes at either moment, so a change queued, or queued and
 * pushed, while the request was out marks a row the answer must not overwrite.
 */
export async function watchQueued(tableName: string) {
  const atStart = await queuedChanges(tableName)
  return async () => {
    const now = await queuedChanges(tableName)
    return {
      ids: new Set([...atStart.ids, ...now.ids]),
      deleted: new Set([...atStart.deleted, ...now.deleted]),
    }
  }
}
