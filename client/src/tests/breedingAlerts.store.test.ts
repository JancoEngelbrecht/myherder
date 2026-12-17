// Per-animal alert mutes: online, offline (queued) and the cycle reset
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))
vi.mock('../services/offlineWrite', () => ({
  writeThrough: vi.fn(),
  writeThroughBatch: vi.fn(),
}))
vi.mock('../services/syncManager', () => ({
  isOfflineError: vi.fn().mockReturnValue(false),
}))

import api from '../services/api'
import db from '../db/indexedDB'
import { writeThrough } from '../services/offlineWrite'
import { useBreedingAlertsStore } from '../stores/breedingAlerts'
import { useBreedingEventsStore } from '../stores/breedingEvents'
import { muteId } from '../config/alertMutes'

/** Saves get the 8 s write limit (and a cancel signal) from writeThrough. */
const WRITE_CONFIG = expect.objectContaining({ timeout: 8000 })

const mockedWrite = writeThrough as unknown as ReturnType<typeof vi.fn>
const mockedApi = api as unknown as { post: any; delete: any; get: any }

const ANIMAL = '11111111-1111-4111-8111-111111111111'

beforeEach(async () => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  await db.breedingAlertMutes.clear()
  // Online: run the request, as the real writeThrough does
  mockedWrite.mockImplementation(async ({ request }: any) => ({
    result: await request({ timeout: 8000, signal: new AbortController().signal }),
    queued: false,
  }))
})

describe('muteId', () => {
  // Pinned: the same value as the server's muteId (server/tests/breedingAlertMutes.test.ts)
  it('matches the server for the same animal and type', () => {
    expect(muteId(ANIMAL, 'heat')).toBe('40fd5f52-5301-5a8b-af67-9a9adff20003')
  })
})

describe('mute / unmute', () => {
  it('mutes online with the derived id and keeps the server row', async () => {
    const id = muteId(ANIMAL, 'heat')
    mockedApi.post.mockResolvedValue({
      data: { id, animal_id: ANIMAL, event_type: 'heat', updated_at: 'server-time' },
    })
    const store = useBreedingAlertsStore()
    await store.mute(ANIMAL, 'heat')

    expect(mockedWrite).toHaveBeenCalledWith(
      expect.objectContaining({ entityType: 'breedingAlertMutes', action: 'create', id })
    )
    expect(mockedApi.post).toHaveBeenCalledWith(
      '/breeding-alerts/mutes',
      {
        id,
        animal_id: ANIMAL,
        event_type: 'heat',
      },
      WRITE_CONFIG
    )
    expect(store.isMuted(ANIMAL, 'heat')).toBe(true)
    expect(store.isMuted(ANIMAL, 'calving')).toBe(false)
    expect((await db.breedingAlertMutes.get(id)).updated_at).toBe('server-time')
  })

  it('offline: the change is queued and the mute shows at once', async () => {
    mockedWrite.mockResolvedValue({ result: null, queued: true })
    const store = useBreedingAlertsStore()
    await store.mute(ANIMAL, 'calving')
    expect(mockedApi.post).not.toHaveBeenCalled()
    expect(store.isMuted(ANIMAL, 'calving')).toBe(true)
    expect(await db.breedingAlertMutes.get(muteId(ANIMAL, 'calving'))).toMatchObject({
      animal_id: ANIMAL,
      event_type: 'calving',
    })
  })

  it('muting the same thing twice sends one change', async () => {
    mockedApi.post.mockResolvedValue({
      data: { id: muteId(ANIMAL, 'heat'), animal_id: ANIMAL, event_type: 'heat' },
    })
    const store = useBreedingAlertsStore()
    await store.mute(ANIMAL, 'heat')
    await store.mute(ANIMAL, 'heat')
    expect(mockedWrite).toHaveBeenCalledTimes(1)
  })

  it('unmute deletes through the same path and forgets the mute', async () => {
    mockedApi.post.mockResolvedValue({
      data: { id: muteId(ANIMAL, 'heat'), animal_id: ANIMAL, event_type: 'heat' },
    })
    mockedApi.delete.mockResolvedValue({ data: '' })
    const store = useBreedingAlertsStore()
    await store.mute(ANIMAL, 'heat')
    await store.unmute(ANIMAL, 'heat')
    expect(mockedApi.delete).toHaveBeenCalledWith(
      `/breeding-alerts/mutes/${muteId(ANIMAL, 'heat')}`,
      WRITE_CONFIG
    )
    expect(store.isMuted(ANIMAL, 'heat')).toBe(false)
    expect(await db.breedingAlertMutes.count()).toBe(0)
  })

  it('a mute the server no longer has counts as unmuted', async () => {
    mockedApi.post.mockResolvedValue({
      data: { id: muteId(ANIMAL, 'heat'), animal_id: ANIMAL, event_type: 'heat' },
    })
    mockedApi.delete.mockRejectedValue({ response: { status: 404 } })
    const store = useBreedingAlertsStore()
    await store.mute(ANIMAL, 'heat')
    await store.unmute(ANIMAL, 'heat')
    expect(store.isMuted(ANIMAL, 'heat')).toBe(false)
    expect(await db.breedingAlertMutes.count()).toBe(0)
  })

  it('a failed unmute puts the mute back', async () => {
    mockedApi.post.mockResolvedValue({
      data: { id: muteId(ANIMAL, 'heat'), animal_id: ANIMAL, event_type: 'heat' },
    })
    mockedApi.delete.mockRejectedValue({ response: { status: 500 } })
    const store = useBreedingAlertsStore()
    await store.mute(ANIMAL, 'heat')
    await expect(store.unmute(ANIMAL, 'heat')).rejects.toBeTruthy()
    expect(store.isMuted(ANIMAL, 'heat')).toBe(true)
  })
})

describe('new cycle ends the mutes on the phone', () => {
  async function seedMutes() {
    await db.animals.put({ id: ANIMAL, sex: 'female', status: 'active', tag_number: 'A1' })
    mockedWrite.mockResolvedValue({ result: null, queued: true })
    const alerts = useBreedingAlertsStore()
    await alerts.mute(ANIMAL, 'heat')
    await alerts.mute(ANIMAL, 'calving')
    await alerts.mute('22222222-2222-4222-8222-222222222222', 'heat')
    return alerts
  }

  it.each(['calving', 'lambing', 'preg_check_negative', 'abortion'])(
    'logging a %s offline removes that animal’s mutes at once',
    async (eventType) => {
      const alerts = await seedMutes()
      await useBreedingEventsStore().createEvent({
        animal_id: ANIMAL,
        event_type: eventType,
        event_date: new Date().toISOString(),
      })
      expect(alerts.isMuted(ANIMAL, 'heat')).toBe(false)
      expect(alerts.isMuted(ANIMAL, 'calving')).toBe(false)
      expect(alerts.isMuted('22222222-2222-4222-8222-222222222222', 'heat')).toBe(true)
      expect(await db.breedingAlertMutes.count()).toBe(1)
    }
  )

  it('an insemination keeps them', async () => {
    const alerts = await seedMutes()
    await useBreedingEventsStore().createEvent({
      animal_id: ANIMAL,
      event_type: 'ai_insemination',
      event_date: new Date().toISOString(),
    })
    expect(alerts.isMuted(ANIMAL, 'heat')).toBe(true)
  })
})
