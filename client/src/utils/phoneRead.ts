/**
 * Small checks every phone-first read needs (see services/offlineRead.ts).
 */
import db from '../db/indexedDB'
import { useAuthStore } from '../stores/auth'

/**
 * Whether this phone ever finished a sync pull (`lastPullTimestamp` is written only at
 * its end). Before that, an empty list may only mean "not downloaded yet", never
 * "nothing here". When it can't tell, it says yes: a list is never held back on a read error.
 */
export async function phoneFinishedPull(): Promise<boolean> {
  try {
    return !!(await db.syncMeta.get('lastPullTimestamp'))?.value
  } catch {
    return true
  }
}

/**
 * Whether the server would answer this user's read (read mirrors write). Without it a
 * screen asks nothing, shows none of the phone's rows (a shared phone may hold another
 * worker's) and says nothing. No user yet (tests, cold start) counts as allowed.
 */
export function mayRead(permission: string): boolean {
  const auth = useAuthStore()
  return !auth.user || auth.hasPermission(permission)
}

/** The phone does not have this record and the server did not answer. */
export class NotOnPhoneError extends Error {
  constructor() {
    super('This record is not on this phone yet')
    this.name = 'NotOnPhoneError'
  }
}
