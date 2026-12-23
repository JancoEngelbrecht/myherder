import { ref } from 'vue'
import { defineStore } from 'pinia'
import { v4 as uuidv4 } from 'uuid'
import api from '../services/api'
import db from '../db/indexedDB'
import {
  queueDeletes,
  writeThrough,
  writeThroughBatch,
  writeThroughCreateBatch,
} from '../services/offlineWrite'
import {
  WRITE_TIMEOUT_MS,
  connection,
  isOfflineError,
  queuedChanges,
} from '../services/syncManager'
import { readLocalFirst, sameFarmDb, watchQueued } from '../services/offlineRead'
import { readAnimalRows, readOneRow } from '../services/phoneFirstRows'
import { phoneWithdrawals } from '../services/phoneWithdrawals'
import { splitCost } from '../utils/splitCost'
import { NON_MILKING_PHASES, maxWithdrawalDates } from '../utils/withdrawal'
import { extractApiError } from '../utils/apiError'
import { createChangeLog } from '../utils/changeLog'
import { NotOnPhoneError, mayRead, phoneFinishedPull } from '../utils/phoneRead'
import {
  fillTreatment,
  loadTreatmentLookups,
  sortTreatmentsNewestFirst,
  userNamesOf,
} from '../utils/treatmentDisplay'
import { mergeWithdrawals } from '../utils/withdrawalList'
import { computeLifePhase } from './animals'
import { useAuthStore } from './auth'
import { useSpeciesStore } from './species'

/** Copies of the treatments with tag, animal, medicines and giver filled in, for display only. */
async function fillTreatments(rows: any[]) {
  const lookups = await loadTreatmentLookups(rows, userNamesOf(useAuthStore().user))
  return rows.map((r) => fillTreatment(r, lookups))
}

export const useTreatmentsStore = defineStore('treatments', () => {
  const treatments = ref<any[]>([])
  const withdrawalCows = ref<any[]>([])
  // Separate loading flags so fetchByCow and fetchWithdrawal don't conflict
  const loadingByCow = ref(false)
  const loadingWithdrawal = ref(false)
  const loadingOne = ref(false)
  const error = ref<string | null>(null)
  // Where the withdrawal list on screen came from: the server (trusted), the phone's own
  // work, or nothing yet
  const withdrawalSource = ref<'server' | 'phone' | 'none'>('none')
  // The phone never finished downloading and the server did not answer: what is shown
  // (maybe nothing) may be incomplete, which is not the same as "all clear"
  const withdrawalNotOnPhone = ref(false)
  const cowNotOnPhone = ref(false)

  // What this phone saved or removed while a read was out; the read's answer never undoes it
  const changes = createChangeLog()
  // Only the latest read of a list applies; counters keep the spinners honest when reads overlap
  let withdrawalSeq = 0
  const byCowSeq = new Map<string, number>()
  const oneSeq = new Map<string, number>()
  const pending = { byCow: 0, one: 0 }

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
   * All treatments of one cow: the phone's copy at once, the server's complete answer
   * after. Resolves as soon as something is on screen. Never throws; a refusal sets `error`.
   */
  function fetchByCow(cowId: string): Promise<any[]> {
    return new Promise((resolve) => {
      const seq = (byCowSeq.get(cowId) ?? 0) + 1
      byCowSeq.set(cowId, seq)
      const isLatest = () => byCowSeq.get(cowId) === seq
      const release = startSpinner('byCow')
      const done = () => {
        release()
        resolve(getCowTreatments(cowId))
      }
      error.value = null
      loadByCow(cowId, isLatest, done)
        .catch((e) => console.warn('[treatments] load failed', e))
        .finally(done)
    })
  }

  async function loadByCow(cowId: string, isLatest: () => boolean, shown: () => void) {
    const { outcome, whole } = await readAnimalRows({
      table: 'treatments',
      animalId: cowId,
      allowed: mayRead('can_log_treatments'),
      log: changes,
      isLatest,
      shown: () => treatments.value.filter((t) => t.animal_id === cowId),
      show: (rows) => {
        treatments.value = [...treatments.value.filter((t) => t.animal_id !== cowId), ...rows]
      },
      onShown: shown,
      fill: fillTreatments,
      remote: async (config) =>
        (await api.get('/treatments', { params: { animal_id: cowId }, ...config })).data,
      sort: sortTreatmentsNewestFirst,
    })
    if (outcome.stale || !isLatest()) return
    cowNotOnPhone.value = outcome.source !== 'server' && !whole
    if (outcome.error && !outcome.noAnswer) error.value = extractApiError(outcome.error)
  }

  /**
   * Animals on withdrawal. The phone works the list out from its own treatments at once
   * (the server's rules, utils/withdrawalList.ts); the server's list follows, plus
   * treatments still unsent here. `withdrawalSource` says which one is on screen: only a
   * server list may be trusted to clear a warning. Never throws.
   */
  function fetchWithdrawal(): Promise<any[]> {
    return new Promise((resolve) => {
      const seq = ++withdrawalSeq
      const isLatest = () => seq === withdrawalSeq
      loadingWithdrawal.value = true
      error.value = null
      const onShown = () => {
        loadingWithdrawal.value = false
        resolve(withdrawalCows.value)
      }
      loadWithdrawal(isLatest, onShown)
        .catch((e) => console.warn('[treatments] withdrawal load failed', e))
        .finally(() => {
          if (isLatest()) loadingWithdrawal.value = false
          resolve(withdrawalCows.value)
        })
    })
  }

  async function loadWithdrawal(isLatest: () => boolean, onShown: () => void) {
    const sameDb = sameFarmDb()
    if (!mayRead('can_log_treatments')) {
      // Not this user's data: no request, none of the phone's rows, no message
      withdrawalCows.value = []
      withdrawalSource.value = 'none'
      withdrawalNotOnPhone.value = false
      onShown()
      return
    }
    const mark = changes.mark()
    const whole = await phoneFinishedPull()
    let queuedNow: Awaited<ReturnType<typeof watchQueued>> | null = null

    const outcome = await readLocalFirst<any[]>({
      isLatest,
      tryServerWithoutLocal: true,
      local: async () => {
        // A phone that never finished downloading can't say "none": wait for the server
        if (!whole && !(await db.treatments.count())) return null
        return phoneWithdrawals()
      },
      remote: async (config) => {
        queuedNow = await watchQueued('treatments')
        return (await api.get('/treatments/withdrawal', config)).data
      },
      apply: async (list, { fromCache }) => {
        if (fromCache) {
          withdrawalCows.value = list
          withdrawalSource.value = 'phone'
          onShown()
          return
        }
        const queued = await queuedNow!()
        const changedIds = [...new Set([...queued.ids, ...mark.touched()])]
        const removed = new Set([...queued.deleted, ...mark.removed()])
        const animalIds = new Set(
          (await db.treatments.bulkGet(changedIds)).filter(Boolean).map((t: any) => t.animal_id)
        )
        const phone = animalIds.size || removed.size ? await phoneWithdrawals() : []
        if (!isLatest() || !sameDb()) return
        withdrawalCows.value = mergeWithdrawals(list, phone, {
          animalIds,
          phoneOnly: removed.size > 0,
        })
        withdrawalSource.value = removed.size ? 'phone' : 'server'
        onShown()
      },
    })
    if (outcome.stale || !isLatest()) return
    withdrawalNotOnPhone.value = outcome.source !== 'server' && !whole
    if (outcome.error && !outcome.noAnswer) error.value = extractApiError(outcome.error)
    if (outcome.source === 'none') {
      withdrawalCows.value = []
      withdrawalSource.value = 'none'
    }
  }

  /**
   * Withdrawal ends worked out on the device, with the server's rules (treatmentEnds()
   * in server/services/writes/treatments.ts): no milk withdrawal for males or
   * non-milking phases, except that a treatment already given with one keeps one.
   */
  async function localWithdrawalEnds(
    animalId: string,
    treatmentDate: string,
    medIds: string[],
    oldMilk: string | null = null
  ) {
    const meds = (await db.medications.bulkGet(medIds)).filter(Boolean)
    const animal = await db.animals.get(animalId)
    const breedType = animal?.breed_type_id ? await db.breedTypes.get(animal.breed_type_id) : null
    const skipMilk =
      !oldMilk &&
      (!animal ||
        animal.sex === 'male' ||
        NON_MILKING_PHASES.has(
          computeLifePhase(animal, breedType, useSpeciesStore().lifePhasesFor(animal))
        ))
    const { milk, meat } = maxWithdrawalDates(treatmentDate, meds, { skipMilk })
    return {
      meds,
      animal,
      milk: milk?.toISOString() ?? null,
      meat: meat?.toISOString() ?? null,
    }
  }

  /** Medicine ids of a payload or row: medications[], else the single medication_id (older rows). */
  function medIdsOf(row: any): string[] {
    return row.medications?.length
      ? row.medications.map((m: any) => m.medication_id)
      : [row.medication_id].filter(Boolean)
  }

  /**
   * Local stand-in for a treatment saved offline: same withdrawal rules as the
   * server so offline screens (withdrawal list, milk discard) are right before sync.
   */
  async function buildLocalTreatment(payload: any) {
    const now = new Date().toISOString()
    const medIds = medIdsOf(payload)
    const { meds, animal, milk, meat } = await localWithdrawalEnds(
      payload.animal_id,
      payload.treatment_date,
      medIds
    )
    return {
      ...payload,
      medication_id: medIds[0],
      medication_name: meds.map((m: any) => m.name).join(', '),
      tag_number: animal?.tag_number,
      animal_name: animal?.name,
      withdrawal_end_milk: milk,
      withdrawal_end_meat: meat,
      created_at: now,
      updated_at: now,
    }
  }

  /** The device's copy after an edit saved without signal: new ends when medicines or date changed. */
  async function applyLocalEdit(existing: any, patch: any) {
    const merged = { ...existing, ...patch }
    if (!patch.medications && !patch.treatment_date) return merged
    const medIds = medIdsOf(merged)
    const { meds, milk, meat } = await localWithdrawalEnds(
      existing.animal_id,
      merged.treatment_date,
      medIds,
      existing.withdrawal_end_milk ?? null
    )
    if (patch.medications) {
      merged.medication_id = medIds[0]
      merged.dosage = patch.medications[0]?.dosage ?? null
      merged.medication_name = meds.map((m: any) => m.name).join(', ')
    }
    merged.withdrawal_end_milk = milk
    merged.withdrawal_end_meat = meat
    return merged
  }

  /** Store the edited rows and put them on screen with names filled in. */
  async function showEdited(rows: any[]) {
    if (!rows.length) return
    await db.treatments.bulkPut(rows)
    for (const row of await fillTreatments(rows)) upsert(row)
  }

  /**
   * Edit one treatment (Phase 28): only the changed fields are sent. Online the answer
   * says which milk the longer withdrawal marked discarded; offline the edit is queued
   * and the device's withdrawal ends follow at once (the server discards on sync).
   */
  async function update(id: string, patch: Record<string, unknown>) {
    changes.touch(id)
    const existing = await db.treatments.get(id)
    const data = JSON.parse(JSON.stringify(patch))
    const { result, queued } = await writeThrough({
      entityType: 'treatments',
      action: 'update',
      id,
      data,
      baseUpdatedAt: existing?.updated_at ?? null,
      request: async (config) => (await api.patch(`/treatments/${id}`, data, config)).data,
    })
    // Again after the save: a read that started while it was out may miss it too
    changes.touch(id)
    let row: any = null
    let discardedMilk: any[] = []
    if (!queued) {
      const { discarded_milk, ...rest } = result
      row = rest
      discardedMilk = discarded_milk ?? []
    } else {
      const base = existing ?? getById(id)
      if (base) row = await applyLocalEdit(JSON.parse(JSON.stringify(base)), data)
    }
    if (row) await showEdited([row])
    return { treatment: row, discardedMilk, queued }
  }

  /** The rows of a batch the device knows, in the server's order (created_at, id). */
  async function rowsOfBatch(batchId: string): Promise<any[]> {
    const stored: any[] = await db.treatments.where('batch_id').equals(batchId).toArray()
    const byId = new Map(stored.map((r) => [r.id, r]))
    for (const t of treatments.value) {
      if (t.batch_id === batchId && !byId.has(t.id)) byId.set(t.id, JSON.parse(JSON.stringify(t)))
    }
    return [...byId.values()].sort(
      (a, b) =>
        String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')) ||
        String(a.id).localeCompare(String(b.id))
    )
  }

  /**
   * Edit a whole group (Phase 28): one request online. Offline (or when a row has
   * unsent changes) every row is queued as its own update with its share of the cost;
   * rows are sorted like the server's (created_at, id) so the extra cent lands on the
   * same row.
   */
  async function updateBatch(batchId: string, patch: Record<string, any>) {
    const rows = await rowsOfBatch(batchId)
    // None of the group on this device: nothing to queue, nothing to split
    if (!rows.length) throw new Error('Treatment group not on this device')
    const { total_cost, ...shared } = JSON.parse(JSON.stringify(patch))
    const costs = 'total_cost' in patch ? splitCost(total_cost, rows.length) : null
    const perRow = rows.map((r, i) => ({
      id: r.id,
      data: costs ? { ...shared, cost: costs[i] } : shared,
      baseUpdatedAt: r.updated_at ?? null,
    }))
    for (const r of rows) changes.touch(r.id)
    const { result, queued } = await writeThroughBatch<any>({
      entityType: 'treatments',
      changes: perRow,
      request: async (config) =>
        (await api.patch(`/treatments/batch/${batchId}`, patch, config)).data,
    })
    for (const r of rows) changes.touch(r.id)
    if (!queued) {
      await showEdited(result.treatments ?? [])
      return { count: result.count, discardedMilk: result.discarded_milk ?? [], queued }
    }
    const edited = await Promise.all(perRow.map((c, i) => applyLocalEdit(rows[i], c.data)))
    await showEdited(edited)
    return { count: rows.length, discardedMilk: [], queued }
  }

  async function create(data: any) {
    const payload = { ...JSON.parse(JSON.stringify(data)), id: uuidv4() }
    changes.touch(payload.id)
    const { result, queued } = await writeThrough({
      entityType: 'treatments',
      action: 'create',
      id: payload.id,
      data: payload,
      request: async (config) => (await api.post('/treatments', payload, config)).data,
    })
    const treatment = queued ? await buildLocalTreatment(payload) : result
    // Again after the save: a read that started while it was out may miss it too
    changes.touch(payload.id)
    await db.treatments.put(treatment)
    treatments.value.unshift(treatment)
    return treatment
  }

  /**
   * "Treat a group": one treatment per animal, the total cost split in cents (remainder
   * on the first). Online = one request (POST /treatments/batch). Offline = every record
   * is queued as its own create carrying the same batch_id, with the same client ids.
   */
  async function createBatch(data: {
    animal_ids: string[]
    medications: any[]
    treatment_date: string
    total_cost: number | null
    is_vet_visit?: boolean
    vet_name?: string | null
    notes?: string | null
  }) {
    const batchId = uuidv4()
    const medications = JSON.parse(JSON.stringify(data.medications))
    const costs = splitCost(data.total_cost, data.animal_ids.length)
    const creates = data.animal_ids.map((animalId, i) => {
      const id = uuidv4()
      changes.touch(id)
      return {
        id,
        data: {
          id,
          animal_id: animalId,
          batch_id: batchId,
          medications,
          treatment_date: data.treatment_date,
          cost: costs[i],
          is_vet_visit: data.is_vet_visit ?? false,
          vet_name: data.vet_name || null,
          notes: data.notes || null,
        },
      }
    })
    const { result, queued, maybeOnServer } = await writeThroughCreateBatch({
      entityType: 'treatments',
      creates,
      request: async (config) =>
        (
          await api.post(
            '/treatments/batch',
            {
              batch_id: batchId,
              treatments: creates.map((c) => ({ id: c.id, animal_id: c.data.animal_id })),
              medications,
              total_cost: data.total_cost,
              treatment_date: data.treatment_date,
              is_vet_visit: data.is_vet_visit ?? false,
              vet_name: data.vet_name || null,
              notes: data.notes || null,
            },
            config
          )
        ).data,
    })
    // A save that timed out may still have reached the server: remembered on the
    // local rows so an undo also deletes the batch there (local-only flag; a pull
    // replaces the row with the server copy)
    const rows: any[] = queued
      ? await Promise.all(
          creates.map(async (c) => ({
            ...(await buildLocalTreatment(c.data)),
            ...(maybeOnServer ? { maybe_on_server: true } : {}),
          }))
        )
      : result.treatments
    for (const c of creates) changes.touch(c.id)
    await db.treatments.bulkPut(rows)
    treatments.value.unshift(...rows)
    return { batchId, count: rows.length, queued }
  }

  /**
   * Undo a batch (admin).
   *  1. Rows the server has (or may have, after a save that timed out) are deleted
   *     there first, in one DELETE. A real server error stops here with nothing
   *     changed on the phone.
   *  2. Rows still unsent in the queue are then dropped from it (the queue folds
   *     create + delete into nothing).
   *  3. Offline, step 1 becomes one queued delete naming the batch id (the server's
   *     treatments remove() treats it as "undo this batch").
   */
  async function removeBatch(batchId: string) {
    const rows: any[] = await db.treatments.where('batch_id').equals(batchId).toArray()
    const maybeOnServer = new Set(rows.filter((r) => r.maybe_on_server).map((r) => r.id))
    const known = new Set(rows.map((r) => r.id))
    for (const t of treatments.value) if (t.batch_id === batchId) known.add(t.id)
    const ids = [...known]
    for (const id of ids) changes.remove(id)
    const unsent = new Set<string>()
    for (const id of ids) {
      const entries = await db.syncQueue.where({ entityType: 'treatments', id }).toArray()
      if (!entries.length) continue
      unsent.add(id)
      // A push that got no answer (or was cut off) may have saved it on the server
      if (entries.some((e: any) => e.sent || e.pushingSince)) maybeOnServer.add(id)
    }
    const serverIds = ids.filter((id) => !unsent.has(id) || maybeOnServer.has(id))

    const backup = treatments.value.filter((t) => t.batch_id === batchId)
    treatments.value = treatments.value.filter((t) => t.batch_id !== batchId)
    try {
      let serverUnreachable = false
      // Not online (weak signal or offline): don't wait on the link, queue the delete
      if (serverIds.length && connection.value !== 'online') serverUnreachable = true
      else if (serverIds.length) {
        try {
          await api.delete(`/treatments/batch/${batchId}`, { timeout: WRITE_TIMEOUT_MS })
        } catch (err: any) {
          if (isOfflineError(err)) serverUnreachable = true
          // 404: none of it is on the server (it never arrived) — nothing to delete there
          else if (err?.response?.status !== 404) throw err
        }
      }

      // Unsent rows: a delete of a record with a queued create drops both from the queue.
      // Rows the server may have (a timed-out save) are covered by the batch delete.
      await queueDeletes('treatments', [...unsent], { serverHandled: true })
      // Offline: ONE queued delete naming the batch id. The server undoes the whole
      // batch (rows it has now, and a tombstone so rows still on their way are refused);
      // if none of it arrived, the delete is applied as a no-op.
      if (serverUnreachable) await queueDeletes('treatments', [batchId])
      for (const id of ids) changes.remove(id)
      await db.treatments.bulkDelete(ids)
    } catch (err) {
      treatments.value.unshift(...backup)
      throw err
    }
    return { count: ids.length }
  }

  /** The treatment on screen replaced (or added): a detail's server copy follows the phone's. */
  function upsert(treatment: any) {
    const idx = treatments.value.findIndex((t) => t.id === treatment.id)
    if (idx >= 0) treatments.value[idx] = treatment
    else treatments.value.push(treatment)
  }

  /** The detail's row with names filled in and the batch counted on the phone too (rows still unsent count). */
  async function fillDetail(row: any) {
    const lookups = await loadTreatmentLookups([row], userNamesOf(useAuthStore().user))
    // The server leaves out treatments of deleted animals; so does the phone
    if (lookups.animals.get(row.animal_id)?.deleted_at) return null
    const filled = fillTreatment(row, lookups)
    if (!row.batch_id) return filled
    const local = await db.treatments.where('batch_id').equals(row.batch_id).count()
    return { ...filled, batch_size: Math.max(row.batch_size ?? 0, local) }
  }

  async function dropVanished(id: string) {
    treatments.value = treatments.value.filter((t) => t.id !== id)
    if (!(await queuedChanges('treatments')).ids.has(id)) await db.treatments.delete(id)
  }

  /**
   * One treatment: the phone's copy at once (also after a reload without signal), the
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
        table: 'treatments',
        id,
        allowed: mayRead('can_log_treatments'),
        log: changes,
        isLatest,
        fill: fillDetail,
        remote: async (config) => (await api.get(`/treatments/${id}`, config)).data,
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
          settle(() => reject(new NotOnPhoneError()))
        })
        .catch((e) => settle(() => reject(e)))
        .finally(release)
    })
  }

  async function remove(id: string) {
    changes.remove(id)
    const backup = treatments.value.find((t) => t.id === id)
    treatments.value = treatments.value.filter((t) => t.id !== id)
    try {
      await writeThrough({
        entityType: 'treatments',
        action: 'delete',
        id,
        data: { id },
        request: (config) => api.delete(`/treatments/${id}`, config),
      })
      changes.remove(id)
      await db.treatments.delete(id)
    } catch (err) {
      if (backup) treatments.value.unshift(backup)
      throw err
    }
  }

  /**
   * The issue was deleted (Phase 28): the server deletes its treatments too, so the phone
   * drops them. Ones still in the queue are taken out of it (a queued create + delete
   * drops both), else their create would fail on the server: "Health issue not found".
   */
  async function dropForIssue(issueId: string, animalId?: string) {
    const stored: any[] = animalId
      ? await db.treatments.where('animal_id').equals(animalId).toArray()
      : await db.treatments.toArray()
    const ids = new Set(stored.filter((t) => t.health_issue_id === issueId).map((t) => t.id))
    for (const t of treatments.value) if (t.health_issue_id === issueId) ids.add(t.id)
    if (!ids.size) return
    for (const id of ids) changes.remove(id)
    treatments.value = treatments.value.filter((t) => !ids.has(t.id))
    const queued = (await queuedChanges('treatments')).ids
    await queueDeletes(
      'treatments',
      [...ids].filter((id) => queued.has(id)),
      { serverHandled: true }
    )
    await db.treatments.bulkDelete([...ids])
  }

  function getCowTreatments(cowId: string): any[] {
    return treatments.value.filter((t) => t.animal_id === cowId)
  }

  function getById(id: string): any {
    return treatments.value.find((t) => t.id === id) ?? null
  }

  return {
    treatments,
    withdrawalCows,
    withdrawalSource,
    withdrawalNotOnPhone,
    cowNotOnPhone,
    loadingByCow,
    loadingWithdrawal,
    loadingOne,
    error,
    fetchByCow,
    fetchWithdrawal,
    fetchOne,
    remove,
    dropForIssue,
    update,
    updateBatch,
    rowsOfBatch,
    create,
    createBatch,
    removeBatch,
    getCowTreatments,
    getById,
  }
})
