import { ref } from 'vue'
import { defineStore } from 'pinia'
import { v4 as uuidv4 } from 'uuid'
import api from '../services/api'
import db from '../db/indexedDB'
import { writeThrough } from '../services/offlineWrite'
import { cacheServerRows, connection, isOfflineError, queuedChanges } from '../services/syncManager'
import { READ_TIMEOUT_MS, readLocalFirst, sameFarmDb, watchQueued } from '../services/offlineRead'
import { readAnimalRows, readOneRow } from '../services/phoneFirstRows'
import { extractApiError } from '../utils/apiError'
import { createChangeLog } from '../utils/changeLog'
import { mergeHerd } from '../utils/localFirstMerge'
import { NotOnPhoneError, mayRead, phoneFinishedPull } from '../utils/phoneRead'
import {
  filterHealthIssues,
  matchesIssueFilters,
  sortIssuesNewestFirst,
} from '../utils/healthIssueListFilter'
import { userNamesOf } from '../utils/treatmentDisplay'
import { useAuthStore } from './auth'
import { useTreatmentsStore } from './treatments'

/** The animals of these issues, by id (a pulled issue has no tag or name of its own). */
async function animalsOf(issues: any[]) {
  const ids = [...new Set(issues.map((i) => i.animal_id).filter(Boolean))] as string[]
  const rows = await db.animals.bulkGet(ids)
  return new Map(rows.filter(Boolean).map((a: any) => [a.id, a]))
}

/** Copies with the animal's tag and name and the reporter's name filled in, for display only. */
async function fillIssues(issues: any[]) {
  const animals = await animalsOf(issues)
  const names = userNamesOf(useAuthStore().user)
  return issues.map((i) => {
    const animal = animals.get(i.animal_id)
    return {
      ...i,
      // The synced animal first: a tag changed since the row was stored shows the new one
      tag_number: animal?.tag_number ?? i.tag_number,
      animal_name: animal ? animal.name : i.animal_name,
      reported_by_name: i.reported_by_name ?? names[i.reported_by],
    }
  })
}

export const useHealthIssuesStore = defineStore('healthIssues', () => {
  const issues = ref<any[]>([])
  const allIssues = ref<any[]>([])
  const allIssuesTotal = ref(0)
  const comments = ref<Record<string, any[]>>({}) // { [issueId]: Comment[] }
  // Comments are online only: ids whose comments could not be read for lack of signal
  const commentsOffline = ref<Record<string, boolean>>({})
  const loadingByCow = ref(false)
  const loadingOne = ref(false)
  const loadingAll = ref(false)
  const error = ref<string | null>(null)
  // A refusal (4xx) of the open-issues list read, which may come after the phone's rows showed
  const allIssuesError = ref<string | null>(null)
  // The phone never finished downloading and no server answer came: the list shown (maybe
  // empty) may be incomplete, which is not the same as "no issues"
  const allNotOnPhone = ref(false)
  const animalNotOnPhone = ref(false)

  // What this phone saved or removed while a read was out; the read's answer never undoes it
  const changes = createChangeLog()
  // Only the latest read of a list applies; a counter keeps the spinners honest when
  // several reads overlap (a flag per read would end with the first to finish)
  let allSeq = 0
  const byAnimalSeq = new Map<string, number>()
  const oneSeq = new Map<string, number>()
  const pending = { byCow: 0, one: 0 }

  /** Start a read of one kind: its spinner stays on until every read of that kind is on screen or over. */
  function startSpinner(kind: 'byCow' | 'one') {
    const flag = kind === 'byCow' ? loadingByCow : loadingOne
    pending[kind]++
    flag.value = true
    let released = false
    return () => {
      if (released) return
      released = true
      pending[kind]--
      flag.value = pending[kind] > 0
    }
  }

  /**
   * All issues of one animal: the phone's copy at once, the server's complete answer
   * after. Resolves as soon as something is on screen. Never throws; a refusal sets `error`.
   */
  function fetchByAnimal(animalId: string): Promise<any[]> {
    return new Promise((resolve) => {
      const seq = (byAnimalSeq.get(animalId) ?? 0) + 1
      byAnimalSeq.set(animalId, seq)
      const isLatest = () => byAnimalSeq.get(animalId) === seq
      const release = startSpinner('byCow')
      const done = () => {
        release()
        resolve(getAnimalIssues(animalId))
      }
      error.value = null
      loadByAnimal(animalId, isLatest, done)
        .catch((e) => console.warn('[healthIssues] load failed', e))
        .finally(done)
    })
  }

  async function loadByAnimal(animalId: string, isLatest: () => boolean, shown: () => void) {
    const { outcome, whole } = await readAnimalRows({
      table: 'healthIssues',
      animalId,
      allowed: mayRead('can_log_issues'),
      log: changes,
      isLatest,
      shown: () => issues.value.filter((i) => i.animal_id === animalId),
      show: (rows) => {
        issues.value = [...issues.value.filter((i) => i.animal_id !== animalId), ...rows]
      },
      onShown: shown,
      fill: fillIssues,
      remote: async (config) =>
        (await api.get('/health-issues', { params: { animal_id: animalId }, ...config })).data,
      sort: sortIssuesNewestFirst,
    })
    if (outcome.stale || !isLatest()) return
    animalNotOnPhone.value = outcome.source !== 'server' && !whole
    if (outcome.error && !outcome.noAnswer) error.value = extractApiError(outcome.error)
  }

  /** The row on screen replaced (or added): a detail's server copy follows the phone's. */
  function upsert(issue: any) {
    const idx = issues.value.findIndex((i) => i.id === issue.id)
    if (idx >= 0) issues.value[idx] = issue
    else issues.value.push(issue)
  }

  /** The server says the issue is gone: drop it from the screen and the phone, unless unsent changes hold it. */
  async function dropVanished(id: string) {
    issues.value = issues.value.filter((i) => i.id !== id)
    if (!(await queuedChanges('healthIssues')).ids.has(id)) await db.healthIssues.delete(id)
  }

  /**
   * One issue: the phone's copy at once (also after a reload without signal), the
   * server's after. Rejects with the server's refusal, or NotOnPhoneError when the phone
   * does not have it and nothing answered.
   */
  function fetchOne(id: string): Promise<any> {
    return new Promise((resolve, reject) => {
      const seq = (oneSeq.get(id) ?? 0) + 1
      oneSeq.set(id, seq)
      const isLatest = () => oneSeq.get(id) === seq
      const release = startSpinner('one')
      error.value = null
      let settled = false
      const settle = (fn: () => void) => {
        if (settled) return
        settled = true
        release()
        fn()
      }
      readOneRow({
        table: 'healthIssues',
        id,
        allowed: mayRead('can_log_issues'),
        log: changes,
        isLatest,
        fill: async (row) => (await fillIssues([row]))[0],
        remote: async (config) => (await api.get(`/health-issues/${id}`, config)).data,
        show: (row) => {
          upsert(row)
          settle(() => resolve(row))
        },
      })
        .then(async ({ outcome }) => {
          if (outcome.stale) return settle(() => resolve(getById(id)))
          const status = (outcome.error as any)?.response?.status
          if (settled) {
            // Shown from the phone, then the server says it is gone
            if (status === 404) await dropVanished(id)
            return
          }
          if (outcome.error && !outcome.noAnswer) {
            error.value = extractApiError(outcome.error)
            return settle(() => reject(outcome.error))
          }
          // The phone has no copy and nothing answered (or the answer was a protected delete)
          settle(() => reject(new NotOnPhoneError()))
        })
        .catch((e) => settle(() => reject(e)))
        .finally(release)
    })
  }

  async function create(data: any) {
    const now = new Date().toISOString()
    const payload = { ...JSON.parse(JSON.stringify(data)), id: uuidv4() }
    changes.touch(payload.id)
    const { result, queued } = await writeThrough({
      entityType: 'healthIssues',
      action: 'create',
      id: payload.id,
      data: payload,
      request: async (config) => (await api.post('/health-issues', payload, config)).data,
    })
    const issue = queued
      ? { ...payload, status: payload.status || 'open', created_at: now, updated_at: now }
      : result
    // Again after the save: a read that started while it was out may miss it too
    changes.touch(payload.id)
    await db.healthIssues.put(issue)
    issues.value.unshift(issue)
    return issue
  }

  async function updateStatus(id: string, status: string) {
    changes.touch(id)
    const existing = await db.healthIssues.get(id)
    const { result, queued } = await writeThrough({
      entityType: 'healthIssues',
      action: 'update',
      id,
      data: { status },
      baseUpdatedAt: existing?.updated_at ?? null,
      request: async (config) =>
        (await api.patch(`/health-issues/${id}/status`, { status }, config)).data,
    })
    // Again after the save: a read that started while it was out may miss it too
    changes.touch(id)
    // Offline with no cached copy: keep the change queued, but don't store a
    // half row ({ id, status }) that lists would render as an empty issue
    const inList = issues.value.find((i) => i.id === id)
    // Plain copy: a reactive list item can't be stored in IndexedDB
    const cached = existing ?? (inList ? JSON.parse(JSON.stringify(inList)) : null)
    const issue = queued ? { ...cached, id, status } : result
    if (!queued || cached) await db.healthIssues.put(issue)
    // The stored row of a pulled issue has no tag or name: the screen keeps what it shows
    const shown = queued ? { ...cached, ...inList, id, status } : result
    const idx = issues.value.findIndex((i) => i.id === id)
    if (idx >= 0) issues.value[idx] = shown
    return shown
  }

  /**
   * Edit an issue (Phase 28): only the changed fields are sent. Offline it is queued
   * and the phone's copy changes at once.
   */
  async function update(id: string, patch: Record<string, unknown>) {
    changes.touch(id)
    const existing = await db.healthIssues.get(id)
    const data = JSON.parse(JSON.stringify(patch))
    const { result, queued } = await writeThrough({
      entityType: 'healthIssues',
      action: 'update',
      id,
      data,
      baseUpdatedAt: existing?.updated_at ?? null,
      request: async (config) => (await api.patch(`/health-issues/${id}`, data, config)).data,
    })
    // Again after the save: a read that started while it was out may miss it too
    changes.touch(id)
    const inList = issues.value.find((i) => i.id === id)
    // Plain copies: a reactive list item can't be stored in IndexedDB
    const listed = inList ? JSON.parse(JSON.stringify(inList)) : null
    const cached = existing ?? listed
    const issue = queued ? { ...cached, ...data, id } : result
    if (!queued || cached) await db.healthIssues.put(issue)
    const shown = queued ? { ...cached, ...listed, ...data, id } : (await fillIssues([result]))[0]
    upsert(shown)
    return shown
  }

  async function remove(id: string) {
    changes.remove(id)
    const backup = issues.value.find((i) => i.id === id)
    const animalId = backup?.animal_id ?? (await db.healthIssues.get(id))?.animal_id
    issues.value = issues.value.filter((i) => i.id !== id)
    try {
      await writeThrough({
        entityType: 'healthIssues',
        action: 'delete',
        id,
        data: { id },
        request: (config) => api.delete(`/health-issues/${id}`, config),
      })
      changes.remove(id)
      await db.healthIssues.delete(id)
    } catch (err) {
      if (backup) issues.value.unshift(backup)
      throw err
    }
    // Its treatments went with it on the server (Phase 28)
    try {
      await useTreatmentsStore().dropForIssue(id, animalId)
    } catch (err) {
      console.warn('[healthIssues] linked treatments not dropped', err)
    }
  }

  function getAnimalIssues(animalId: string): any[] {
    return issues.value.filter((i) => i.animal_id === animalId)
  }

  /**
   * The open-issues list (status, search, page, limit as the server takes them). The phone's
   * issues, filtered the same way, show at once; the server's page replaces them quietly.
   * Resolves when something is on screen; rejects only when nothing could be shown.
   */
  function fetchAll(params: Record<string, any> = {}): Promise<any[]> {
    return new Promise((resolve, reject) => {
      const seq = ++allSeq
      const isLatest = () => seq === allSeq
      loadingAll.value = true
      allIssuesError.value = null
      error.value = null
      let shown = false
      const onShown = () => {
        shown = true
        loadingAll.value = false
        resolve(allIssues.value)
      }
      loadAll(params, isLatest, onShown)
        .then((failure) => {
          if (shown) return
          if (failure) reject(failure)
          else resolve(allIssues.value)
        })
        .catch((e) => (shown ? console.warn('[healthIssues] load failed', e) : reject(e)))
        .finally(() => {
          if (isLatest()) loadingAll.value = false
        })
    })
  }

  /** Returns the refusal (4xx) when there was one, else null. */
  async function loadAll(
    params: Record<string, any>,
    isLatest: () => boolean,
    onShown: () => void
  ) {
    const sameDb = sameFarmDb()
    if (!mayRead('can_log_issues')) {
      // Not this user's data: no request, none of the phone's rows (a shared phone may hold
      // another worker's), no message
      allIssues.value = []
      allIssuesTotal.value = 0
      allNotOnPhone.value = false
      onShown()
      return null
    }
    const mark = changes.mark()
    const whole = await phoneFinishedPull()
    const filters = { ...params }
    delete filters.page
    delete filters.limit
    let queuedNow: Awaited<ReturnType<typeof watchQueued>> | null = null
    const show = (rows: any[], total: number) => {
      allIssues.value = rows
      allIssuesTotal.value = total
    }

    async function applyServer(rows: any[], total: number) {
      const queued = await queuedNow!()
      const protectedIds = new Set([...queued.ids, ...mark.touched()])
      const removedIds = new Set([...queued.deleted, ...mark.removed()])
      const skip = new Set([...protectedIds, ...removedIds])
      await cacheServerRows(
        'healthIssues',
        rows.filter((r) => !skip.has(r.id)),
        { onlyNewer: true }
      ).catch((e) => console.warn('[healthIssues] offline cache failed', e))
      if (!isLatest() || !sameDb()) return

      // Issues this phone changed or made: its own version, read fresh (a status saved
      // here is in the database, not in this list). Unsent changes to issues that are not
      // on this page are left out: they belong to another page.
      const wanted = new Set(
        [...rows, ...allIssues.value].map((r) => r.id).filter((id) => protectedIds.has(id))
      )
      for (const id of mark.touched()) wanted.add(id)
      for (const id of removedIds) wanted.delete(id)
      const fresh = wanted.size
        ? await fillIssues((await db.healthIssues.bulkGet([...wanted])).filter(Boolean))
        : []
      if (!isLatest() || !sameDb()) return
      const freshIds = new Set(fresh.map((r) => r.id))
      const { rows: merged, phoneOnly } = mergeHerd({
        server: rows,
        current: [...allIssues.value.filter((i) => !freshIds.has(i.id)), ...fresh],
        protectedIds,
        removedIds,
      })
      // An issue changed here may no longer fit the filter (resolved while "open" is shown),
      // and one made here that fits is added where it belongs
      const fits = (i: any) => matchesIssueFilters(i, filters)
      const kept = merged.filter((i) => !protectedIds.has(i.id) || fits(i))
      const extra = phoneOnly.filter(fits)
      const count = total - (merged.length - kept.length) + extra.length
      show([...extra, ...kept].sort(sortIssuesNewestFirst), count)
      onShown()
    }

    const outcome = await readLocalFirst<{ rows: any[]; total: number }>({
      isLatest,
      allowed: true,
      tryServerWithoutLocal: true,
      local: async () => {
        const rows = await db.healthIssues.toArray()
        // A phone that never finished downloading can't say "none": wait for the server
        if (!whole && !rows.length) return null
        const names = userNamesOf(useAuthStore().user)
        return filterHealthIssues(rows, params, await animalsOf(rows), names)
      },
      remote: async (config) => {
        queuedNow = await watchQueued('healthIssues')
        const response = await api.get('/health-issues', { params, ...config })
        return {
          rows: response.data,
          total: parseInt(response.headers['x-total-count'], 10) || 0,
        }
      },
      apply: async (read, { fromCache }) => {
        if (!fromCache) return applyServer(read.rows, read.total)
        show(read.rows, read.total)
        onShown()
      },
    })
    if (outcome.stale || !isLatest()) return null
    allNotOnPhone.value = outcome.source !== 'server' && !whole
    if (outcome.error && !outcome.noAnswer) {
      allIssuesError.value = extractApiError(outcome.error)
      return outcome.error
    }
    if (outcome.source === 'none') show([], 0)
    return null
  }

  function getById(id: string): any {
    return issues.value.find((i) => i.id === id) ?? null
  }

  /** Comments need the server (they are never kept on the phone), so only online, with the short limit. */
  async function fetchComments(issueId: string) {
    if (connection.value !== 'online') {
      commentsOffline.value = { ...commentsOffline.value, [issueId]: true }
      return []
    }
    try {
      const { data } = await api.get(`/health-issues/${issueId}/comments`, {
        timeout: READ_TIMEOUT_MS,
      })
      comments.value = { ...comments.value, [issueId]: data }
      commentsOffline.value = { ...commentsOffline.value, [issueId]: false }
      return data
    } catch (err) {
      // No answer is not an error: the card says comments need signal
      if (isOfflineError(err)) {
        commentsOffline.value = { ...commentsOffline.value, [issueId]: true }
        return []
      }
      error.value = extractApiError(err)
      return []
    }
  }

  async function addComment(issueId: string, text: string) {
    try {
      const { data } = await api.post(`/health-issues/${issueId}/comments`, { comment: text })
      const list = comments.value[issueId] || []
      comments.value = { ...comments.value, [issueId]: [...list, data] }
      return data
    } catch (err) {
      error.value = extractApiError(err)
      throw err
    }
  }

  async function removeComment(issueId: string, commentId: string) {
    try {
      await api.delete(`/health-issues/${issueId}/comments/${commentId}`)
      comments.value = {
        ...comments.value,
        [issueId]: (comments.value[issueId] || []).filter((c) => c.id !== commentId),
      }
    } catch (err) {
      error.value = extractApiError(err)
      throw err
    }
  }

  function getComments(issueId: string): any[] {
    return comments.value[issueId] || []
  }

  return {
    issues,
    allIssues,
    allIssuesTotal,
    comments,
    commentsOffline,
    allIssuesError,
    allNotOnPhone,
    animalNotOnPhone,
    loadingByCow,
    loadingOne,
    loadingAll,
    error,
    fetchByAnimal,
    fetchOne,
    fetchAll,
    create,
    update,
    updateStatus,
    remove,
    getAnimalIssues,
    getById,
    fetchComments,
    addComment,
    removeComment,
    getComments,
  }
})
