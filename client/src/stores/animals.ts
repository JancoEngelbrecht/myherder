import { defineStore } from 'pinia'
import { ref } from 'vue'
import { v4 as uuidv4 } from 'uuid'
import api from '../services/api'
import db from '../db/indexedDB'
import { isOfflineError } from '../services/syncManager'
import { writeThrough } from '../services/offlineWrite'
import { extractApiError } from '../utils/apiError'

/**
 * Compute life phase from age + sex, with optional breed-specific thresholds.
 *
 * For cattle returns: 'calf' | 'heifer' | 'cow' | 'young_bull' | 'bull'
 * For sheep returns:  'lamb' | 'ewe' | 'ram'
 *
 * @param animal - animal record with sex, dob, life_phase_override
 * @param breedType - breed type with calf_max_months, heifer_min_months, young_bull_min_months
 * @param speciesLifePhases - species.config.life_phases { female: [...], male: [...] }
 */
export function computeLifePhase(
  animal: any,
  breedType: any = null,
  speciesLifePhases: any = null
): string {
  if (animal.life_phase_override) return animal.life_phase_override

  // Compute age once — used by both species-aware and legacy paths
  let ageMonths: number | null = null
  if (animal.dob) {
    const ageMs = Date.now() - new Date(animal.dob).getTime()
    ageMonths = ageMs / (1000 * 60 * 60 * 24 * 30.44)
  }

  // If species life phases provided, use species-aware logic
  if (speciesLifePhases) {
    const phases = animal.sex === 'male' ? speciesLifePhases.male : speciesLifePhases.female
    if (!phases?.length) return animal.sex === 'male' ? 'bull' : 'cow'
    if (ageMonths === null) return phases[phases.length - 1].code // no dob = adult

    // Override phase thresholds with breed-specific values when available
    const resolvedPhases = phases.map((phase: any) => {
      const resolved = { ...phase }
      if (breedType) {
        if (phase.code === 'calf' || phase.code === 'lamb') {
          resolved.maxMonths = breedType.calf_max_months ?? phase.maxMonths
        }
        if (phase.code === 'heifer' || phase.code === 'ewe') {
          resolved.minMonths = breedType.heifer_min_months ?? phase.minMonths
        }
        if (phase.code === 'young_bull' || phase.code === 'ram') {
          resolved.minMonths = breedType.young_bull_min_months ?? phase.minMonths
        }
      }
      return resolved
    })

    // Walk through phases — return the first one whose age criteria match
    for (let i = 0; i < resolvedPhases.length; i++) {
      const phase = resolvedPhases[i]
      if (phase.maxMonths != null && ageMonths < phase.maxMonths) return phase.code
      if (phase.minMonths != null && phase.maxMonths == null) {
        const next = resolvedPhases[i + 1]
        if (!next) return phase.code // last phase
        if (next.minMonths != null && ageMonths < next.minMonths) return phase.code
      }
    }
    return resolvedPhases[resolvedPhases.length - 1].code
  }

  // Legacy cattle-only fallback (no species config)
  if (ageMonths === null) return animal.sex === 'male' ? 'bull' : 'cow'

  const calfMax = breedType?.calf_max_months ?? 6
  const heiferMin = breedType?.heifer_min_months ?? 15
  const youngBullMin = breedType?.young_bull_min_months ?? 15

  if (animal.sex === 'male') {
    if (ageMonths < calfMax) return 'calf'
    if (ageMonths < youngBullMin) return 'young_bull'
    return 'bull'
  }
  // female
  if (ageMonths < calfMax) return 'calf'
  if (ageMonths < heiferMin) return 'heifer'
  return 'cow'
}

/**
 * Compute whether an animal is ready to breed.
 * Male → false. Pregnant → false. Based on age (heifer) or days since last calving (cow).
 */
export function computeIsReadyToBreed(
  animal: any,
  breedType: any = null,
  lastCalvingDate: string | null = null
): boolean {
  if (animal.sex === 'male') return false
  if (animal.status === 'pregnant') return false
  if (!animal.dob) return false

  const heiferMin = breedType?.heifer_min_months ?? 15
  const vwd = breedType?.voluntary_waiting_days ?? 45

  const ageMs = Date.now() - new Date(animal.dob).getTime()
  const ageMonths = ageMs / (1000 * 60 * 60 * 24 * 30.44)

  if (!lastCalvingDate) {
    // Heifer: ready if old enough
    return ageMonths >= heiferMin
  }
  // Animal with calving history: ready if past voluntary waiting period
  const daysSinceCalving =
    (Date.now() - new Date(lastCalvingDate).getTime()) / (1000 * 60 * 60 * 24)
  return daysSinceCalving >= vwd
}

export const useAnimalsStore = defineStore('animals', () => {
  const animals = ref<any[]>([])
  const total = ref(0)
  const loading = ref(false)
  const error = ref<string | null>(null)

  async function fetchAll(params: Record<string, any> = {}) {
    loading.value = true
    error.value = null
    try {
      if (Object.keys(params).length > 0) {
        // Filtered/paginated fetch — don't mirror to IndexedDB
        const response = await api.get('/animals', { params })
        animals.value = response.data
        total.value = parseInt(response.headers['x-total-count'], 10) || 0
      } else {
        // Full fetch — mirror to IndexedDB
        const { data } = await api.get('/animals')
        await db.animals.bulkPut(data)
        animals.value = data
      }
    } catch (err) {
      if (isOfflineError(err)) {
        const local = await db.animals.toArray()
        animals.value = local
      } else {
        error.value = extractApiError(err)
      }
    } finally {
      loading.value = false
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
      request: async () => (await api.post('/animals', payload)).data,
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
      request: async () => (await api.put(`/animals/${id}`, patch)).data,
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
        request: () => api.delete(`/animals/${id}`),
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
    loading,
    error,
    fetchAll,
    fetchOne,
    create,
    update,
    remove,
    batchCreate,
    batchDelete,
  }
})
