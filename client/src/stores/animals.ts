import { defineStore } from 'pinia'
import { ref } from 'vue'
import { v4 as uuidv4 } from 'uuid'
import api from '../services/api'
import db from '../db/indexedDB'
import { isOfflineError, replaceFromServer } from '../services/syncManager'
import { writeThrough } from '../services/offlineWrite'
import { extractApiError } from '../utils/apiError'
import { filterAnimals } from '../utils/animalListFilter'
import { computeLifePhase } from '../utils/lifePhase'
import { useBreedTypesStore } from './breedTypes'
import { useSpeciesStore } from './species'

// computeLifePhase lives in utils/lifePhase.ts (shared with the server parity test)
export { computeLifePhase } from '../utils/lifePhase'

// Phases set by hand (or by a breeding event) that mean "old enough to breed"
const BREEDING_AGE_PHASES = ['heifer', 'cow', 'ewe']

// The herd response carries no server time, so the phone clock marks when the load
// started. The margin covers clock drift: an animal saved on this phone in that
// window is kept, and anything kept or removed wrongly is put right by the next pull.
const SNAPSHOT_MARGIN_MS = 5 * 60_000
// syncMeta key: when a full herd load was last saved on this phone
const HERD_SAVED_KEY = 'herdSavedAt'

/**
 * Compute whether an animal is ready to breed.
 * Male, pregnant, sold or dead → false.
 * Calving logged → ready once past the voluntary waiting period (no dob needed).
 * No calving → ready if her phase is set to heifer/cow/ewe, else if old enough by dob.
 */
export function computeIsReadyToBreed(
  animal: any,
  breedType: any = null,
  lastCalvingDate: string | null = null
): boolean {
  if (animal.sex === 'male') return false
  if (['pregnant', 'sold', 'dead'].includes(animal.status)) return false

  if (lastCalvingDate) {
    const vwd = breedType?.voluntary_waiting_days ?? 45
    const daysSinceCalving =
      (Date.now() - new Date(lastCalvingDate).getTime()) / (1000 * 60 * 60 * 24)
    return daysSinceCalving >= vwd
  }

  if (BREEDING_AGE_PHASES.includes(animal.life_phase_override)) return true
  if (!animal.dob) return false

  const heiferMin = breedType?.heifer_min_months ?? 15
  const ageMonths = (Date.now() - new Date(animal.dob).getTime()) / (1000 * 60 * 60 * 24 * 30.44)
  return ageMonths >= heiferMin
}

export const useAnimalsStore = defineStore('animals', () => {
  const animals = ref<any[]>([])
  const total = ref(0)
  const loading = ref(false)
  const error = ref<string | null>(null)

  // True when `animals` holds the whole herd; false after a filtered/paged fetch
  // (the Animals list keeps only one page here). Views that need every animal
  // (offspring, herd counts) load the herd when this is false.
  const fullHerd = ref(false)
  // Only the latest fetchAll applies: a slow full-herd load must not overwrite a newer page
  let fetchSeq = 0
  // Filters the last offline load could not apply (they need the server), for the
  // herd list to mention; [] after any online load
  const offlineSkippedFilters = ref<string[]>([])
  // True when the herd shown came from this phone and the phone never finished
  // downloading the herd (first download cut off): animals may be missing
  const partialHerd = ref(false)

  /**
   * Whether this phone ever saved the whole herd: a sync pull that finished
   * (lastPullTimestamp is written only at its end) or a full herd load saved here.
   * When it can't tell, it says yes: the herd is never held back on a read error.
   */
  async function phoneHasWholeHerd(): Promise<boolean> {
    try {
      const [pull, saved] = await Promise.all([
        db.syncMeta.get('lastPullTimestamp'),
        db.syncMeta.get(HERD_SAVED_KEY),
      ])
      return !!(pull?.value || saved?.value)
    } catch {
      return true
    }
  }

  /** The herd kept on this phone, with the same filters, sort and paging as the server. */
  function localHerd(local: any[], params: Record<string, any>) {
    const breedTypes = useBreedTypesStore()
    const species = useSpeciesStore()
    return filterAnimals(local, params, {
      lifePhaseOf: (a) =>
        computeLifePhase(
          a,
          a.breed_type_id ? breedTypes.getById(a.breed_type_id) : null,
          species.lifePhasesFor(a)
        ),
      breedCodeOf: (id) => breedTypes.getById(id)?.code ?? null,
    })
  }

  /**
   * opts.cacheFirst (full loads only): show the herd kept on this phone at once, so a
   * screen that needs every animal never waits on a slow signal or shows a leftover
   * herd-list page; the server's herd replaces it when it arrives.
   */
  async function fetchAll(params: Record<string, any> = {}, opts: { cacheFirst?: boolean } = {}) {
    const seq = ++fetchSeq
    const isFull = Object.keys(params).length === 0
    loading.value = true
    error.value = null
    let answered = false
    if (isFull && opts.cacheFirst) {
      db.animals
        .toArray()
        .then(async (local) => {
          // An empty phone (first login), or one whose first download was cut off,
          // waits for the server rather than show part of the herd as all of it
          if (!local.length || !(await phoneHasWholeHerd())) return
          // Only while this is still the latest load and the server hasn't answered
          if (seq !== fetchSeq || answered) return
          const { rows, total: count } = localHerd(local, {})
          animals.value = rows
          total.value = count
          fullHerd.value = true
          offlineSkippedFilters.value = []
          partialHerd.value = false
        })
        .catch((e) => console.warn('[animals] cached herd unavailable', e))
    }
    try {
      if (!isFull) {
        // Filtered/paginated fetch — don't mirror to IndexedDB
        const response = await api.get('/animals', { params })
        if (seq !== fetchSeq) return
        animals.value = response.data
        total.value = parseInt(response.headers['x-total-count'], 10) || 0
        fullHerd.value = false
        offlineSkippedFilters.value = []
        partialHerd.value = false
      } else {
        // Full fetch — the whole herd, so the phone's copy is replaced by it: animals
        // deleted or merged elsewhere must not stay in the offline list
        const snapshotAt = new Date(Date.now() - SNAPSHOT_MARGIN_MS).toISOString()
        const { data } = await api.get('/animals')
        answered = true
        // Best-effort: a caching failure must not hide the herd the server sent
        await replaceFromServer('animals', data, snapshotAt)
          // The whole herd is on the phone now (offline it can be trusted as complete)
          .then(() => db.syncMeta.put({ key: HERD_SAVED_KEY, value: new Date().toISOString() }))
          .catch((e) => console.warn('[animals] offline cache failed', e))
        if (seq !== fetchSeq) return
        animals.value = data
        fullHerd.value = true
        offlineSkippedFilters.value = []
        partialHerd.value = false
      }
    } catch (err) {
      answered = true
      if (seq !== fetchSeq) return
      if (isOfflineError(err)) {
        const local = await db.animals.toArray()
        if (seq !== fetchSeq) return
        // The same filters, sort and paging as the server, so the herd list (search
        // included) works offline as it does online
        const { rows, total: count, skipped } = localHerd(local, params)
        animals.value = rows
        total.value = count
        fullHerd.value = isFull
        offlineSkippedFilters.value = skipped
        partialHerd.value = !(await phoneHasWholeHerd())
      } else {
        error.value = extractApiError(err)
      }
    } finally {
      if (seq === fetchSeq) loading.value = false
    }
  }

  /**
   * The animal on this phone that already holds the tag (letter case ignored, dead and
   * sold included), other than exceptId. Best-effort: the server still guards the tag.
   */
  async function findTagOwner(tag: string, exceptId?: string): Promise<any | null> {
    const want = String(tag ?? '')
      .trim()
      .toLowerCase()
    if (!want) return null
    try {
      const owner = await db.animals
        .filter(
          (a) =>
            !a.deleted_at &&
            a.id !== exceptId &&
            String(a.tag_number ?? '')
              .trim()
              .toLowerCase() === want
        )
        .first()
      return owner ?? null
    } catch (e) {
      console.warn('[animals] tag check unavailable', e)
      return null
    }
  }

  async function fetchOne(id: string) {
    try {
      const { data: animal } = await api.get(`/animals/${id}`)
      await db.animals.put(animal)
      return animal
    } catch (err) {
      const local = await db.animals.get(id)
      if (local) return local
      throw err
    }
  }

  async function create(data: any) {
    const now = new Date().toISOString()
    const payload = { ...JSON.parse(JSON.stringify(data)), id: uuidv4() }
    const { result, queued } = await writeThrough({
      entityType: 'animals',
      action: 'create',
      id: payload.id,
      data: payload,
      request: async (config) => (await api.post('/animals', payload, config)).data,
    })
    const animal = queued ? { ...payload, created_at: now, updated_at: now } : result
    await db.animals.put(animal)
    animals.value.unshift(animal)
    return animal
  }

  async function update(id: string, data: any) {
    const existing = await db.animals.get(id)
    const patch = JSON.parse(JSON.stringify(data))
    const { result, queued } = await writeThrough({
      entityType: 'animals',
      action: 'update',
      id,
      data: patch,
      // Cached server version — the server reports a clash if it changed since
      baseUpdatedAt: existing?.updated_at ?? null,
      request: async (config) => (await api.put(`/animals/${id}`, patch, config)).data,
    })
    // Offline: local copy keeps the server updated_at (still the clash base)
    const animal = queued ? { ...existing, ...patch, id } : result
    await db.animals.put(animal)
    const idx = animals.value.findIndex((a) => a.id === String(id))
    if (idx !== -1) animals.value[idx] = animal
    return animal
  }

  async function remove(id: string) {
    const backup = animals.value.find((a) => a.id === id)
    animals.value = animals.value.filter((a) => a.id !== id)
    try {
      await writeThrough({
        entityType: 'animals',
        action: 'delete',
        id,
        data: { id },
        request: (config) => api.delete(`/animals/${id}`, config),
      })
      await db.animals.delete(id)
    } catch (err) {
      if (backup) animals.value.unshift(backup)
      throw err
    }
  }

  async function batchCreate(payload: { defaults: Record<string, any>; tags: string[] }) {
    const { data } = await api.post('/animals/batch', payload)
    const plainAnimals = data.animals.map((a: any) => ({ ...a }))
    await db.animals.bulkPut(plainAnimals)
    animals.value.push(...plainAnimals)
    return data
  }

  async function batchDelete(ids: string[]) {
    await api.post('/animals/batch-delete', { ids })
    animals.value = animals.value.filter((a) => !ids.includes(a.id))
    await db.animals.bulkDelete(ids)
  }

  return {
    animals,
    total,
    fullHerd,
    loading,
    error,
    offlineSkippedFilters,
    partialHerd,
    fetchAll,
    fetchOne,
    findTagOwner,
    create,
    update,
    remove,
    batchCreate,
    batchDelete,
  }
})
