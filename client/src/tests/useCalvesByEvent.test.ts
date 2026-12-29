import { describe, it, expect, vi, beforeEach } from 'vitest'
import { nextTick } from 'vue'

const { herd, lastSyncTime } = vi.hoisted(() => {
  const { ref } = require('vue')
  return { herd: [] as any[], lastSyncTime: ref(null) as { value: string | null } }
})
vi.mock('../db/indexedDB', () => ({
  default: {
    animals: { each: async (fn: (a: any) => void) => herd.forEach(fn) },
  },
}))
vi.mock('../services/syncManager', () => ({ lastSyncTime }))

import { useCalvesByEvent } from '../composables/useCalvesByEvent'

const CALVING = {
  id: 'ev1',
  event_type: 'calving',
  animal_id: 'cow1',
  event_date: '2026-12-24T08:00:00.000Z',
}

describe('useCalvesByEvent', () => {
  beforeEach(() => {
    herd.length = 0
  })

  it('finds a calf linked to the event by birth_event_id', async () => {
    herd.push({ id: 'k1', tag_number: '26017', sex: 'male', birth_event_id: 'ev1' })
    const { calvesFor, loadCalves } = useCalvesByEvent()
    await loadCalves()
    expect(calvesFor(CALVING)).toEqual([{ id: 'k1', tag_number: '26017', sex: 'male' }])
  })

  it('finds a calf by mother and birth day when it was not linked', async () => {
    herd.push({ id: 'k2', tag_number: '26018', sex: 'female', dam_id: 'cow1', dob: '2026-12-24' })
    const { calvesFor, loadCalves } = useCalvesByEvent()
    await loadCalves()
    expect(calvesFor(CALVING).map((c) => c.id)).toEqual(['k2'])
  })

  it('lists a calf matched both ways once, and skips deleted calves', async () => {
    herd.push(
      { id: 'k1', tag_number: '26017', birth_event_id: 'ev1', dam_id: 'cow1', dob: '2026-12-24' },
      { id: 'k3', tag_number: '26019', birth_event_id: 'ev1', deleted_at: '2026-12-25' }
    )
    const { calvesFor, loadCalves } = useCalvesByEvent()
    await loadCalves()
    expect(calvesFor(CALVING).map((c) => c.id)).toEqual(['k1'])
  })

  it('shows no calves on events that are not births', async () => {
    herd.push({ id: 'k2', tag_number: '26018', dam_id: 'cow1', dob: '2026-12-24' })
    const { calvesFor, loadCalves } = useCalvesByEvent()
    await loadCalves()
    expect(calvesFor({ ...CALVING, event_type: 'preg_check_positive' })).toEqual([])
  })

  it('reads the herd again after a sync, so calves that arrive later show', async () => {
    const { calvesFor, loadCalves } = useCalvesByEvent()
    await loadCalves()
    expect(calvesFor(CALVING)).toEqual([])

    herd.push({ id: 'k1', tag_number: '26017', birth_event_id: 'ev1' })
    lastSyncTime.value = '2026-12-29T10:00:00.000Z'
    await nextTick()
    await new Promise((r) => setTimeout(r, 0))
    expect(calvesFor(CALVING).map((c) => c.id)).toEqual(['k1'])
  })
})
