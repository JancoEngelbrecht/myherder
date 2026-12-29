import { ref, computed } from 'vue'
import { defineStore } from 'pinia'
import api from '../services/api'
import { PATTERN_KEYS, type NumberPatterns } from '../utils/animalNumbering'

// Farm settings for every user (not only admins): the animal numbering patterns
// are needed on a worker's device, offline too. Kept per farm in localStorage.

const keyFor = (farmId: string) => `farm_settings:${farmId}`

function readKept(farmId: string | null): Record<string, string> {
  if (!farmId) return {}
  try {
    const parsed = JSON.parse(localStorage.getItem(keyFor(farmId)) ?? '{}')
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export const useFarmSettingsStore = defineStore('farmSettings', () => {
  const settings = ref<Record<string, string>>({})
  const loadedFor = ref<string | null>(null)

  const patterns = computed<NumberPatterns>(() =>
    Object.fromEntries(PATTERN_KEYS.map((k) => [k, settings.value[k] ?? '']))
  )

  /** The kept copy at once, then the server's when it answers (quietly kept on failure). */
  async function load() {
    const farmId = localStorage.getItem('farm_id')
    settings.value = readKept(farmId)
    loadedFor.value = farmId
    try {
      const { data } = await api.get('/settings')
      // Farm switched while the request was out: drop the stale answer
      if (farmId !== localStorage.getItem('farm_id')) return
      settings.value = data && typeof data === 'object' ? data : {}
      if (farmId) localStorage.setItem(keyFor(farmId), JSON.stringify(settings.value))
    } catch {
      // Offline or weak signal: the kept copy stays
    }
  }

  /** The kept copy when this farm's settings were not read yet (no request). */
  function ensureKept() {
    const farmId = localStorage.getItem('farm_id')
    if (loadedFor.value === farmId) return
    settings.value = readKept(farmId)
    loadedFor.value = farmId
  }

  return { settings, patterns, load, ensureKept }
})
