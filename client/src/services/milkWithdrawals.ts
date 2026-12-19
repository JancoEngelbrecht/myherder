// ── Milk withdrawals: whose milk may not go into the tank, and until when ──
//
// The server's short list of { animal_id, withdrawal_end_milk }, for everyone who records
// milk (also without permission to see treatments). It comes with every sync pull and from
// its own request, and the last one is kept on the phone so the warning shows without signal.
import api from './api'
import db from '../db/indexedDB'

export interface MilkWithdrawal {
  animal_id: string
  withdrawal_end_milk: string
}

const KEY = 'milkWithdrawals'
const TIMEOUT_MS = 8000

/** The list this phone last got; empty when it never got one. */
export async function readMilkWithdrawals(): Promise<MilkWithdrawal[]> {
  const saved = (await db.syncMeta.get(KEY))?.value?.rows
  return Array.isArray(saved) ? saved : []
}

/**
 * Keep the server's list. `askedAt` is when its request went out: an answer that was asked
 * for before the kept one is older, and must not take a newer warning away.
 * Returns whether the list changed.
 */
export async function saveMilkWithdrawals(
  rows: MilkWithdrawal[],
  askedAt: number
): Promise<boolean> {
  const next = rows
    .map(({ animal_id, withdrawal_end_milk }) => ({ animal_id, withdrawal_end_milk }))
    .sort((a, b) => a.animal_id.localeCompare(b.animal_id))
  return db.transaction('rw', db.syncMeta, async () => {
    const saved = (await db.syncMeta.get(KEY))?.value
    // A kept time in the future is a phone clock that was set back: not trusted
    if (saved?.askedAt > askedAt && saved.askedAt <= Date.now()) return false
    await db.syncMeta.put({ key: KEY, value: { rows: next, askedAt } })
    return JSON.stringify(saved?.rows ?? []) !== JSON.stringify(next)
  })
}

/** Ask the server; rejects when it gives no good answer (then no warning may be lifted). */
export async function fetchMilkWithdrawals(): Promise<MilkWithdrawal[]> {
  const askedAt = Date.now()
  const farmDb = db.name
  const { data } = await api.get('/milk-records/withdrawals', { timeout: TIMEOUT_MS })
  if (!Array.isArray(data)) throw new Error('Unexpected answer for the milk withdrawals')
  // After a farm switch the answer belongs to another database
  if (db.name === farmDb) {
    try {
      await saveMilkWithdrawals(data, askedAt)
    } catch (e) {
      console.warn('[milk] could not keep the withdrawal list', e)
    }
  }
  return data
}
