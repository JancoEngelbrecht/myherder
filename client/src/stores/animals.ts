import { defineStore } from 'pinia'
import { ref } from 'vue'
import { v4 as uuidv4 } from 'uuid'
import api from '../services/api'
import db from '../db/indexedDB'
import {
  cacheServerRows,
  connection,
  queuedChanges,
  replaceFromServer,
} from '../services/syncManager'
import { READ_TIMEOUT_MS, readLocalFirst, sameFarmDb, watchQueued } from '../services/offlineRead'
import { writeThrough } from '../services/offlineWrite'
import { extractApiError } from '../utils/apiError'
import { mayAskForAnimals } from '../utils/animalAccess'
import { filterAnimals } from '../utils/animalListFilter'
import { mergeHerd } from '../utils/localFirstMerge'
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
// The whole herd is a big answer: it keeps the 15 s limit it always had (a page or a
// single animal gets the shorter READ_TIMEOUT_MS)
const FULL_HERD_TIMEOUT_MS = 15_000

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

/** What a view-only animal screen shows: the animal, or why there is none. */
export interface AnimalView {
  animal: any | null
  state: 'found' | 'notFound' | 'notOnPhone' | 'error'
  /** A refusal from the server (shown beside the phone's copy when there is one). */
  error?: string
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

  // What this phone did to animals while a read was out (value of tick): a read's answer
  // is older than these, so it must not put them back
  let tick = 0
  const touchedAt = new Map<string, number>()
  const removedAt = new Map<string, number>()
  const touch = (id: string) => touchedAt.set(id, ++tick)
  const touchRemoved = (id: string) => removedAt.set(id, ++tick)
  const idsSince = (log: Map<string, number>, startTick: number) =>
    [...log].filter(([, at]) => at > startTick).map(([id]) => id)

  interface HerdRead {
    rows: any[]
    total: number
    skipped: string[]
  }

  /** The phone's herd for these params; `usable` when it may be shown before the server answers. */
  async function readPhoneHerd(params: Record<string, any>) {
    const all = await db.animals.toArray()
    const whole = await phoneHasWholeHerd()
    const read = localHerd(all, params)
    // A phone that is empty (first login) or never finished downloading the herd waits
    // for the server; so do filters only the server can apply (while it can be asked)
    const usable =
      all.length > 0 && whole && !(read.skipped.length && connection.value === 'online')
    return { read, whole, usable }
  }

  /**
   * Load the herd (no params) or a filtered/paged list. The phone's copy shows at once
   * and the server's answer replaces it quietly. The returned promise resolves as soon as
   * something is on screen (the phone's data, or the server's when the phone has none);
   * the server's answer may still be on its way, so wait for `loading` to see the end.
   * Animals created, edited or deleted on this phone meanwhile are never reverted.
   */
  function fetchAll(params: Record<string, any> = {}): Promise<void> {
    return new Promise((resolve) => {
      loadHerd(params, resolve)
        .catch((e) => console.warn('[animals] load failed', e))
        .finally(resolve)
    })
  }

  async function loadHerd(params: Record<string, any>, shown: () => void) {
    const seq = ++fetchSeq
    const isLatest = () => seq === fetchSeq
    const sameDb = sameFarmDb()
    const isFull = Object.keys(params).length === 0
    const allowed = mayAskForAnimals()
    const startTick = tick
    loading.value = true
    error.value = null

    const state: { phone: Awaited<ReturnType<typeof readPhoneHerd>> | null } = { phone: null }
    let queuedNow: Awaited<ReturnType<typeof watchQueued>> | null = null
    // The herd response carries no server time, so the phone clock marks when the load
    // started; the margin covers clock drift (see SNAPSHOT_MARGIN_MS)
    let snapshotAt = ''

    const show = (read: HerdRead, full: boolean, partial: boolean) => {
      animals.value = read.rows
      total.value = read.total
      fullHerd.value = full
      offlineSkippedFilters.value = read.skipped
      partialHerd.value = partial
    }

    /** The phone's own version of animals the answer lists, for those not on screen. */
    async function phoneVersions(rows: any[], protectedIds: Set<string>) {
      const onScreen = new Set(animals.value.map((a) => a.id))
      const wanted = rows
        .filter((r) => protectedIds.has(r.id) && !onScreen.has(r.id))
        .map((r) => r.id)
      if (!wanted.length) return []
      return (await db.animals.bulkGet(wanted)).filter((a) => a && !a.deleted_at)
    }

    async function applyServer({ rows, total: count }: HerdRead) {
      const queued = await queuedNow!()
      if (!isLatest() || !sameDb()) return
      const sinceStart = () => ({
        protectedIds: new Set([...queued.ids, ...idsSince(touchedAt, startTick)]),
        removedIds: new Set([...queued.deleted, ...idsSince(removedAt, startTick)]),
      })
      if (isFull) {
        // The whole herd replaces the phone's copy: animals deleted or merged elsewhere
        // must not stay in the offline list. Best-effort: a caching failure must not hide
        // the herd the server sent. Animals changed here since are listed but not written.
        const { protectedIds, removedIds } = sinceStart()
        const skip = new Set([...protectedIds, ...removedIds])
        await replaceFromServer('animals', rows, snapshotAt, { skip, onlyNewer: true })
          // The whole herd is on the phone now (offline it can be trusted as complete)
          .then(() => db.syncMeta.put({ key: HERD_SAVED_KEY, value: new Date().toISOString() }))
          .catch((e) => console.warn('[animals] offline cache failed', e))
        if (!isLatest() || !sameDb()) return
      }
      const { protectedIds, removedIds } = sinceStart()
      const known = await phoneVersions(rows, protectedIds)
      if (!isLatest() || !sameDb()) return
      const { rows: merged, phoneOnly } = mergeHerd({
        server: rows,
        current: [...animals.value, ...known],
        protectedIds,
        removedIds,
      })
      if (isFull) {
        show({ rows: [...phoneOnly, ...merged], total: count, skipped: [] }, true, false)
        return
      }
      // A page: animals made here and not on the server yet are added where they match
      const filters = { ...params }
      delete filters.page
      delete filters.limit
      const extra = phoneOnly.length ? localHerd(phoneOnly, filters).rows : []
      show({ rows: [...extra, ...merged], total: count + extra.length, skipped: [] }, false, false)
    }

    try {
      const outcome = await readLocalFirst<HerdRead>({
        isLatest,
        allowed,
        timeout: isFull ? FULL_HERD_TIMEOUT_MS : undefined,
        tryServerWithoutLocal: true,
        local: async () => {
          state.phone = await readPhoneHerd(params)
          return state.phone.usable ? state.phone.read : null
        },
        remote: async (config) => {
          queuedNow = await watchQueued('animals')
          snapshotAt = new Date(Date.now() - SNAPSHOT_MARGIN_MS).toISOString()
          const response = await api.get('/animals', isFull ? config : { params, ...config })
          return {
            rows: response.data,
            total: isFull
              ? response.data.length
              : parseInt(response.headers['x-total-count'], 10) || 0,
            skipped: [],
          }
        },
        apply: async (read, { fromCache }) => {
          if (!fromCache) {
            await applyServer(read)
            return
          }
          show(read, isFull, false)
          loading.value = false
          shown()
        },
      })
      if (outcome.stale || !isLatest()) return
      if (outcome.source === 'server') return
      if (outcome.error && !outcome.noAnswer) {
        error.value = extractApiError(outcome.error)
        return
      }
      // No answer (or not asked): the phone's data, with what it could not apply said
      if (outcome.source === 'none' && state.phone) {
        show(state.phone.read, isFull, !state.phone.whole)
      }
    } finally {
      if (isLatest()) loading.value = false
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

  /**
   * Every tag of this farm's animals on the device (both sexes, dead and sold too), for the
   * number suggestion: tags are unique across the farm, whatever the sex.
   */
  async function allTags(): Promise<string[]> {
    try {
      const rows = await db.animals.toArray()
      return rows.filter((a) => !a.deleted_at && a.tag_number).map((a) => String(a.tag_number))
    } catch (e) {
      console.warn('[animals] herd read for number suggestion unavailable', e)
      return []
    }
  }

  /**
   * One animal for a screen that is about to edit it: the server's copy when it answers
   * (the clash base of the edit), else the phone's. The phone's copy is never refreshed
   * behind an open form, and never replaced by an answer older than this phone's own
   * changes (unsent, or saved while the request was out).
   */
  async function fetchOne(id: string) {
    const sameDb = sameFarmDb()
    const startTick = tick
    const phoneRow = async () => {
      const local = await db.animals.get(id)
      return local && !local.deleted_at ? local : null
    }
    // Not online, or not allowed to ask: the phone's copy at once; the server only when
    // the phone doesn't have her
    if (connection.value !== 'online' || !mayAskForAnimals()) {
      const local = await phoneRow()
      if (local) return local
    }
    try {
      const queuedNow = await watchQueued('animals')
      const { data: animal } = await api.get(`/animals/${id}`, { timeout: READ_TIMEOUT_MS })
      if (!sameDb()) return animal
      const newerHere = (await queuedNow()).ids.has(id) || (touchedAt.get(id) ?? 0) > startTick
      if (newerHere) return (await phoneRow()) ?? animal
      await cacheServerRows('animals', [animal], { onlyNewer: true }).catch((e) =>
        console.warn('[animals] offline cache failed', e)
      )
      return animal
    } catch (err) {
      const local = await phoneRow()
      if (local) return local
      throw err
    }
  }

  /** The animal with the names the server's detail answer joins, from the phone (display only). */
  async function withJoinedNames(row: any) {
    const parentIds = [row.sire_id, row.dam_id].filter(Boolean)
    const parents = parentIds.length ? await db.animals.bulkGet(parentIds) : []
    const byId = new Map(parents.filter(Boolean).map((a: any) => [a.id, a]))
    const label = (id: string | null) => {
      const parent = id ? byId.get(id) : null
      return parent ? parent.name || parent.tag_number : null
    }
    const breed = row.breed_type_id ? useBreedTypesStore().getById(row.breed_type_id) : null
    const species = row.species_id
      ? useSpeciesStore().all.find((s: any) => s.id === row.species_id)
      : null
    return {
      ...row,
      sire_name: row.sire_name ?? label(row.sire_id),
      dam_name: row.dam_name ?? label(row.dam_id),
      breed_type_name: row.breed_type_name ?? breed?.name ?? null,
      breed_type_code: row.breed_type_code ?? breed?.code ?? null,
      species_code: row.species_code ?? species?.code ?? null,
    }
  }

  /**
   * One animal for a screen that only shows her (detail, history, repro): the phone's
   * copy at once, the server's after. The promise resolves with the first answer; later
   * ones (the server's copy, or "deleted elsewhere") come through `onLater`. A server 404
   * means she is gone, unless her creation is still unsent on this phone. `fetchOne`
   * stays server first: it is the base of an edit.
   */
  function fetchForView(id: string, onLater?: (view: AnimalView) => void): Promise<AnimalView> {
    return new Promise((resolve) => {
      let first = true
      const emit = (view: AnimalView) => {
        if (first) {
          first = false
          resolve(view)
        } else {
          onLater?.(view)
        }
      }
      loadForView(id, emit).catch((e) => {
        console.warn('[animals] view load failed', e)
        emit({ animal: null, state: 'error', error: extractApiError(e) })
      })
    })
  }

  async function loadForView(id: string, emit: (view: AnimalView) => void) {
    const startTick = tick
    const phoneRow = async () => {
      const local = await db.animals.get(id)
      return local && !local.deleted_at ? local : null
    }
    let queuedNow: Awaited<ReturnType<typeof watchQueued>> | null = null
    let shown = false
    const whole = await phoneHasWholeHerd()

    const outcome = await readLocalFirst<any>({
      allowed: mayAskForAnimals(),
      // A phone with the whole herd and no row for her has nothing to wait for without signal
      tryServerWithoutLocal: !whole,
      local: async () => {
        const local = await phoneRow()
        return local ? withJoinedNames(local) : null
      },
      remote: async (config) => {
        queuedNow = await watchQueued('animals')
        return (await api.get(`/animals/${id}`, config)).data
      },
      apply: async (animal, { fromCache }) => {
        if (fromCache) {
          shown = true
          emit({ animal, state: 'found' })
          return
        }
        const queued = await queuedNow!()
        if (queued.deleted.has(id) || (removedAt.get(id) ?? 0) > startTick) {
          emit({ animal: null, state: 'notFound' })
          return
        }
        // Changed on this phone while the request was out: the answer is older than that
        if (queued.ids.has(id) || (touchedAt.get(id) ?? 0) > startTick) {
          const mine = await phoneRow()
          if (mine) {
            shown = true
            emit({ animal: await withJoinedNames(mine), state: 'found' })
            return
          }
        }
        await cacheServerRows('animals', [animal], { onlyNewer: true }).catch((e) =>
          console.warn('[animals] offline cache failed', e)
        )
        shown = true
        emit({ animal, state: 'found' })
      },
    })
    if (outcome.stale || outcome.source === 'server') return

    const status = (outcome.error as any)?.response?.status
    if (status === 404) {
      // Deleted elsewhere, unless the phone still has to send her
      if (!(await queuedChanges('animals')).ids.has(id)) emit({ animal: null, state: 'notFound' })
      return
    }
    if (outcome.error && !outcome.noAnswer) {
      // A refusal still shows; the phone's copy stays beside it
      const mine = shown ? await phoneRow() : null
      emit({
        animal: mine ? await withJoinedNames(mine) : null,
        state: mine ? 'found' : 'error',
        error: extractApiError(outcome.error),
      })
      return
    }
    // No answer, nothing on the phone: she may have been added elsewhere since the last
    // sync, so only the server can say that she does not exist
    // (or the phone itself, when it keeps her as deleted)
    if (!shown) {
      const deleted = !!(await db.animals.get(id))?.deleted_at
      emit({ animal: null, state: deleted ? 'notFound' : 'notOnPhone' })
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
    touch(animal.id)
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
    touch(id)
    const idx = animals.value.findIndex((a) => a.id === String(id))
    if (idx !== -1) animals.value[idx] = animal
    return animal
  }

  async function remove(id: string) {
    const backup = animals.value.find((a) => a.id === id)
    animals.value = animals.value.filter((a) => a.id !== id)
    touchRemoved(id)
    try {
      await writeThrough({
        entityType: 'animals',
        action: 'delete',
        id,
        data: { id },
        request: (config) => api.delete(`/animals/${id}`, config),
      })
      await db.animals.delete(id)
      // Marked again now it is done: a herd read that started meanwhile has an older answer
      touchRemoved(id)
    } catch (err) {
      removedAt.delete(id)
      if (backup) animals.value.unshift(backup)
      throw err
    }
  }

  async function batchCreate(payload: { defaults: Record<string, any>; tags: string[] }) {
    const { data } = await api.post('/animals/batch', payload)
    const plainAnimals = data.animals.map((a: any) => ({ ...a }))
    await db.animals.bulkPut(plainAnimals)
    plainAnimals.forEach((a: any) => touch(a.id))
    animals.value.push(...plainAnimals)
    return data
  }

  async function batchDelete(ids: string[]) {
    await api.post('/animals/batch-delete', { ids })
    ids.forEach(touchRemoved)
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
    fetchForView,
    findTagOwner,
    allTags,
    create,
    update,
    remove,
    batchCreate,
    batchDelete,
  }
})
