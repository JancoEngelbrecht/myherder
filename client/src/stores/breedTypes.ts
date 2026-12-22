import { ref, computed } from 'vue'
import { defineStore } from 'pinia'
import api from '../services/api'
import { offlineCrud } from '../services/offlineCrud'
import { readReferenceList, whenShown } from '../services/referenceRead'
import { toCode } from '../utils/code'

// Last-resort fallback for offline first-load before any DB fetch succeeds.
const FALLBACK = [
  {
    id: '_fb_holstein',
    code: 'holstein',
    name: 'Holstein',
    heat_cycle_days: 21,
    gestation_days: 280,
    preg_check_days: 35,
    voluntary_waiting_days: 50,
    dry_off_days: 60,
    calf_max_months: 6,
    heifer_min_months: 15,
    young_bull_min_months: 15,
    is_active: true,
    sort_order: 0,
  },
  {
    id: '_fb_jersey',
    code: 'jersey',
    name: 'Jersey',
    heat_cycle_days: 21,
    gestation_days: 279,
    preg_check_days: 35,
    voluntary_waiting_days: 45,
    dry_off_days: 60,
    calf_max_months: 6,
    heifer_min_months: 14,
    young_bull_min_months: 15,
    is_active: true,
    sort_order: 1,
  },
  {
    id: '_fb_ayrshire',
    code: 'ayrshire',
    name: 'Ayrshire',
    heat_cycle_days: 21,
    gestation_days: 279,
    preg_check_days: 35,
    voluntary_waiting_days: 45,
    dry_off_days: 60,
    calf_max_months: 6,
    heifer_min_months: 15,
    young_bull_min_months: 15,
    is_active: true,
    sort_order: 2,
  },
  {
    id: '_fb_nguni',
    code: 'nguni',
    name: 'Nguni',
    heat_cycle_days: 21,
    gestation_days: 285,
    preg_check_days: 35,
    voluntary_waiting_days: 60,
    dry_off_days: 60,
    calf_max_months: 8,
    heifer_min_months: 18,
    young_bull_min_months: 15,
    is_active: true,
    sort_order: 3,
  },
  {
    id: '_fb_brahman',
    code: 'brahman',
    name: 'Brahman',
    heat_cycle_days: 21,
    gestation_days: 292,
    preg_check_days: 35,
    voluntary_waiting_days: 60,
    dry_off_days: 60,
    calf_max_months: 8,
    heifer_min_months: 24,
    young_bull_min_months: 15,
    is_active: true,
    sort_order: 4,
  },
]

export const useBreedTypesStore = defineStore('breedTypes', () => {
  const types = ref<any[]>([])
  const loading = ref(false)

  // Only the latest read applies: a slow answer must not replace a newer one
  let loadSeq = 0

  /** Phone first, server after; the promise resolves once a list is on screen. */
  function load(path: string, activeOnly: boolean): Promise<void> {
    const seq = ++loadSeq
    const isLatest = () => seq === loadSeq
    loading.value = true
    const keep = (rows: any[]) => (activeOnly ? rows.filter((t) => t.is_active) : rows)
    return whenShown((shown) =>
      readReferenceList({
        tableName: 'breedTypes',
        current: () => types.value,
        remote: async (config) => (await api.get(path, config)).data,
        fromPhone: keep,
        show: (rows) => {
          types.value = rows
        },
        isLatest,
        onShown: () => {
          if (isLatest()) loading.value = false
          shown()
        },
      })
        .then((outcome) => {
          // Nothing on the phone and no answer: the built-in breeds, so forms still work
          // (never the list of another farm that was open before)
          if (isLatest() && outcome.source === 'none') {
            types.value = [...FALLBACK]
          }
        })
        .finally(() => {
          if (isLatest()) loading.value = false
        })
    )
  }

  const fetchAll = () => load('/breed-types?all=1', false)
  const fetchActive = () => load('/breed-types', true)

  const { create, update, updateWithInfo, remove } = offlineCrud({
    entityType: 'breedTypes',
    endpoint: '/breed-types',
    list: types,
    // Phase 25: how many open-cycle events/cows a timing change moved
    responseExtras: ['recalculated_events', 'recalculated_animals'],
    localExtras: (payload) => ({
      code: toCode(payload.name),
      is_active: payload.is_active ?? true,
    }),
  })

  const activeTypes = computed(() =>
    (types.value.length ? types.value : FALLBACK)
      .filter((t) => t.is_active)
      .sort((a, b) => a.sort_order - b.sort_order)
  )

  function getById(id: string): any {
    const all = types.value.length ? types.value : FALLBACK
    return all.find((t) => t.id === id) ?? null
  }

  /** True when real data has been loaded (not just fallbacks) */
  const hasData = computed(() => types.value.length > 0)

  return {
    types,
    loading,
    fetchAll,
    fetchActive,
    create,
    update,
    updateWithInfo,
    remove,
    activeTypes,
    getById,
    hasData,
  }
})
