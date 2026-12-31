const fs = require('fs')
const os = require('os')
const path = require('path')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const { readCommit, probe } = require('../routes/health')

beforeAll(async () => {
  await db.migrate.latest()
})

afterEach(() => {
  jest.restoreAllMocks()
})

afterAll(async () => {
  await db.destroy()
})

describe('GET /api/health', () => {
  it('answers without auth: database ok and the server commit', async () => {
    const res = await request(app).get('/api/health')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, db: true, commit: expect.any(String) })
  })

  it('answers 503 and nothing else when the database fails', async () => {
    jest.spyOn(probe, 'database').mockRejectedValue(new Error('connection refused'))
    const res = await request(app).get('/api/health')
    expect(res.status).toBe(503)
    expect(res.body).toEqual({ ok: false, db: false })
  })

  it('leaves /api/health-issues to its own route (auth required)', async () => {
    const res = await request(app).get('/api/health-issues')
    expect(res.status).toBe(401)
  })
})

describe('readCommit', () => {
  const tmp = (content) => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'health-')), 'build-info.json')
    if (content !== undefined) fs.writeFileSync(file, content)
    return file
  }

  it('reads the commit the deploy wrote', () => {
    expect(readCommit(tmp('{"commit":"abc123"}'))).toBe('abc123')
  })

  it('is "unknown" when the file is missing, broken or has no commit', () => {
    expect(readCommit(tmp())).toBe('unknown')
    expect(readCommit(tmp('not json'))).toBe('unknown')
    expect(readCommit(tmp('{"commit":""}'))).toBe('unknown')
  })
})
