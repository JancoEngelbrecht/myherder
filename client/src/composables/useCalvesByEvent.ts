import { ref, watch } from 'vue'
import db from '../db/indexedDB'
import { lastSyncTime } from '../services/syncManager'
import { toLocalDateTimeInput } from '../utils/format'

export interface LinkedCalf {
  id: string
  tag_number: string
  sex: string | null
}

const BIRTH_EVENT_TYPES = ['calving', 'lambing']

interface BirthEventLike {
  id: string
  event_type?: string
  animal_id?: string | null
  event_date?: string | null
}

/** The birth event's local calendar day, to compare with a calf's dob ('YYYY-MM-DD'). */
function eventDay(eventDate: string | null | undefined): string {
  if (!eventDate) return ''
  if (/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) return eventDate
  return toLocalDateTimeInput(eventDate).slice(0, 10)
}

/**
 * Calves registered from a birth event, read from the herd on this device. Only an
 * indication on event cards. A calf belongs to the event when it is linked to it
 * (birth_event_id), or, like AnimalDetailView's offspring count, when its mother is
 * the event's animal and its dob is the event's day.
 * Re-read after every sync, so calves that arrive later (first download, another device) show.
 */
export function useCalvesByEvent() {
  const byEvent = ref(new Map<string, LinkedCalf[]>())
  const byDamDob = ref(new Map<string, LinkedCalf[]>())

  function add(map: Map<string, LinkedCalf[]>, key: string, calf: LinkedCalf) {
    const list = map.get(key) ?? []
    list.push(calf)
    map.set(key, list)
  }

  async function loadCalves() {
    try {
      const events = new Map<string, LinkedCalf[]>()
      const parents = new Map<string, LinkedCalf[]>()
      await db.animals.each((a: any) => {
        if (a.deleted_at) return
        const calf = { id: a.id, tag_number: a.tag_number, sex: a.sex ?? null }
        if (a.birth_event_id) add(events, a.birth_event_id, calf)
        if (a.dam_id && a.dob) add(parents, `${a.dam_id}|${String(a.dob).slice(0, 10)}`, calf)
      })
      byEvent.value = events
      byDamDob.value = parents
    } catch (e) {
      // Best-effort: the cards simply show no calves
      console.warn('[calves] herd on device unavailable', e)
    }
  }

  function calvesFor(ev: BirthEventLike): LinkedCalf[] {
    if (!BIRTH_EVENT_TYPES.includes(ev.event_type ?? '')) return []
    const linked = byEvent.value.get(ev.id) ?? []
    const day = eventDay(ev.event_date)
    const byParent = ev.animal_id && day ? (byDamDob.value.get(`${ev.animal_id}|${day}`) ?? []) : []
    if (!byParent.length) return linked
    const seen = new Set(linked.map((c) => c.id))
    return [...linked, ...byParent.filter((c) => !seen.has(c.id))]
  }

  watch(lastSyncTime, () => loadCalves())

  return { calvesFor, loadCalves }
}
