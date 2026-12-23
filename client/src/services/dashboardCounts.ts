/**
 * The two dashboard numbers the list screens do not hold in their own store: the herd card and
 * the open-issue count. Each shows what the phone counts at once, then the server's number.
 * The herd card counts the animals on the farm (sold, dead and outside AI bulls left out), the
 * same number as the analytics pages; the issue count is the open list's total. Neither
 * touches a list another screen holds. The withdrawal count is `treatments.fetchWithdrawal`.
 */
import api from './api'
import db from '../db/indexedDB'
import { readLocalFirst, watchQueued } from './offlineRead'
import { filterHealthIssues } from '../utils/healthIssueListFilter'
import { mayRead, phoneFinishedPull } from '../utils/phoneRead'
import { userNamesOf } from '../utils/treatmentDisplay'
import { useAuthStore } from '../stores/auth'
import { liveHerdCount } from '../utils/herdCount'

interface HerdCard {
  total: number | null
  pregnant: number | null
}

interface CountRead<T> {
  isLatest: () => boolean
  /** Called with the phone's number, then the server's. */
  show: (value: T) => void
}

/** The number counts only if the phone could know it: an empty phone before its first download knows nothing. */
async function phoneKnowsHerd(): Promise<boolean> {
  if (await phoneFinishedPull()) return true
  return !!(await db.syncMeta.get('herdSavedAt'))?.value
}

async function herdFromPhone(): Promise<HerdCard> {
  const live = (await db.animals.toArray()).filter(
    (a: any) => !a.deleted_at && a.status !== 'dead' && a.status !== 'sold' && !a.is_external
  )
  return { total: live.length, pregnant: live.filter((a: any) => a.status === 'pregnant').length }
}

/** Herd card (can_view_analytics): animals on the farm, and how many are pregnant. */
export async function loadHerdCard({ isLatest, show }: CountRead<HerdCard>) {
  if (!mayRead('can_view_analytics')) return
  const whole = await phoneKnowsHerd()
  let queuedNow: Awaited<ReturnType<typeof watchQueued>> | null = null
  await readLocalFirst<HerdCard>({
    isLatest,
    tryServerWithoutLocal: true,
    // A phone that never downloaded the herd can't count it: wait for the server
    local: async () => (whole ? herdFromPhone() : null),
    remote: async (config) => {
      queuedNow = await watchQueued('animals')
      const { data } = await api.get('/analytics/herd-summary', config)
      // The server's statuses already leave outside bulls out; sold and dead are left out here
      const pregnant = (data.by_status || []).find((r: any) => r.status === 'pregnant')
      return {
        total: data.by_status ? liveHerdCount(data.by_status) : null,
        pregnant: pregnant ? pregnant.count : 0,
      }
    },
    apply: async (card, { fromCache }) => {
      if (fromCache) return show(card)
      // Animals changed here and not sent yet are not in the server's number: the phone's count stays
      const unsent = (await queuedNow!()).ids.size > 0
      if (!isLatest()) return
      show(unsent && whole ? await herdFromPhone() : card)
    },
  })
}

async function openIssuesFromPhone(): Promise<number> {
  const rows = (await db.healthIssues.toArray()).filter((i: any) => i.status === 'open')
  const ids = [...new Set(rows.map((i: any) => i.animal_id).filter(Boolean))] as string[]
  const animals = new Map(
    (await db.animals.bulkGet(ids)).filter(Boolean).map((a: any) => [a.id, a])
  )
  const names = userNamesOf(useAuthStore().user)
  // The open list's own filter and total
  return filterHealthIssues(rows, { status: 'open', page: 1, limit: 1 }, animals, names).total
}

/** Open issues (can_log_issues): the total of the open list. */
export async function loadOpenIssueCount({ isLatest, show }: CountRead<number>) {
  if (!mayRead('can_log_issues')) return
  const whole = await phoneFinishedPull()
  let queuedNow: Awaited<ReturnType<typeof watchQueued>> | null = null
  await readLocalFirst<number>({
    isLatest,
    tryServerWithoutLocal: true,
    local: async () => {
      const count = await openIssuesFromPhone()
      // 0 from a phone that never finished downloading is "not known", not "none"
      return !whole && count === 0 ? null : count
    },
    remote: async (config) => {
      queuedNow = await watchQueued('healthIssues')
      const params = { status: 'open', page: 1, limit: 1 }
      const response = await api.get('/health-issues', { params, ...config })
      return parseInt(response.headers['x-total-count'], 10) || 0
    },
    apply: async (count, { fromCache }) => {
      if (fromCache) return show(count)
      // Issues changed here and not sent yet are not in the server's number
      const unsent = (await queuedNow!()).ids.size > 0
      const mine = unsent ? await openIssuesFromPhone() : count
      if (isLatest()) show(mine)
    },
  })
}
