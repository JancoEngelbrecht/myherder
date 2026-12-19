import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import api from '../services/api'
import db from '../db/indexedDB'
import { offlineCrud } from '../services/offlineCrud'
import { readReferenceList, whenShown } from '../services/referenceRead'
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

  // Only the latest read applies: a slow answer must not replace a newer one
  let loadSeq = 0

  /**
   * Phone first, server after; the promise resolves once a list is on screen. A paged
   * load (admin screen) is the server's page first: the phone holds the whole list, not a page.
   */
  function fetchAll(includeInactive = false, pagination: Record<string, any> = {}): Promise<void> {
    const seq = ++loadSeq
    const isLatest = () => seq === loadSeq
    const paged = Object.keys(pagination).length > 0
    const keep = (rows: any[]) => (includeInactive ? rows : rows.filter((t) => t.is_active))
    loading.value = true
    return whenShown((shown) =>
      readReferenceList({
        tableName: 'issueTypes',
        current: () => issueTypes.value,
        remote: async (config) => {
          const params = { ...(includeInactive ? { all: '1' } : {}), ...pagination }
          const res = await api.get('/issue-types', { params, ...config })
          if (isLatest()) total.value = parseInt(res.headers['x-total-count'], 10) || 0
          return res.data
        },
        fromPhone: keep,
        show: (rows) => {
          issueTypes.value = rows
        },
        isLatest,
        serverFirst: paged,
        onShown: () => {
          if (isLatest()) loading.value = false
          shown()
        },
      })
        .then(async (outcome) => {
          // A paged load the server did not answer: the phone's list
          if (isLatest() && outcome.source === 'none') {
            issueTypes.value = keep(await db.issueTypes.toArray())
          }
        })
        .finally(() => {
          if (isLatest()) loading.value = false
        })
    )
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
