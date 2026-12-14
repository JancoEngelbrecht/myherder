import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import api from '../services/api'
import db from '../db/indexedDB'
import { offlineCrud } from '../services/offlineCrud'
import { toCode } from '../utils/code'

export const useIssueTypesStore = defineStore('issueTypes', () => {
  const issueTypes = ref<any[]>([])
  const total = ref(0)
  const loading = ref(false)

  const activeTypes = computed(() => issueTypes.value.filter((t) => t.is_active))
  const hasData = computed(() => issueTypes.value.length > 0)

  function getByCode(code: string): any {
    return issueTypes.value.find((t) => t.code === code) || null
  }

  async function fetchAll(includeInactive = false, pagination: Record<string, any> = {}) {
    loading.value = true
    try {
      const params = { ...(includeInactive ? { all: '1' } : {}), ...pagination }
      const res = await api.get('/issue-types', { params })
      issueTypes.value = res.data
      total.value = parseInt(res.headers['x-total-count'], 10) || 0
      await db.issueTypes.bulkPut(res.data)
    } catch {
      const local = await db.issueTypes.toArray()
      issueTypes.value = includeInactive ? local : local.filter((t) => t.is_active)
    } finally {
      loading.value = false
    }
  }

  const { create, update, remove } = offlineCrud({
    entityType: 'issueTypes',
    endpoint: '/issue-types',
    list: issueTypes,
    localExtras: (payload) => ({
      code: toCode(payload.name),
      is_active: payload.is_active ?? true,
    }),
  })

  return {
    issueTypes,
    total,
    loading,
    activeTypes,
    hasData,
    getByCode,
    fetchAll,
    create,
    update,
    remove,
  }
})
