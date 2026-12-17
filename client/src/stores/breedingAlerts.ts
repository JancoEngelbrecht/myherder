import { ref } from 'vue'
import { defineStore } from 'pinia'
import api from '../services/api'
import db from '../db/indexedDB'
import { writeThrough } from '../services/offlineWrite'
import { muteId } from '../config/alertMutes'

/**
 * Per-animal, per-alert-type mutes: "no phone alerts for this animal" (the animal
 * still shows in the Notifications list, with a muted badge). Mutes arrive with the
 * sync pull; a mute made here goes to the server now, or into the sync queue when
 * offline. The id is derived from animal + type, so two phones muting the same
 * thing offline create one row.
 */
export const useBreedingAlertsStore = defineStore('breedingAlerts', () => {
  const mutes = ref<any[]>([])

  async function load() {
    mutes.value = await db.breedingAlertMutes.toArray()
  }

  function isMuted(animalId: string, alertType: string): boolean {
    return mutes.value.some((m) => m.animal_id === animalId && m.event_type === alertType)
  }

  async function mute(animalId: string, alertType: string) {
    if (isMuted(animalId, alertType)) return
    const id = muteId(animalId, alertType)
    const body = { id, animal_id: animalId, event_type: alertType }
    const { result, queued } = await writeThrough({
      entityType: 'breedingAlertMutes',
      action: 'create',
      id,
      data: body,
      request: async (config) => (await api.post('/breeding-alerts/mutes', body, config)).data,
    })
    const now = new Date().toISOString()
    const row = queued ? { ...body, created_at: now, updated_at: now } : result
    await db.breedingAlertMutes.put({ ...row })
    mutes.value.push(row)
  }

  async function unmute(animalId: string, alertType: string) {
    const id = muteId(animalId, alertType)
    const backup = mutes.value.find((m) => m.id === id)
    mutes.value = mutes.value.filter((m) => m.id !== id)
    try {
      await writeThrough({
        entityType: 'breedingAlertMutes',
        action: 'delete',
        id,
        data: { id },
        request: async (config) => (await api.delete(`/breeding-alerts/mutes/${id}`, config)).data,
      })
      await db.breedingAlertMutes.delete(id)
    } catch (err) {
      // The server has no such mute (already gone): the unmute is done
      if ((err as any)?.response?.status === 404) {
        await db.breedingAlertMutes.delete(id)
        return
      }
      if (backup) mutes.value.push(backup)
      throw err
    }
  }

  /**
   * A new breeding cycle (calving, lambing, negative preg check, abortion) ends the
   * animal's mutes. The server does it when the event is saved or synced; this
   * mirrors it on the phone so the muted badge goes at once.
   */
  async function clearForAnimal(animalId: string) {
    const ids = (await db.breedingAlertMutes
      .where('animal_id')
      .equals(animalId)
      .primaryKeys()) as string[]
    if (ids.length) await db.breedingAlertMutes.bulkDelete(ids)
    mutes.value = mutes.value.filter((m) => m.animal_id !== animalId)
  }

  return { mutes, load, isMuted, mute, unmute, clearForAnimal }
})
