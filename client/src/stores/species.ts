import { ref, computed } from 'vue'
import { defineStore } from 'pinia'
import api from '../services/api'
import { readReferenceList } from '../services/referenceRead'
import { useAuthStore } from './auth'

// Cattle fallback config — used when species data hasn't loaded yet
const CATTLE_FALLBACK = {
  id: '_fallback_cattle',
  code: 'cattle',
  name: 'Cattle',
  config: {
    terminology: {
      singular: 'Cow',
      plural: 'Cows',
      maleSingular: 'Bull',
      femaleSingular: 'Cow',
      youngSingular: 'Calf',
      youngPlural: 'Calves',
      collectiveNoun: 'Herd',
      birthEvent: 'Calving',
      birthEventPast: 'Calved',
      maleService: 'Bull Service',
    },
    emoji: { female: '🐄', male: '🐂', young: '🐮' },
    life_phases: {
      female: [
        { code: 'calf', maxMonths: 6 },
        { code: 'heifer', minMonths: 6 },
        { code: 'cow', minMonths: 15 },
      ],
      male: [
        { code: 'calf', maxMonths: 6 },
        { code: 'young_bull', minMonths: 6 },
        { code: 'bull', minMonths: 15 },
      ],
    },
    event_types: [
      'heat_observed',
      'ai_insemination',
      'bull_service',
      'preg_check_positive',
      'preg_check_negative',
      'calving',
      'abortion',
      'dry_off',
    ],
    typical_multiple_births: 1,
    max_offspring: 2,
  },
}

// Sheep life phases (migration 035), used when a sheep farm's species rows
// haven't loaded (offline first start), so ewes never fall back to cattle phases
const SHEEP_LIFE_PHASES = {
  female: [
    { code: 'lamb', maxMonths: 6 },
    { code: 'ewe', minMonths: 6 },
  ],
  male: [
    { code: 'lamb', maxMonths: 6 },
    { code: 'ram', minMonths: 6 },
  ],
}

export const useSpeciesStore = defineStore('species', () => {
  const all = ref<any[]>([])
  const loading = ref(false)

  // Only the latest read applies: a slow answer must not replace a newer one
  let loadSeq = 0

  /** A stored row as the store holds it: config decoded (an unreadable one becomes empty). */
  function decode(row: any) {
    let config = row.config ?? {}
    if (typeof config === 'string') {
      try {
        config = JSON.parse(config)
      } catch {
        config = {}
      }
    }
    return { ...row, config }
  }

  /**
   * Phone first, server after. The promise resolves once species are on screen; a
   * refusal (not a missing answer) rejects only when the phone had nothing to show.
   */
  function fetchAll(): Promise<void> {
    const seq = ++loadSeq
    const isLatest = () => seq === loadSeq
    loading.value = true
    return new Promise((resolve, reject) => {
      readReferenceList({
        tableName: 'species',
        current: () => all.value,
        remote: async (config) => (await api.get('/species', config)).data,
        fromPhone: (stored) => stored.map(decode),
        toStored: (sp) => ({
          ...sp,
          config: typeof sp.config === 'string' ? sp.config : JSON.stringify(sp.config),
        }),
        show: (rows) => {
          all.value = rows.map(decode)
        },
        isLatest,
        onShown: () => {
          if (isLatest()) loading.value = false
          resolve()
        },
      })
        .then((outcome) => {
          if (outcome.error && !outcome.noAnswer && outcome.source === 'none') {
            reject(outcome.error)
          } else {
            resolve()
          }
        })
        .catch(() => resolve())
        .finally(() => {
          if (isLatest()) loading.value = false
        })
    })
  }

  /** Get species by ID. Falls back to cattle config if not found. */
  function getById(id: string): any {
    return all.value.find((s) => s.id === id) ?? CATTLE_FALLBACK
  }

  /** Get species by code (e.g. 'cattle', 'sheep'). */
  function getByCode(code: string): any {
    return all.value.find((s) => s.code === code) ?? CATTLE_FALLBACK
  }

  /** The species for the current farm. Resolves from species_code in JWT. */
  const farmSpecies = computed(() => {
    const authStore = useAuthStore()
    if (authStore.user?.species_code) {
      return getByCode(authStore.user.species_code)
    }
    return CATTLE_FALLBACK
  })

  /** Terminology for the farm's species */
  function getTerminology(speciesId: string): any {
    return getById(speciesId)?.config?.terminology
  }

  /** Life phases for the farm's species */
  function getLifePhases(speciesId: string): any {
    return getById(speciesId)?.config?.life_phases
  }

  /**
   * Life-phase config for one animal: its own species when known, else the
   * farm's. Pass it to computeLifePhase() so sheep get ewe/lamb/ram phases.
   */
  function lifePhasesFor(animal: any): any {
    const own = animal?.species_id ? all.value.find((s) => s.id === animal.species_id) : null
    if (own?.config?.life_phases) return own.config.life_phases
    const code = speciesCodeFor(animal)
    const loaded = code ? all.value.find((s) => s.code === code) : null
    if (loaded?.config?.life_phases) return loaded.config.life_phases
    return code === 'sheep' ? SHEEP_LIFE_PHASES : CATTLE_FALLBACK.config.life_phases
  }

  /**
   * Species code of one animal: its own species row when loaded, else the farm's
   * species from the login (works offline before the species list loads).
   * Never guesses cattle for an unknown species. null = not known.
   */
  function speciesCodeFor(animal: any): string | null {
    const own = animal?.species_id ? all.value.find((s) => s.id === animal.species_id) : null
    return own?.code ?? useAuthStore().user?.species_code ?? null
  }

  /** Valid event types for the farm's species */
  function getEventTypes(speciesId: string): any {
    return getById(speciesId)?.config?.event_types
  }

  /** Emoji set for the farm's species */
  function getEmoji(speciesId: string): any {
    return getById(speciesId)?.config?.emoji
  }

  /** True when real data has been loaded (not just fallbacks) */
  const hasData = computed(() => all.value.length > 0)

  return {
    all,
    loading,
    hasData,
    fetchAll,
    getById,
    getByCode,
    farmSpecies,
    lifePhasesFor,
    speciesCodeFor,
    getTerminology,
    getLifePhases,
    getEventTypes,
    getEmoji,
  }
})
