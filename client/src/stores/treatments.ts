import { ref } from 'vue'
import { defineStore } from 'pinia'
import { v4 as uuidv4 } from 'uuid'
import api from '../services/api'
import db from '../db/indexedDB'
import { queueDeletes, writeThrough, writeThroughCreateBatch } from '../services/offlineWrite'
import { WRITE_TIMEOUT_MS, connection, isOfflineError } from '../services/syncManager'
import { splitCost } from '../utils/splitCost'
import { NON_MILKING_PHASES, maxWithdrawalDates } from '../utils/withdrawal'
import { extractApiError } from '../utils/apiError'
import { computeLifePhase } from './animals'
import { useSpeciesStore } from './species'

export const useTreatmentsStore = defineStore('treatments', () => {
  const treatments = ref<any[]>([])
  const withdrawalCows = ref<any[]>([])
  // Separate loading flags so fetchByCow and fetchWithdrawal don't conflict
  const loadingByCow = ref(false)
  const loadingWithdrawal = ref(false)
  const loadingOne = ref(false)
  const error = ref<string | null>(null)

  async function fetchByCow(cowId: string) {
    loadingByCow.value = true
    error.value = null
    try {
      const { data } = await api.get('/treatments', { params: { animal_id: cowId } })
      treatments.value = [...treatments.value.filter((t) => t.animal_id !== cowId), ...data]
      await db.treatments.bulkPut(data)
      return data
    } catch (err) {
      const local = await db.treatments.where('animal_id').equals(cowId).toArray()
      treatments.value = [...treatments.value.filter((t) => t.animal_id !== cowId), ...local]
      error.value = extractApiError(err)
      return local
    } finally {
      loadingByCow.value = false
    }
  }

  async function fetchWithdrawal() {
    loadingWithdrawal.value = true
    error.value = null
    try {
      const { data } = await api.get('/treatments/withdrawal')
      withdrawalCows.value = data
      return data
    } catch (err) {
      // Offline fallback: replicate server grouping (one entry per cow, latest milk or meat withdrawal)
      const now = new Date().toISOString()
      const all = await db.treatments.toArray()
      const active = all.filter(
        (t: any) =>
          (t.withdrawal_end_milk && t.withdrawal_end_milk > now) ||
          (t.withdrawal_end_meat && t.withdrawal_end_meat > now)
      )

      const byCow: Record<string, any> = {}
      for (const t of active) {
        const existing = byCow[t.animal_id]
        if (!existing) {
          byCow[t.animal_id] = { ...t }
          continue
        }
        if (
          t.withdrawal_end_milk &&
          (!existing.withdrawal_end_milk || t.withdrawal_end_milk > existing.withdrawal_end_milk)
        ) {
          existing.withdrawal_end_milk = t.withdrawal_end_milk
          existing.medication_name = t.medication_name
          existing.treatment_date = t.treatment_date
        }
        if (
          t.withdrawal_end_meat &&
          (!existing.withdrawal_end_meat || t.withdrawal_end_meat > existing.withdrawal_end_meat)
        ) {
          existing.withdrawal_end_meat = t.withdrawal_end_meat
        }
      }
      // Resolve sex + life phase from cached animals so the frontend can split milk vs meat
      const animalIds = Object.keys(byCow)
      if (animalIds.length > 0) {
        const animalList = await db.animals.bulkGet(animalIds)
        // Try to fetch breed types for accurate life phase thresholds
        const breedTypeIds = [
          ...new Set(
            animalList.filter((a: any) => a?.breed_type_id).map((a: any) => a.breed_type_id)
          ),
        ]
        const breedTypeMap: Record<string, any> = {}
        try {
          if (breedTypeIds.length) {
            const bts = await db.breedTypes.bulkGet(breedTypeIds as string[])
            for (const bt of bts) {
              if (bt) breedTypeMap[bt.id] = bt
            }
          }
        } catch {
          // breed_types table may not exist offline — use defaults
        }
        for (const animal of animalList) {
          if (animal && byCow[animal.id]) {
            byCow[animal.id].sex = animal.sex
            byCow[animal.id].tag_number = byCow[animal.id].tag_number || animal.tag_number
            byCow[animal.id].animal_name = byCow[animal.id].animal_name || animal.name
            byCow[animal.id].life_phase = computeLifePhase(
              animal,
              breedTypeMap[animal.breed_type_id] ?? null,
              useSpeciesStore().lifePhasesFor(animal)
            )
          }
        }
      }
      // Mirror server logic: null out milk withdrawal for non-milking life phases
      const nowMs = Date.now()
      for (const id of Object.keys(byCow)) {
        const entry = byCow[id]
        if (entry.sex === 'male' || NON_MILKING_PHASES.has(entry.life_phase)) {
          entry.withdrawal_end_milk = null
        }
        // Drop entries with no remaining active withdrawal
        const hasMilk =
          entry.withdrawal_end_milk && new Date(entry.withdrawal_end_milk).getTime() > nowMs
        const hasMeat =
          entry.withdrawal_end_meat && new Date(entry.withdrawal_end_meat).getTime() > nowMs
        if (!hasMilk && !hasMeat) delete byCow[id]
      }
      withdrawalCows.value = Object.values(byCow)
      error.value = extractApiError(err)
      return withdrawalCows.value
    } finally {
      loadingWithdrawal.value = false
    }
  }

  /**
   * Local stand-in for a treatment saved offline: same withdrawal rules as the
   * server so offline screens (withdrawal list, milk discard) are right before sync.
   */
  async function buildLocalTreatment(payload: any) {
    const now = new Date().toISOString()
    // Multi-med payloads send medications[]; older single-med ones medication_id
    const medIds: string[] = payload.medications?.length
      ? payload.medications.map((m: any) => m.medication_id)
      : [payload.medication_id].filter(Boolean)
    const meds = (await db.medications.bulkGet(medIds)).filter(Boolean)
    const animal = await db.animals.get(payload.animal_id)
    const breedType = animal?.breed_type_id ? await db.breedTypes.get(animal.breed_type_id) : null
    const skipMilk =
      !animal ||
      animal.sex === 'male' ||
      NON_MILKING_PHASES.has(
        computeLifePhase(animal, breedType, useSpeciesStore().lifePhasesFor(animal))
      )
    const { milk, meat } = maxWithdrawalDates(payload.treatment_date, meds, { skipMilk })
    return {
      ...payload,
      medication_id: medIds[0],
      medication_name: meds.map((m: any) => m.name).join(', '),
      tag_number: animal?.tag_number,
      animal_name: animal?.name,
      withdrawal_end_milk: milk?.toISOString() ?? null,
      withdrawal_end_meat: meat?.toISOString() ?? null,
      created_at: now,
      updated_at: now,
    }
  }

  async function create(data: any) {
    const payload = { ...JSON.parse(JSON.stringify(data)), id: uuidv4() }
    const { result, queued } = await writeThrough({
      entityType: 'treatments',
      action: 'create',
      id: payload.id,
      data: payload,
      request: async (config) => (await api.post('/treatments', payload, config)).data,
    })
    const treatment = queued ? await buildLocalTreatment(payload) : result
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
      await db.treatments.bulkDelete(ids)
    } catch (err) {
      treatments.value.unshift(...backup)
      throw err
    }
    return { count: ids.length }
  }

  async function fetchOne(id: string) {
    loadingOne.value = true
    error.value = null
    try {
      const { data } = await api.get(`/treatments/${id}`)
      if (data.batch_id) {
        // Rows of the batch still waiting on this phone count too (Delete whole batch removes them)
        const local = await db.treatments.where('batch_id').equals(data.batch_id).count()
        data.batch_size = Math.max(data.batch_size ?? 0, local)
      }
      const idx = treatments.value.findIndex((t) => t.id === id)
      if (idx >= 0) treatments.value[idx] = data
      else treatments.value.push(data)
      return data
    } catch (err) {
      // Fall back to cached data if available
      const cached = treatments.value.find((t) => t.id === id)
      if (cached) {
        // Offline: count the batch from the phone's own copy
        if (cached.batch_id && cached.batch_size == null) {
          const size = await db.treatments.where('batch_id').equals(cached.batch_id).count()
          return { ...cached, batch_size: size }
        }
        return cached
      }
      error.value = extractApiError(err)
      throw err
    } finally {
      loadingOne.value = false
    }
  }

  async function remove(id: string) {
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
      await db.treatments.delete(id)
    } catch (err) {
      if (backup) treatments.value.unshift(backup)
      throw err
    }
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
    loadingByCow,
    loadingWithdrawal,
    loadingOne,
    error,
    fetchByCow,
    fetchWithdrawal,
    fetchOne,
    remove,
    create,
    createBatch,
    removeBatch,
    getCowTreatments,
    getById,
  }
})
