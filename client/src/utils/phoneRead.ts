/**
 * Small checks every phone-first read needs (see services/offlineRead.ts).
 */
import db from '../db/indexedDB'
import { farmDbName } from '../db/dbName'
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
 * Whether this farm's first download is really on this device. The strict sibling of
 * phoneFinishedPull(), for promising that work without signal is possible: when it can't
 * tell, or another farm's database is still open, the answer is no.
 */
export async function farmIsOnDevice(farmId: string): Promise<boolean> {
  const name = farmDbName(farmId)
  try {
    if (db.name !== name) return false
    const last = (await db.syncMeta.get('lastPullTimestamp'))?.value
    return !!last && db.name === name
  } catch {
    return false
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
