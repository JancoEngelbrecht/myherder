import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import AnimalReproView from '../views/AnimalReproView.vue'
import { useBreedingEventsStore } from '../stores/breedingEvents'
import { useAnimalsStore } from '../stores/animals'
import { useBreedTypesStore } from '../stores/breedTypes'

const mockRouter = { push: vi.fn(), back: vi.fn() }
let mockRouteParams = {}

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: mockRouteParams }),
  useRouter: () => mockRouter,
}))

vi.mock('../services/api', () => ({
  default: {
    get: vi.fn().mockResolvedValue({ data: [] }),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}))

vi.mock('../services/syncManager', () => {
  const { ref } = require('vue')
  return {
    isOnline: ref(true),
    pendingCount: ref(0),
    isSyncing: ref(false),
    lastSyncTime: ref(null),
    failedItems: ref([]),
    conflicts: ref([]),
    waitingItems: ref([]),
    MAX_ATTEMPTS: 5,
    hasPending: vi.fn().mockResolvedValue(false),
    dismissConflict: vi.fn(),
    clearConflicts: vi.fn(),
    sync: vi.fn(),
    initialSync: vi.fn(),
    getPending: vi.fn().mockResolvedValue([]),
    init: vi.fn(),
    destroyListeners: vi.fn(),
    isOfflineError: vi.fn().mockReturnValue(false),
    enqueue: vi.fn(),
    dequeueByEntityId: vi.fn(),
  }
})

vi.mock('../db/indexedDB', () => ({
  default: {
    animals: {
      bulkPut: vi.fn(),
      put: vi.fn(),
      get: vi.fn(),
      toArray: vi.fn().mockResolvedValue([]),
      orderBy: vi.fn().mockReturnValue({
        reverse: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }),
      }),
    },
    breedingEvents: {
      bulkPut: vi.fn(),
      put: vi.fn(),
      get: vi.fn(),
      delete: vi.fn(),
      toArray: vi.fn().mockResolvedValue([]),
      where: vi.fn().mockReturnValue({
        equals: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }),
      }),
      orderBy: vi.fn().mockReturnValue({
        reverse: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }),
      }),
    },
    breedTypes: { bulkPut: vi.fn(), put: vi.fn(), toArray: vi.fn().mockResolvedValue([]) },
    breedingAlertMutes: { toArray: vi.fn().mockResolvedValue([]), put: vi.fn(), delete: vi.fn() },
    auth: { get: vi.fn().mockResolvedValue(null), put: vi.fn(), delete: vi.fn() },
    syncQueue: {
      where: vi.fn().mockReturnValue({
        aboveOrEqual: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }),
      }),
      bulkDelete: vi.fn(),
    },
  },
}))

const MOCK_EVENTS = [
  {
    id: 'e1',
    animal_id: 'animal-1',
    event_type: 'ai_insemination',
    event_date: '2024-01-10T10:00:00Z',
    expected_calving: '2024-10-20',
    expected_next_heat: '2024-01-31',
  },
  { id: 'e2', animal_id: 'animal-1', event_type: 'calving', event_date: '2023-06-15T10:00:00Z' },
]

const MOCK_ANIMAL = {
  id: 'animal-1',
  tag_number: '001',
  name: 'Bessie',
  status: 'pregnant',
  sex: 'female',
  breed_type_id: 'bt-1',
}

const stubs = {
  SyncIndicator: true,
  SyncPanel: true,
  RouterLink: { template: '<a v-bind="$attrs"><slot /></a>' },
  BreedingEventCard: {
    template: '<div class="breeding-event-card"><slot /></div>',
    props: ['event', 'showCow', 'showDelete'],
  },
  ConfirmDialog: true,
  AlertMuteToggles: {
    template: '<div class="mute-types">{{ types.join(",") }}</div>',
    props: ['animalId', 'types'],
  },
}

describe('AnimalReproView', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRouteParams = { id: 'animal-1' }
  })

  it('shows loading state initially', async () => {
    const breedingStore = useBreedingEventsStore()
    vi.spyOn(breedingStore, 'fetchForCow').mockReturnValue(new Promise(() => {})) // never resolves
    const animalsStore = useAnimalsStore()
    vi.spyOn(animalsStore, 'fetchForView').mockResolvedValue({
      animal: MOCK_ANIMAL,
      state: 'found',
    })

    const breedTypesStore = useBreedTypesStore()
    vi.spyOn(breedTypesStore, 'fetchActive').mockResolvedValue()
    ;(breedTypesStore as any).activeTypes = [{ id: 'bt-1', gestation_days: 283 }]

    const wrapper = mount(AnimalReproView, { global: { stubs } })

    expect(wrapper.find('.spinner').exists()).toBe(true)
  })

  it('renders breeding events for animal after load', async () => {
    const breedingStore = useBreedingEventsStore()
    vi.spyOn(breedingStore, 'fetchForCow').mockResolvedValue(MOCK_EVENTS)
    const animalsStore = useAnimalsStore()
    vi.spyOn(animalsStore, 'fetchForView').mockResolvedValue({
      animal: MOCK_ANIMAL,
      state: 'found',
    })

    const breedTypesStore = useBreedTypesStore()
    vi.spyOn(breedTypesStore, 'fetchActive').mockResolvedValue()
    ;(breedTypesStore as any).activeTypes = [{ id: 'bt-1', gestation_days: 283 }]

    const wrapper = mount(AnimalReproView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.findAll('.breeding-event-card')).toHaveLength(2)
  })

  it('shows status banner', async () => {
    const breedingStore = useBreedingEventsStore()
    vi.spyOn(breedingStore, 'fetchForCow').mockResolvedValue(MOCK_EVENTS)
    const animalsStore = useAnimalsStore()
    vi.spyOn(animalsStore, 'fetchForView').mockResolvedValue({
      animal: MOCK_ANIMAL,
      state: 'found',
    })

    const breedTypesStore = useBreedTypesStore()
    vi.spyOn(breedTypesStore, 'fetchActive').mockResolvedValue()
    ;(breedTypesStore as any).activeTypes = [{ id: 'bt-1', gestation_days: 283 }]

    const wrapper = mount(AnimalReproView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.find('.status-banner').exists()).toBe(true)
  })

  it('shows empty state when no events', async () => {
    const breedingStore = useBreedingEventsStore()
    vi.spyOn(breedingStore, 'fetchForCow').mockResolvedValue([])
    const animalsStore = useAnimalsStore()
    vi.spyOn(animalsStore, 'fetchForView').mockResolvedValue({
      animal: MOCK_ANIMAL,
      state: 'found',
    })

    const breedTypesStore = useBreedTypesStore()
    vi.spyOn(breedTypesStore, 'fetchActive').mockResolvedValue()
    ;(breedTypesStore as any).activeTypes = [{ id: 'bt-1', gestation_days: 283 }]

    const wrapper = mount(AnimalReproView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.find('.empty-state').exists()).toBe(true)
  })

  describe('phone first (Phase 26.3)', () => {
    function setup(view: any, events: any[] = []) {
      const breedingStore = useBreedingEventsStore()
      vi.spyOn(breedingStore, 'fetchForCow').mockResolvedValue(events)
      const animalsStore = useAnimalsStore()
      const fetchForView = vi.spyOn(animalsStore, 'fetchForView').mockResolvedValue(view)
      const breedTypesStore = useBreedTypesStore()
      vi.spyOn(breedTypesStore, 'fetchActive').mockResolvedValue()
      return { fetchForView, breedingStore, animalsStore }
    }

    it('loads her and her events side by side (neither waits for the other)', async () => {
      const first = new Promise(() => {})
      const breedingStore = useBreedingEventsStore()
      const fetchForCow = vi.spyOn(breedingStore, 'fetchForCow').mockReturnValue(first as any)
      const animalsStore = useAnimalsStore()
      const fetchForView = vi
        .spyOn(animalsStore, 'fetchForView')
        .mockResolvedValue({ animal: MOCK_ANIMAL, state: 'found' })
      vi.spyOn(useBreedTypesStore(), 'fetchActive').mockResolvedValue()

      mount(AnimalReproView, { global: { stubs } })
      await flushPromises()

      expect(fetchForView).toHaveBeenCalledWith('animal-1', expect.any(Function))
      expect(fetchForCow).toHaveBeenCalledWith('animal-1', expect.any(Function))
    })

    it('says so when she is not found (deleted elsewhere)', async () => {
      setup({ animal: null, state: 'notFound' })
      const wrapper = mount(AnimalReproView, { global: { stubs } })
      await flushPromises()

      expect(wrapper.find('.status-banner').exists()).toBe(false)
      expect(wrapper.find('.empty-state').text()).toBeTruthy()
    })

    it('says the data is not on the phone yet', async () => {
      setup({ animal: null, state: 'notOnPhone' })
      const wrapper = mount(AnimalReproView, { global: { stubs } })
      await flushPromises()

      expect(wrapper.find('.status-banner').exists()).toBe(false)
      expect(wrapper.find('.empty-state').text()).toContain('notOnPhoneYet')
    })

    it('a refusal shows beside the phone’s copy', async () => {
      setup({ animal: MOCK_ANIMAL, state: 'found', error: 'Server says no' })
      const wrapper = mount(AnimalReproView, { global: { stubs } })
      await flushPromises()

      expect(wrapper.find('.error-box').text()).toContain('Server says no')
      expect(wrapper.find('.status-banner').exists()).toBe(true)
    })

    it('the server’s later copy of her and of her events replaces the phone’s', async () => {
      const { fetchForView, breedingStore } = setup({ animal: MOCK_ANIMAL, state: 'found' }, [])
      const wrapper = mount(AnimalReproView, { global: { stubs } })
      await flushPromises()
      expect(wrapper.findAll('.breeding-event-card')).toHaveLength(0)

      const onLaterView = fetchForView.mock.calls[0][1] as any
      const onLaterEvents = (breedingStore.fetchForCow as any).mock.calls[0][1]
      onLaterView({ animal: { ...MOCK_ANIMAL, tag_number: '777' }, state: 'found' })
      onLaterEvents(MOCK_EVENTS)
      await flushPromises()

      expect(wrapper.findAll('.breeding-event-card')).toHaveLength(2)
      expect(wrapper.text()).toContain('777')
    })

    it('the events list says "not on the phone yet" instead of "no events"', async () => {
      const { breedingStore } = setup({ animal: MOCK_ANIMAL, state: 'found' }, [])
      breedingStore.notOnPhone = true
      const wrapper = mount(AnimalReproView, { global: { stubs } })
      await flushPromises()

      expect(wrapper.text()).toContain('notOnPhoneYet')
    })
  })

  describe('Phase 20E: dates', () => {
    async function mountWith(events: any[], animal: any = MOCK_ANIMAL) {
      const breedingStore = useBreedingEventsStore()
      vi.spyOn(breedingStore, 'fetchForCow').mockResolvedValue(events)
      const animalsStore = useAnimalsStore()
      vi.spyOn(animalsStore, 'fetchForView').mockResolvedValue({
        animal: animal,
        state: 'found',
      })
      const breedTypesStore = useBreedTypesStore()
      vi.spyOn(breedTypesStore, 'fetchActive').mockResolvedValue()
      ;(breedTypesStore as any).activeTypes = [{ id: 'bt-1', gestation_days: 283 }]
      const wrapper = mount(AnimalReproView, { global: { stubs } })
      await flushPromises()
      return wrapper
    }

    it('lifetime first/last calving show day first, not raw ISO', async () => {
      const wrapper = await mountWith([
        {
          id: 'c1',
          animal_id: 'animal-1',
          event_type: 'calving',
          event_date: '2023-06-15T10:00:00Z',
        },
        {
          id: 'c2',
          animal_id: 'animal-1',
          event_type: 'calving',
          event_date: '2024-07-20T10:00:00Z',
        },
      ])
      const nums = wrapper.findAll('.lifetime-num').map((n) => n.text())
      expect(nums[1]).toMatch(/^15 \S+ 2023$/)
      expect(nums[2]).toMatch(/^20 \S+ 2024$/)
      expect(wrapper.text()).not.toContain('2023-06-15')
    })

    it('no empty key-dates card for a calving-only cow', async () => {
      const wrapper = await mountWith(
        [
          {
            id: 'c1',
            animal_id: 'animal-1',
            event_type: 'calving',
            event_date: '2024-07-20T10:00:00Z',
          },
        ],
        { ...MOCK_ANIMAL, status: 'active' }
      )
      expect(wrapper.find('.key-dates-card').exists()).toBe(false)
    })

    it('gestation days count from expected calving − gestation, not the latest event', async () => {
      const day = 86400000
      const expectedCalving = new Date(Date.now() + 83 * day).toISOString().slice(0, 10)
      const wrapper = await mountWith([
        {
          id: 'i1',
          animal_id: 'animal-1',
          event_type: 'ai_insemination',
          event_date: new Date(Date.now() - 200 * day).toISOString(),
          expected_calving: expectedCalving,
        },
        // A later positive check without its own date must not reset the count
        {
          id: 'p1',
          animal_id: 'animal-1',
          event_type: 'preg_check_positive',
          event_date: new Date(Date.now() - 2 * day).toISOString(),
        },
      ])
      const text = wrapper.find('.gestation-progress').text()
      const days = Number(text.split('/')[0].trim())
      expect(days).toBeGreaterThanOrEqual(199)
      expect(days).toBeLessThanOrEqual(201)
      expect(wrapper.find('.banner-sub').exists()).toBe(true)
    })

    it('no gestation card from an earlier cycle (calving after the service)', async () => {
      const wrapper = await mountWith([
        {
          id: 'i1',
          animal_id: 'animal-1',
          event_type: 'ai_insemination',
          event_date: '2025-01-10T08:00:00.000Z',
          expected_calving: '2025-10-20',
        },
        {
          id: 'k1',
          animal_id: 'animal-1',
          event_type: 'calving',
          event_date: '2025-10-18T08:00:00.000Z',
        },
        {
          id: 'p1',
          animal_id: 'animal-1',
          event_type: 'preg_check_positive',
          event_date: '2026-03-01T08:00:00.000Z',
        },
      ])
      expect(wrapper.find('.gestation-card').exists()).toBe(false)
      expect(wrapper.find('.banner-sub').exists()).toBe(false)
    })

    it('key dates show the pregnancy’s calving when the latest check has none', async () => {
      const wrapper = await mountWith([
        {
          id: 'i1',
          animal_id: 'animal-1',
          event_type: 'ai_insemination',
          event_date: '2026-03-01T08:00:00.000Z',
          expected_calving: '2026-12-09',
        },
        {
          id: 'p1',
          animal_id: 'animal-1',
          event_type: 'preg_check_positive',
          event_date: '2026-04-10T08:00:00.000Z',
        },
      ])
      expect(wrapper.find('.key-dates-card').exists()).toBe(true)
      expect(wrapper.find('.key-dates-card').text()).toMatch(/09 \S+ 2026/)
    })

    it('no days-to-calving once the cow is no longer pregnant', async () => {
      const wrapper = await mountWith(MOCK_EVENTS, { ...MOCK_ANIMAL, status: 'active' })
      expect(wrapper.find('.banner-sub').exists()).toBe(false)
    })
  })

  describe('Phase 34: late heifer mute switch', () => {
    async function muteTypesFor(events: any[], status: string) {
      const breedingStore = useBreedingEventsStore()
      vi.spyOn(breedingStore, 'fetchForCow').mockResolvedValue(events)
      const animalsStore = useAnimalsStore()
      vi.spyOn(animalsStore, 'fetchForView').mockResolvedValue({
        animal: { ...MOCK_ANIMAL, status },
        state: 'found',
      })
      vi.spyOn(useBreedTypesStore(), 'fetchActive').mockResolvedValue()
      const wrapper = mount(AnimalReproView, { global: { stubs } })
      await flushPromises()
      return wrapper.find('.mute-types').text().split(',')
    }
    const ev = (event_type: string) => ({
      id: event_type,
      animal_id: 'animal-1',
      event_type,
      event_date: '2026-10-01T08:00:00.000Z',
    })

    it('stays after a service; goes once she is pregnant, dry or has calved', async () => {
      expect(await muteTypesFor([ev('bull_service')], 'active')).toContain('heifer_ready')
      expect(await muteTypesFor([ev('bull_service')], 'pregnant')).not.toContain('heifer_ready')
      expect(await muteTypesFor([ev('bull_service')], 'dry')).not.toContain('heifer_ready')
      expect(await muteTypesFor([ev('calving')], 'active')).not.toContain('heifer_ready')
    })
  })
})
