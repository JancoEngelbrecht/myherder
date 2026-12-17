import { ref } from 'vue'
import { defineStore } from 'pinia'
import { v4 as uuidv4 } from 'uuid'
import api from '../services/api'
import db from '../db/indexedDB'
import { writeThrough } from '../services/offlineWrite'
import { extractApiError } from '../utils/apiError'

export const useHealthIssuesStore = defineStore('healthIssues', () => {
  const issues = ref<any[]>([])
  const allIssues = ref<any[]>([])
  const allIssuesTotal = ref(0)
  const comments = ref<Record<string, any[]>>({}) // { [issueId]: Comment[] }
  const loadingByCow = ref(false)
  const loadingOne = ref(false)
  const loadingAll = ref(false)
  const error = ref<string | null>(null)

  async function fetchByAnimal(animalId: string) {
    loadingByCow.value = true
    error.value = null
    try {
      const { data } = await api.get('/health-issues', { params: { animal_id: animalId } })
      issues.value = [...issues.value.filter((i) => i.animal_id !== animalId), ...data]
      await db.healthIssues.bulkPut(data)
      return data
    } catch (err) {
      const local = await db.healthIssues.where('animal_id').equals(animalId).toArray()
      issues.value = [...issues.value.filter((i) => i.animal_id !== animalId), ...local]
      error.value = extractApiError(err)
      return local
    } finally {
      loadingByCow.value = false
    }
  }

  async function fetchOne(id: string) {
    loadingOne.value = true
    error.value = null
    try {
      const { data } = await api.get(`/health-issues/${id}`)
      const idx = issues.value.findIndex((i) => i.id === id)
      if (idx >= 0) issues.value[idx] = data
      else issues.value.push(data)
      return data
    } catch (err) {
      const cached = issues.value.find((i) => i.id === id)
      if (cached) return cached
      error.value = extractApiError(err)
      throw err
    } finally {
      loadingOne.value = false
    }
  }

  async function create(data: any) {
    const now = new Date().toISOString()
    const payload = { ...JSON.parse(JSON.stringify(data)), id: uuidv4() }
    const { result, queued } = await writeThrough({
      entityType: 'healthIssues',
      action: 'create',
      id: payload.id,
      data: payload,
      request: async (config) => (await api.post('/health-issues', payload, config)).data,
    })
    const issue = queued
      ? { ...payload, status: payload.status || 'open', created_at: now, updated_at: now }
      : result
    await db.healthIssues.put(issue)
    issues.value.unshift(issue)
    return issue
  }

  async function updateStatus(id: string, status: string) {
    const existing = await db.healthIssues.get(id)
    const { result, queued } = await writeThrough({
      entityType: 'healthIssues',
      action: 'update',
      id,
      data: { status },
      baseUpdatedAt: existing?.updated_at ?? null,
      request: async (config) =>
        (await api.patch(`/health-issues/${id}/status`, { status }, config)).data,
    })
    // Offline with no cached copy: keep the change queued, but don't store a
    // half row ({ id, status }) that lists would render as an empty issue
    const inList = issues.value.find((i) => i.id === id)
    // Plain copy: a reactive list item can't be stored in IndexedDB
    const cached = existing ?? (inList ? JSON.parse(JSON.stringify(inList)) : null)
    const issue = queued ? { ...cached, id, status } : result
    if (!queued || cached) await db.healthIssues.put(issue)
    const idx = issues.value.findIndex((i) => i.id === id)
    if (idx >= 0) issues.value[idx] = issue
    return issue
  }

  async function remove(id: string) {
    const backup = issues.value.find((i) => i.id === id)
    issues.value = issues.value.filter((i) => i.id !== id)
    try {
      await writeThrough({
        entityType: 'healthIssues',
        action: 'delete',
        id,
        data: { id },
        request: (config) => api.delete(`/health-issues/${id}`, config),
      })
      await db.healthIssues.delete(id)
    } catch (err) {
      if (backup) issues.value.unshift(backup)
      throw err
    }
  }

  function getAnimalIssues(animalId: string): any[] {
    return issues.value.filter((i) => i.animal_id === animalId)
  }

  async function fetchAll(params: Record<string, any> = {}) {
    loadingAll.value = true
    error.value = null
    try {
      const response = await api.get('/health-issues', { params })
      allIssues.value = response.data
      allIssuesTotal.value = parseInt(response.headers['x-total-count'], 10) || 0
      return response.data
    } catch (err) {
      error.value = extractApiError(err)
      throw err
    } finally {
      loadingAll.value = false
    }
  }

  function getById(id: string): any {
    return issues.value.find((i) => i.id === id) ?? null
  }

  async function fetchComments(issueId: string) {
    try {
      const { data } = await api.get(`/health-issues/${issueId}/comments`)
      comments.value = { ...comments.value, [issueId]: data }
      return data
    } catch (err) {
      error.value = extractApiError(err)
      return []
    }
  }

  async function addComment(issueId: string, text: string) {
    try {
      const { data } = await api.post(`/health-issues/${issueId}/comments`, { comment: text })
      const list = comments.value[issueId] || []
      comments.value = { ...comments.value, [issueId]: [...list, data] }
      return data
    } catch (err) {
      error.value = extractApiError(err)
      throw err
    }
  }

  async function removeComment(issueId: string, commentId: string) {
    try {
      await api.delete(`/health-issues/${issueId}/comments/${commentId}`)
      comments.value = {
        ...comments.value,
        [issueId]: (comments.value[issueId] || []).filter((c) => c.id !== commentId),
      }
    } catch (err) {
      error.value = extractApiError(err)
      throw err
    }
  }

  function getComments(issueId: string): any[] {
    return comments.value[issueId] || []
  }

  return {
    issues,
    allIssues,
    allIssuesTotal,
    comments,
    loadingByCow,
    loadingOne,
    loadingAll,
    error,
    fetchByAnimal,
    fetchOne,
    fetchAll,
    create,
    updateStatus,
    remove,
    getAnimalIssues,
    getById,
    fetchComments,
    addComment,
    removeComment,
    getComments,
  }
})
