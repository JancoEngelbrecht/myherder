// ── Offline-capable create/update/remove for simple reference lists ──
// Shared by the medications, breed types and issue types stores so the write
// rules (client ids, patches, clash base, queueing) live in one place.
import type { Ref } from 'vue'
import { v4 as uuidv4 } from 'uuid'
import api from './api'
import db from '../db/indexedDB'
import { writeThrough } from './offlineWrite'

interface OfflineCrudOptions {
  /** Sync entity type — also the IndexedDB table name. */
  entityType: 'medications' | 'breedTypes' | 'issueTypes'
  /** REST collection path, e.g. '/medications'. */
  endpoint: string
  /** Reactive list the store renders. */
  list: Ref<any[]>
  /** Fields the server derives that offline screens need before sync (e.g. code). */
  localExtras?: (payload: Record<string, any>) => Record<string, any>
  /** The server deactivates instead of deleting (medications): mirror that offline. */
  deleteDeactivates?: boolean
}

export function offlineCrud({
  entityType,
  endpoint,
  list,
  localExtras,
  deleteDeactivates = false,
}: OfflineCrudOptions) {
  const table = () => (db as any)[entityType]

  function replaceInList(row: any) {
    const idx = list.value.findIndex((item) => item.id === row.id)
    if (idx !== -1) list.value[idx] = row
  }

  async function create(data: any) {
    const now = new Date().toISOString()
    const payload = { ...JSON.parse(JSON.stringify(data)), id: uuidv4() }
    const { result, queued } = await writeThrough({
      entityType,
      action: 'create',
      id: payload.id,
      data: payload,
      request: async (config) => (await api.post(endpoint, payload, config)).data,
    })
    const row = queued
      ? { ...payload, ...(localExtras?.(payload) || {}), created_at: now, updated_at: now }
      : result
    await table().put(row)
    list.value.push(row)
    return row
  }

  async function update(id: string, data: any) {
    const existing = await table().get(id)
    const patch = JSON.parse(JSON.stringify(data))
    const { result, queued } = await writeThrough({
      entityType,
      action: 'update',
      id,
      data: patch,
      baseUpdatedAt: existing?.updated_at ?? null,
      request: async (config) => (await api.put(`${endpoint}/${id}`, patch, config)).data,
    })
    const row = queued ? { ...existing, ...patch, id } : result
    await table().put(row)
    replaceInList(row)
    return row
  }

  async function remove(id: string) {
    const backup = list.value.find((item) => item.id === id)
    list.value = list.value.filter((item) => item.id !== id)
    try {
      const { result, queued } = await writeThrough({
        entityType,
        action: 'delete',
        id,
        data: { id },
        request: async (config) => (await api.delete(`${endpoint}/${id}`, config)).data,
      })
      if (!deleteDeactivates) {
        await table().delete(id)
      } else if (!queued) {
        // The server's now-inactive row
        if (result?.id === id) await table().put(result)
      } else {
        // Offline: do what the server will do — keep the row, marked inactive,
        // so treatment history still shows its name
        const existing = await table().get(id)
        if (existing) await table().put({ ...existing, is_active: false })
      }
    } catch (err) {
      if (backup) list.value.push(backup)
      throw err
    }
  }

  return { create, update, remove }
}
