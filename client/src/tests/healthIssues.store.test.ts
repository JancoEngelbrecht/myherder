import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useHealthIssuesStore } from '../stores/healthIssues'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db from '../db/indexedDB'
import { connection, destroyListeners } from '../services/syncManager'
import { NotOnPhoneError } from '../utils/phoneRead'

/** Saves get the 8 s write limit (and a cancel signal) from writeThrough. */
const WRITE_CONFIG = expect.objectContaining({ timeout: 8000 })
/** Reads get the short limit, so a hanging line gives up and the phone's copy stays. */
const READ_CONFIG = expect.objectContaining({ timeout: 8000 })

const api = _api as unknown as MockedApi

// Only the API layer is mocked: real IndexedDB and sync queue run
vi.mock('../services/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}))

beforeEach(async () => {
  vi.clearAllMocks()
  connection.value = 'online'
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
  // A phone that finished its first download
  await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-01-01T00:00:00.000Z' })
  await db.animals.put({ id: 'cow-1', tag_number: 'T-001', name: 'Bessie', updated_at: 'x' })
})

afterEach(() => destroyListeners())

// setup.js creates a fresh Pinia before each test

const ISSUE_FIXTURE = {
  id: 'issue-1',
  animal_id: 'cow-1',
  issue_types: ['mastitis'],
  affected_teats: ['front_left'],
  severity: 'medium',
  status: 'open',
  tag_number: 'T-001',
  reported_by_name: 'Test Admin',
}

describe('useHealthIssuesStore', () => {
  // ─── fetchByAnimal ────────────────────────────────────────────────────────

  describe('fetchByAnimal', () => {
    it('fetches issues for an animal and stores them', async () => {
      api.get.mockResolvedValue({ data: [ISSUE_FIXTURE] })

      const store = useHealthIssuesStore()
      // The phone has none yet: the screen shows that at once, the server follows
      expect(await store.fetchByAnimal('cow-1')).toEqual([])
      await vi.waitFor(() => expect(api.get).toHaveBeenCalled())

      expect(api.get).toHaveBeenCalledWith('/health-issues', {
        params: { animal_id: 'cow-1' },
        timeout: 8000,
      })
      await vi.waitFor(() => expect(store.issues).toContainEqual(ISSUE_FIXTURE))
      // The answer is kept on the phone for the next time without signal
      await vi.waitFor(async () => expect(await db.healthIssues.get('issue-1')).toBeTruthy())
    })

    it('merges issues by animal_id (replaces existing for same animal)', async () => {
      const oldIssue = { ...ISSUE_FIXTURE, id: 'old', animal_id: 'cow-1' }
      const newIssue = { ...ISSUE_FIXTURE, id: 'new', animal_id: 'cow-1' }
      api.get.mockResolvedValue({ data: [newIssue] })

      const store = useHealthIssuesStore()
      store.issues = [oldIssue]
      await store.fetchByAnimal('cow-1')

      await vi.waitFor(() => {
        const cowIssues = store.issues.filter((i) => i.animal_id === 'cow-1')
        expect(cowIssues.map((i) => i.id)).toEqual(['new'])
      })
    })

    it('without signal shows the issues kept on the phone, no error', async () => {
      connection.value = 'offline'
      await db.healthIssues.put({ ...ISSUE_FIXTURE, id: 'local-1' })

      const store = useHealthIssuesStore()
      const result = await store.fetchByAnimal('cow-1')

      expect(result.map((i) => i.id)).toEqual(['local-1'])
      expect(api.get).not.toHaveBeenCalled()
      expect(store.error).toBeNull()
    })

    it("a request with no answer keeps the phone's issues and is no error", async () => {
      await db.healthIssues.put({ ...ISSUE_FIXTURE, id: 'local-1' })
      api.get.mockRejectedValue(Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }))

      const store = useHealthIssuesStore()
      await store.fetchByAnimal('cow-1')
      await vi.waitFor(() => expect(store.loadingByCow).toBe(false))

      expect(store.getAnimalIssues('cow-1').map((i) => i.id)).toEqual(['local-1'])
      expect(store.error).toBeNull()
    })

    it('sets loadingByCow true during fetch, false after', async () => {
      let resolveRequest
      api.get.mockReturnValue(
        new Promise((resolve) => {
          resolveRequest = () => resolve({ data: [] })
        })
      )

      // Nothing on the phone and not downloaded yet: the server is waited for
      await db.syncMeta.clear()
      const store = useHealthIssuesStore()
      const fetchPromise = store.fetchByAnimal('cow-1')
      await vi.waitFor(() => expect(api.get).toHaveBeenCalled())
      expect(store.loadingByCow).toBe(true)

      resolveRequest()
      await fetchPromise
      expect(store.loadingByCow).toBe(false)
    })
  })

  // ─── fetchOne ─────────────────────────────────────────────────────────────

  describe('fetchOne', () => {
    it('fetches a single issue and stores it', async () => {
      api.get.mockResolvedValue({ data: ISSUE_FIXTURE })

      const store = useHealthIssuesStore()
      const result = await store.fetchOne('issue-1')

      expect(api.get).toHaveBeenCalledWith('/health-issues/issue-1', READ_CONFIG)
      expect(result).toMatchObject({ id: 'issue-1' })
      expect(store.issues[0]).toMatchObject(ISSUE_FIXTURE)
    })

    it('updates an existing issue in state when the server answers', async () => {
      const stale = { ...ISSUE_FIXTURE, severity: 'low' }
      const fresh = { ...ISSUE_FIXTURE, severity: 'high' }
      await db.healthIssues.put(stale)
      api.get.mockResolvedValue({ data: fresh })

      const store = useHealthIssuesStore()
      const first = await store.fetchOne('issue-1')
      // The phone's copy is shown at once ...
      expect(first.severity).toBe('low')
      // ... and the server's follows quietly
      await vi.waitFor(() => expect(store.getById('issue-1').severity).toBe('high'))
    })

    it('after a reload without signal opens the issue from the phone', async () => {
      connection.value = 'offline'
      await db.healthIssues.put({ ...ISSUE_FIXTURE, tag_number: undefined })

      const store = useHealthIssuesStore()
      const result = await store.fetchOne('issue-1')

      expect(result.id).toBe('issue-1')
      // names a pull does not carry come from the phone's animals
      expect(result.tag_number).toBe('T-001')
      expect(api.get).not.toHaveBeenCalled()
    })

    it('rejects with NotOnPhoneError when the phone has no copy and nothing answers', async () => {
      api.get.mockRejectedValue(Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }))

      const store = useHealthIssuesStore()
      await expect(store.fetchOne('missing-id')).rejects.toBeInstanceOf(NotOnPhoneError)
    })

    it('a refusal (404) from the server is an error, not "not on this phone"', async () => {
      api.get.mockRejectedValue(
        Object.assign(new Error('nope'), { response: { status: 404, data: { error: 'gone' } } })
      )

      const store = useHealthIssuesStore()
      await expect(store.fetchOne('missing-id')).rejects.not.toBeInstanceOf(NotOnPhoneError)
      expect(store.error).toBe('gone')
    })
  })

  // ─── fetchAll ─────────────────────────────────────────────────────────────

  describe('fetchAll', () => {
    it('fetches paginated issues into allIssues', async () => {
      const issues = [ISSUE_FIXTURE]
      api.get.mockResolvedValue({ data: issues, headers: { 'x-total-count': '1' } })

      const store = useHealthIssuesStore()
      await store.fetchAll({ page: 1, limit: 20 })

      await vi.waitFor(() => expect(store.allIssuesTotal).toBe(1))
      expect(store.allIssues).toEqual(issues)
    })

    it('sets loadingAll during fetch', async () => {
      let resolveRequest
      api.get.mockReturnValue(
        new Promise((resolve) => {
          resolveRequest = () => resolve({ data: [], headers: { 'x-total-count': '0' } })
        })
      )

      // An unfinished first download: the server is waited for
      await db.syncMeta.clear()
      const store = useHealthIssuesStore()
      const p = store.fetchAll()
      expect(store.loadingAll).toBe(true)

      await vi.waitFor(() => expect(api.get).toHaveBeenCalled())
      resolveRequest()
      await p
      expect(store.loadingAll).toBe(false)
    })
  })

  // ─── create ───────────────────────────────────────────────────────────────

  describe('create', () => {
    it('posts to /health-issues and prepends to issues', async () => {
      const created = { ...ISSUE_FIXTURE, id: 'created-1' }
      api.post.mockResolvedValue({ data: created })

      const store = useHealthIssuesStore()
      const result = await store.create({
        animal_id: 'cow-1',
        issue_types: ['mastitis'],
        observed_at: '2026-01-01T00:00:00Z',
      })

      expect(api.post).toHaveBeenCalledWith('/health-issues', expect.any(Object), WRITE_CONFIG)
      expect(store.issues[0]).toEqual(created)
      expect(result).toEqual(created)
    })
  })

  // ─── updateStatus ─────────────────────────────────────────────────────────

  describe('updateStatus', () => {
    it('patches status and updates the issue in state', async () => {
      const updated = { ...ISSUE_FIXTURE, status: 'resolved' }
      api.patch.mockResolvedValue({ data: updated })

      const store = useHealthIssuesStore()
      store.issues = [ISSUE_FIXTURE]

      const result = await store.updateStatus('issue-1', 'resolved')

      expect(api.patch).toHaveBeenCalledWith(
        '/health-issues/issue-1/status',
        {
          status: 'resolved',
        },
        WRITE_CONFIG
      )
      expect(store.issues[0].status).toBe('resolved')
      expect(result).toEqual(updated)
    })
  })

  // ─── remove ───────────────────────────────────────────────────────────────

  describe('remove', () => {
    it('deletes the issue and removes it from state', async () => {
      api.delete.mockResolvedValue({})

      const store = useHealthIssuesStore()
      store.issues = [ISSUE_FIXTURE, { ...ISSUE_FIXTURE, id: 'issue-2' }]

      await store.remove('issue-1')

      expect(api.delete).toHaveBeenCalledWith('/health-issues/issue-1', WRITE_CONFIG)
      expect(store.issues).toHaveLength(1)
      expect(store.issues[0].id).toBe('issue-2')
    })
  })

  // ─── Phase 28: edit + delete takes the treatments ─────────────────────────────

  describe('update (edit)', () => {
    it('sends the changed fields to PATCH /health-issues/:id and shows the answer', async () => {
      await db.healthIssues.put({ ...ISSUE_FIXTURE, updated_at: '2026-11-01T00:00:00.000Z' })
      api.patch.mockResolvedValue({ data: { ...ISSUE_FIXTURE, severity: 'high' } })
      const store = useHealthIssuesStore()
      store.issues = [ISSUE_FIXTURE]

      const shown = await store.update('issue-1', { severity: 'high' })

      expect(api.patch).toHaveBeenCalledWith(
        '/health-issues/issue-1',
        { severity: 'high' },
        WRITE_CONFIG
      )
      expect(shown.severity).toBe('high')
      expect(store.getById('issue-1').severity).toBe('high')
      expect((await db.healthIssues.get('issue-1')).severity).toBe('high')
    })

    it('without signal the edit is queued and the device copy changes at once', async () => {
      connection.value = 'offline'
      await db.healthIssues.put({ ...ISSUE_FIXTURE, updated_at: '2026-11-01T00:00:00.000Z' })
      const store = useHealthIssuesStore()
      store.issues = [ISSUE_FIXTURE]

      await store.update('issue-1', { description: 'Worse', issue_types: ['mastitis', 'lameness'] })

      expect(api.patch).not.toHaveBeenCalled()
      const queued = await db.syncQueue.where('entityType').equals('healthIssues').toArray()
      expect(queued).toHaveLength(1)
      expect(queued[0]).toMatchObject({
        action: 'update',
        id: 'issue-1',
        data: { description: 'Worse', issue_types: ['mastitis', 'lameness'] },
        baseUpdatedAt: '2026-11-01T00:00:00.000Z',
      })
      expect((await db.healthIssues.get('issue-1')).description).toBe('Worse')
      expect(store.getById('issue-1').tag_number).toBe('T-001')
    })
  })

  describe('remove takes the treatments', () => {
    it('drops the linked treatments from the device, and queued ones from the queue', async () => {
      const { useTreatmentsStore } = await import('../stores/treatments')
      await db.healthIssues.put({ ...ISSUE_FIXTURE })
      await db.treatments.bulkPut([
        { id: 't-sent', animal_id: 'cow-1', health_issue_id: 'issue-1' },
        { id: 't-queued', animal_id: 'cow-1', health_issue_id: 'issue-1' },
        { id: 't-other', animal_id: 'cow-1', health_issue_id: 'issue-2' },
      ])
      // A treatment logged without signal and not yet sent
      await db.syncQueue.add({
        id: 't-queued',
        entityType: 'treatments',
        action: 'create',
        data: { id: 't-queued', animal_id: 'cow-1', health_issue_id: 'issue-1' },
        createdAt: new Date().toISOString(),
        attempts: 0,
      })
      api.delete.mockResolvedValue({})
      const treatments = useTreatmentsStore()
      treatments.treatments = [{ id: 't-sent', animal_id: 'cow-1', health_issue_id: 'issue-1' }]
      const store = useHealthIssuesStore()
      store.issues = [ISSUE_FIXTURE]

      await store.remove('issue-1')

      expect(api.delete).toHaveBeenCalledWith('/health-issues/issue-1', WRITE_CONFIG)
      expect((await db.treatments.toArray()).map((t) => t.id)).toEqual(['t-other'])
      expect(treatments.treatments).toEqual([])
      expect(await db.syncQueue.where('entityType').equals('treatments').toArray()).toEqual([])
    })

    it('a refused delete keeps the issue and its treatments', async () => {
      await db.treatments.put({ id: 't-1', animal_id: 'cow-1', health_issue_id: 'issue-1' })
      api.delete.mockRejectedValue(Object.assign(new Error('No'), { response: { status: 403 } }))
      const store = useHealthIssuesStore()
      store.issues = [ISSUE_FIXTURE]

      await expect(store.remove('issue-1')).rejects.toThrow()

      expect(store.getById('issue-1')).toBeTruthy()
      expect(await db.treatments.get('t-1')).toBeTruthy()
    })
  })

  // ─── getAnimalIssues / getById ────────────────────────────────────────────────

  describe('getAnimalIssues', () => {
    it('returns issues filtered by animal_id', () => {
      const store = useHealthIssuesStore()
      store.issues = [
        { ...ISSUE_FIXTURE, id: 'i1', animal_id: 'cow-1' },
        { ...ISSUE_FIXTURE, id: 'i2', animal_id: 'cow-2' },
        { ...ISSUE_FIXTURE, id: 'i3', animal_id: 'cow-1' },
      ]
      expect(store.getAnimalIssues('cow-1')).toHaveLength(2)
      expect(store.getAnimalIssues('cow-2')).toHaveLength(1)
    })
  })

  describe('getById', () => {
    it('returns the issue with matching id', () => {
      const store = useHealthIssuesStore()
      store.issues = [ISSUE_FIXTURE]
      expect(store.getById('issue-1')).toEqual(ISSUE_FIXTURE)
    })

    it('returns null when not found', () => {
      const store = useHealthIssuesStore()
      expect(store.getById('nope')).toBeNull()
    })
  })

  // ─── Comments ─────────────────────────────────────────────────────────────

  describe('fetchComments', () => {
    it('fetches and stores comments by issue id', async () => {
      const comments = [{ id: 'c1', comment: 'Hello', author_name: 'Admin' }]
      api.get.mockResolvedValue({ data: comments })

      const store = useHealthIssuesStore()
      const result = await store.fetchComments('issue-1')

      expect(api.get).toHaveBeenCalledWith('/health-issues/issue-1/comments', READ_CONFIG)
      expect(store.getComments('issue-1')).toEqual(comments)
      expect(result).toEqual(comments)
      expect(store.commentsOffline['issue-1']).toBe(false)
    })

    it('without signal asks nothing and marks the comments as needing signal', async () => {
      connection.value = 'weak'
      const store = useHealthIssuesStore()

      expect(await store.fetchComments('issue-1')).toEqual([])
      expect(api.get).not.toHaveBeenCalled()
      expect(store.commentsOffline['issue-1']).toBe(true)
    })

    it('a request with no answer marks them as needing signal, not as an error', async () => {
      api.get.mockRejectedValue(Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }))
      const store = useHealthIssuesStore()

      await store.fetchComments('issue-1')
      expect(store.commentsOffline['issue-1']).toBe(true)
      expect(store.error).toBeNull()
    })
  })

  describe('addComment', () => {
    it('posts a comment and appends it to the list', async () => {
      const newComment = { id: 'c2', comment: 'New note', author_name: 'Admin' }
      api.post.mockResolvedValue({ data: newComment })

      const store = useHealthIssuesStore()
      store.comments = { 'issue-1': [{ id: 'c1', comment: 'Old', author_name: 'Admin' }] }

      await store.addComment('issue-1', 'New note')

      expect(api.post).toHaveBeenCalledWith('/health-issues/issue-1/comments', {
        comment: 'New note',
      })
      expect(store.getComments('issue-1')).toHaveLength(2)
      expect(store.getComments('issue-1')[1]).toEqual(newComment)
    })
  })

  describe('removeComment', () => {
    it('deletes a comment and removes it from the list', async () => {
      api.delete.mockResolvedValue({})

      const store = useHealthIssuesStore()
      store.comments = {
        'issue-1': [
          { id: 'c1', comment: 'Keep' },
          { id: 'c2', comment: 'Remove' },
        ],
      }

      await store.removeComment('issue-1', 'c2')

      expect(api.delete).toHaveBeenCalledWith('/health-issues/issue-1/comments/c2')
      expect(store.getComments('issue-1')).toHaveLength(1)
      expect(store.getComments('issue-1')[0].id).toBe('c1')
    })
  })

  describe('getComments', () => {
    it('returns an empty array when no comments are cached', () => {
      const store = useHealthIssuesStore()
      expect(store.getComments('unknown-issue')).toEqual([])
    })
  })
})
