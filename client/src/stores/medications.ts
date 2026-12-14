import { ref } from 'vue'
import { defineStore } from 'pinia'
import api from '../services/api'
import db from '../db/indexedDB'
import { offlineCrud } from '../services/offlineCrud'
import { extractApiError } from '../utils/apiError'

export const useMedicationsStore = defineStore('medications', () => {
  const medications = ref<any[]>([])
  const total = ref(0)
  const loading = ref(false)
  const error = ref<string | null>(null)

  async function fetchAll(includeInactive = false, pagination: Record<string, any> = {}) {
    loading.value = true
    error.value = null
    try {
      const params = { ...(includeInactive ? { all: 1 } : {}), ...pagination }
      const response = await api.get('/medications', { params })
      medications.value = response.data
      total.value = parseInt(response.headers['x-total-count'], 10) || 0
      await db.medications.bulkPut(response.data)
    } catch (err) {
      const local = await db.medications.toArray()
      medications.value = includeInactive ? local : local.filter((m) => m.is_active)
      error.value = extractApiError(err)
    } finally {
      loading.value = false
    }
  }

  const { create, update, remove } = offlineCrud({
    entityType: 'medications',
    endpoint: '/medications',
    list: medications,
    localExtras: (payload) => ({ is_active: payload.is_active ?? true }),
    deleteDeactivates: true,
  })

  /** Updates are patches — only the flag needs to travel. */
  function deactivate(id: string) {
    if (!medications.value.some((m) => m.id === id)) return
    return update(id, { is_active: false })
  }

  return { medications, total, loading, error, fetchAll, create, update, deactivate, remove }
})
