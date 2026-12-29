import { describe, it, expect, vi, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useFarmSettingsStore } from '../stores/farmSettings'

const mockGet = vi.fn()
vi.mock('../services/api', () => ({
  default: { get: (...args: unknown[]) => mockGet(...args) },
}))

describe('farmSettings store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    mockGet.mockReset()
    localStorage.setItem('farm_id', 'farm-1')
  })

  it('keeps the server answer per farm', async () => {
    mockGet.mockResolvedValue({ data: { tag_pattern_female: '{YY}{SEQ:2}' } })
    const store = useFarmSettingsStore()
    await store.load()
    expect(store.patterns.tag_pattern_female).toBe('{YY}{SEQ:2}')
    expect(store.patterns.tag_pattern_male).toBe('')
    expect(JSON.parse(localStorage.getItem('farm_settings:farm-1')!)).toEqual({
      tag_pattern_female: '{YY}{SEQ:2}',
    })
  })

  it('uses the kept copy when offline', async () => {
    localStorage.setItem(
      'farm_settings:farm-1',
      JSON.stringify({ tag_pattern_male: 'BUL-{SEQ:2}' })
    )
    mockGet.mockRejectedValue(new Error('Network Error'))
    const store = useFarmSettingsStore()
    await store.load()
    expect(store.patterns.tag_pattern_male).toBe('BUL-{SEQ:2}')
  })

  it("never shows another farm's patterns", async () => {
    localStorage.setItem('farm_settings:farm-2', JSON.stringify({ tag_pattern_male: 'X{SEQ:2}' }))
    const store = useFarmSettingsStore()
    store.ensureKept()
    expect(store.patterns.tag_pattern_male).toBe('')
  })

  it('drops an answer that arrives after a farm switch', async () => {
    let answer!: (v: unknown) => void
    mockGet.mockReturnValue(new Promise((r) => (answer = r)))
    const store = useFarmSettingsStore()
    const loading = store.load()
    localStorage.setItem('farm_id', 'farm-2')
    answer({ data: { tag_pattern_female: '{YY}{SEQ:2}' } })
    await loading
    expect(localStorage.getItem('farm_settings:farm-1')).toBeNull()
    expect(localStorage.getItem('farm_settings:farm-2')).toBeNull()
  })

  it('ensureKept reads the kept copy once without a request', () => {
    localStorage.setItem('farm_settings:farm-1', JSON.stringify({ tag_pattern_female: 'A{SEQ:1}' }))
    const store = useFarmSettingsStore()
    store.ensureKept()
    expect(store.patterns.tag_pattern_female).toBe('A{SEQ:1}')
    expect(mockGet).not.toHaveBeenCalled()
  })

  it('keeps the device patterns when the answer has none (login not accepted)', async () => {
    localStorage.setItem(
      'farm_settings:farm-1',
      JSON.stringify({ tag_pattern_female: '{YY}{SEQ:2}', farm_name: 'Old' })
    )
    mockGet.mockResolvedValue({ data: { farm_name: 'Angora' } })
    const store = useFarmSettingsStore()
    await store.load()
    expect(store.patterns.tag_pattern_female).toBe('{YY}{SEQ:2}')
    expect(store.settings.farm_name).toBe('Angora')
    const kept = JSON.parse(localStorage.getItem('farm_settings:farm-1')!)
    expect(kept.tag_pattern_female).toBe('{YY}{SEQ:2}')
  })

  it('a pattern cleared on the server is cleared on the device', async () => {
    localStorage.setItem(
      'farm_settings:farm-1',
      JSON.stringify({ tag_pattern_female: '{YY}{SEQ:2}' })
    )
    mockGet.mockResolvedValue({ data: { tag_pattern_female: '' } })
    const store = useFarmSettingsStore()
    await store.load()
    expect(store.patterns.tag_pattern_female).toBe('')
  })
})
