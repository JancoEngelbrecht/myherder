const request = require('supertest')
const { randomUUID } = require('crypto')
const app = require('../app')
const db = require('../config/database')
const jwt = require('jsonwebtoken')
const { jwtSecret } = require('../config/env')
const {
  ADMIN_ID,
  WORKER_ID,
  DEFAULT_FARM_ID,
  ADMIN_PASSWORD,
  WORKER_PIN,
  seedUsers,
} = require('./helpers/setup')

const FARM_CODE = 'TEST'
const DAY = 86400

function lifetime(token) {
  const { exp, iat } = jwt.decode(token)
  return exp - iat
}

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

// ─── Password login ────────────────────────────────────────────────────────────

describe('POST /api/auth/login', () => {
  it('returns 200 with token and user payload for valid credentials + farm_code', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ username: 'test_admin', password: ADMIN_PASSWORD, farm_code: FARM_CODE })

    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('token')
    expect(typeof res.body.token).toBe('string')
    expect(res.body.user.username).toBe('test_admin')
    expect(res.body.user.role).toBe('admin')
    expect(res.body.user.farm_id).toBe(DEFAULT_FARM_ID)
    expect(res.body.user.token_version).toBe(0)
    expect(res.body.user).not.toHaveProperty('password_hash')
  })

  it('returns 401 for wrong password', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ username: 'test_admin', password: 'wrong-password', farm_code: FARM_CODE })

    expect(res.status).toBe(401)
    expect(res.body.error).toBe('Invalid credentials')
  })

  it('returns 401 for unknown username', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ username: 'nobody', password: ADMIN_PASSWORD, farm_code: FARM_CODE })

    expect(res.status).toBe(401)
  })

  it('returns 401 for invalid farm code', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ username: 'test_admin', password: ADMIN_PASSWORD, farm_code: 'BADCODE' })

    expect(res.status).toBe(401)
    expect(res.body.error).toBe('Invalid farm code')
  })

  it('returns 401 when no farm_code and user is not super_admin', async () => {
    // Without farm_code, login only works for super_admin role
    const res = await request(app)
      .post('/api/auth/login')
      .send({ username: 'test_admin', password: ADMIN_PASSWORD })

    expect(res.status).toBe(401)
  })

  it('returns 400 when password is missing', async () => {
    const res = await request(app).post('/api/auth/login').send({ username: 'test_admin' })

    expect(res.status).toBe(400)
  })

  it('returns 400 when both fields are missing', async () => {
    const res = await request(app).post('/api/auth/login').send({})
    expect(res.status).toBe(400)
  })
})

// ─── PIN login ─────────────────────────────────────────────────────────────────

describe('POST /api/auth/login-pin', () => {
  beforeEach(async () => {
    await db('users').where({ id: WORKER_ID }).update({ failed_attempts: 0, locked_until: null })
  })

  it('returns 200 with token and user payload for valid PIN + farm_code', async () => {
    const res = await request(app)
      .post('/api/auth/login-pin')
      .send({ username: 'test_worker', pin: WORKER_PIN, farm_code: FARM_CODE })

    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('token')
    expect(res.body.user.username).toBe('test_worker')
    expect(res.body.user.role).toBe('worker')
    expect(res.body.user.farm_id).toBe(DEFAULT_FARM_ID)
    expect(res.body.user).not.toHaveProperty('pin_hash')
  })

  it('returns 400 when farm_code is missing (PIN requires farm_code)', async () => {
    const res = await request(app)
      .post('/api/auth/login-pin')
      .send({ username: 'test_worker', pin: WORKER_PIN })

    expect(res.status).toBe(400)
  })

  it('returns 401 for wrong PIN', async () => {
    const res = await request(app)
      .post('/api/auth/login-pin')
      .send({ username: 'test_worker', pin: '9999', farm_code: FARM_CODE })

    expect(res.status).toBe(401)
    expect(res.body.error).toBe('Invalid credentials')
  })

  it('returns 401 for unknown username', async () => {
    const res = await request(app)
      .post('/api/auth/login-pin')
      .send({ username: 'nobody', pin: WORKER_PIN, farm_code: FARM_CODE })

    expect(res.status).toBe(401)
  })

  it('returns 400 when PIN is missing', async () => {
    const res = await request(app)
      .post('/api/auth/login-pin')
      .send({ username: 'test_worker', farm_code: FARM_CODE })

    expect(res.status).toBe(400)
  })

  it('locks the account after reaching the failed-attempt threshold', async () => {
    for (let i = 0; i < 5; i++) {
      await request(app)
        .post('/api/auth/login-pin')
        .send({ username: 'test_worker', pin: '0000', farm_code: FARM_CODE })
    }

    const user = await db('users').where({ id: WORKER_ID }).first()
    expect(user.failed_attempts).toBeGreaterThanOrEqual(5)
    expect(user.locked_until).not.toBeNull()
  })

  it('returns 423 while account is locked', async () => {
    await db('users')
      .where({ id: WORKER_ID })
      .update({ locked_until: new Date(Date.now() + 60_000).toISOString() })

    const res = await request(app)
      .post('/api/auth/login-pin')
      .send({ username: 'test_worker', pin: WORKER_PIN, farm_code: FARM_CODE })

    expect(res.status).toBe(423)
  })
})

// ─── Password login lockout ────────────────────────────────────────────────────

describe('POST /api/auth/login lockout', () => {
  beforeEach(async () => {
    await db('users').where({ id: ADMIN_ID }).update({ failed_attempts: 0, locked_until: null })
  })

  it('locks admin account after reaching the failed-attempt threshold', async () => {
    for (let i = 0; i < 5; i++) {
      await request(app)
        .post('/api/auth/login')
        .send({ username: 'test_admin', password: 'wrong-password', farm_code: FARM_CODE })
    }

    const user = await db('users').where({ id: ADMIN_ID }).first()
    expect(user.failed_attempts).toBeGreaterThanOrEqual(5)
    expect(user.locked_until).not.toBeNull()
  })

  it('returns 423 while admin account is locked', async () => {
    await db('users')
      .where({ id: ADMIN_ID })
      .update({ locked_until: new Date(Date.now() + 60_000).toISOString() })

    const res = await request(app)
      .post('/api/auth/login')
      .send({ username: 'test_admin', password: ADMIN_PASSWORD, farm_code: FARM_CODE })

    expect(res.status).toBe(423)
    expect(res.body.error).toBe('Account temporarily locked')
  })

  it('clears lockout state on successful login', async () => {
    await db('users').where({ id: ADMIN_ID }).update({ failed_attempts: 3, locked_until: null })

    const res = await request(app)
      .post('/api/auth/login')
      .send({ username: 'test_admin', password: ADMIN_PASSWORD, farm_code: FARM_CODE })

    expect(res.status).toBe(200)
    const user = await db('users').where({ id: ADMIN_ID }).first()
    expect(user.failed_attempts).toBe(0)
    expect(user.locked_until).toBeNull()
  })
})

// ─── Token version check ────────────────────────────────────────────────────

describe('Token version', () => {
  it('includes token_version in JWT payload', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ username: 'test_admin', password: ADMIN_PASSWORD, farm_code: FARM_CODE })

    expect(res.status).toBe(200)
    const decoded = jwt.verify(res.body.token, jwtSecret)
    expect(decoded.token_version).toBe(0)
  })

  it('rejects token when token_version is bumped', async () => {
    // Login to get a token with token_version=0
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'test_admin', password: ADMIN_PASSWORD, farm_code: FARM_CODE })

    const token = loginRes.body.token

    // Bump the token_version in DB
    await db('users').where({ id: ADMIN_ID }).update({ token_version: 1 })

    // Try to use the old token — should be rejected
    const res = await request(app).get('/api/animals').set('Authorization', `Bearer ${token}`)

    expect(res.status).toBe(401)
    expect(res.body.error).toBe('Token revoked')

    // Reset for other tests
    await db('users').where({ id: ADMIN_ID }).update({ token_version: 0 })
  })

  it('rejects refresh when token_version is bumped', async () => {
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'test_admin', password: ADMIN_PASSWORD, farm_code: FARM_CODE })

    await db('users').where({ id: ADMIN_ID }).update({ token_version: 1 })

    const res = await request(app)
      .post('/api/auth/refresh')
      .set('Authorization', `Bearer ${loginRes.body.token}`)

    expect(res.status).toBe(401)
    expect(res.body.error).toBe('Token revoked')

    await db('users').where({ id: ADMIN_ID }).update({ token_version: 0 })
  })
})

// ─── Temp token security ──────────────────────────────────────────────────

describe('Temp token security', () => {
  it('rejects temp tokens on regular endpoints', async () => {
    const tempToken = jwt.sign({ id: ADMIN_ID, role: 'super_admin', type: 'temp' }, jwtSecret, {
      expiresIn: '10m',
    })

    const res = await request(app).get('/api/animals').set('Authorization', `Bearer ${tempToken}`)

    expect(res.status).toBe(401)
    expect(res.body.error).toBe('Temporary token not valid for this endpoint')
  })

  it('rejects temp tokens on refresh', async () => {
    const tempToken = jwt.sign({ id: ADMIN_ID, role: 'super_admin', type: 'temp' }, jwtSecret, {
      expiresIn: '10m',
    })

    const res = await request(app)
      .post('/api/auth/refresh')
      .set('Authorization', `Bearer ${tempToken}`)

    expect(res.status).toBe(401)
    expect(res.body.error).toBe('Temporary tokens cannot be refreshed')
  })
})

// ─── Auth middleware ───────────────────────────────────────────────────────────

describe('Auth middleware', () => {
  it('returns 401 when Authorization header is absent', async () => {
    const res = await request(app).get('/api/animals')
    expect(res.status).toBe(401)
  })

  it('returns 401 for a malformed token', async () => {
    const res = await request(app)
      .get('/api/animals')
      .set('Authorization', 'Bearer not.a.valid.token')
    expect(res.status).toBe(401)
  })
})

// ─── Farm switcher ─────────────────────────────────────────────────────────────

describe('GET /api/auth/my-farms', () => {
  let groupId

  beforeAll(async () => {
    // Place DEFAULT_FARM_ID in a farm group so my-farms returns results
    groupId = randomUUID()
    await db('farm_groups').insert({
      id: groupId,
      name: 'My Farms Test Group',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    await db('farm_group_members').insert({
      id: randomUUID(),
      farm_group_id: groupId,
      farm_id: DEFAULT_FARM_ID,
      added_at: new Date().toISOString(),
    })
  })

  afterAll(async () => {
    await db('farm_group_members').where({ farm_group_id: groupId }).del()
    await db('farm_groups').where({ id: groupId }).del()
  })

  it('returns the list of active farms for the authenticated user', async () => {
    // The admin user (test_admin) is assigned to DEFAULT_FARM_ID
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'test_admin', password: ADMIN_PASSWORD, farm_code: FARM_CODE })

    expect(loginRes.status).toBe(200)
    const token = loginRes.body.token

    const res = await request(app).get('/api/auth/my-farms').set('Authorization', `Bearer ${token}`)

    expect(res.status).toBe(200)
    expect(Array.isArray(res.body)).toBe(true)
    expect(res.body.length).toBeGreaterThanOrEqual(1)
    expect(res.body[0]).toHaveProperty('id')
    expect(res.body[0]).toHaveProperty('name')
    expect(res.body[0]).toHaveProperty('code')
    expect(res.body[0]).toHaveProperty('species')
  })

  it('includes species info when farm_species row exists', async () => {
    const cattle = await db('species').where({ code: 'cattle' }).first()
    // Ensure the test farm has a farm_species row
    await db('farm_species')
      .insert({ farm_id: DEFAULT_FARM_ID, species_id: cattle.id })
      .onConflict(['farm_id'])
      .ignore()

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'test_admin', password: ADMIN_PASSWORD, farm_code: FARM_CODE })
    const token = loginRes.body.token

    const res = await request(app).get('/api/auth/my-farms').set('Authorization', `Bearer ${token}`)

    expect(res.status).toBe(200)
    const farm = res.body.find((f) => f.id === DEFAULT_FARM_ID)
    expect(farm).toBeDefined()
    expect(farm.species).toBeDefined()
    expect(farm.species.code).toBe('cattle')

    // Clean up
    await db('farm_species').where({ farm_id: DEFAULT_FARM_ID, species_id: cattle.id }).del()
  })

  it('returns empty array when farm is not in any group', async () => {
    const { seedFarm, seedFarmUser } = require('./helpers/setup')
    const ungroupedFarmId = await seedFarm(db, 'UNGROUPED', 'Ungrouped Farm')
    await seedFarmUser(db, ungroupedFarmId, {
      username: 'ungrouped_user',
      password: ADMIN_PASSWORD,
    })

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'ungrouped_user', password: ADMIN_PASSWORD, farm_code: 'UNGROUPED' })
    const token = loginRes.body.token

    const res = await request(app).get('/api/auth/my-farms').set('Authorization', `Bearer ${token}`)

    expect(res.status).toBe(200)
    expect(res.body).toEqual([])
  })

  it('returns 401 without authentication', async () => {
    const res = await request(app).get('/api/auth/my-farms')
    expect(res.status).toBe(401)
  })
})

describe('POST /api/auth/switch-farm/:farmId', () => {
  let switchGroupId
  let secondFarmId

  beforeAll(async () => {
    const { seedFarm, seedFarmUser } = require('./helpers/setup')

    // Create a second farm with test_admin username
    secondFarmId = await seedFarm(db, 'SWFARM2', 'Switch Farm 2')
    await seedFarmUser(db, secondFarmId, { username: 'test_admin', password: ADMIN_PASSWORD })

    // Place DEFAULT_FARM_ID and secondFarmId in the same group
    switchGroupId = randomUUID()
    await db('farm_groups').insert({
      id: switchGroupId,
      name: 'Switch Test Group',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    await db('farm_group_members').insert([
      {
        id: randomUUID(),
        farm_group_id: switchGroupId,
        farm_id: DEFAULT_FARM_ID,
        added_at: new Date().toISOString(),
      },
      {
        id: randomUUID(),
        farm_group_id: switchGroupId,
        farm_id: secondFarmId,
        added_at: new Date().toISOString(),
      },
    ])
  })

  afterAll(async () => {
    await db('farm_group_members').where({ farm_group_id: switchGroupId }).del()
    await db('farm_groups').where({ id: switchGroupId }).del()
    await db('audit_log').where({ farm_id: secondFarmId }).del()
    await db('users').where({ farm_id: secondFarmId }).del()
    await db('farms').where({ id: secondFarmId }).del()
  })

  it('issues a new scoped JWT when user switches to a farm in the same group', async () => {
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'test_admin', password: ADMIN_PASSWORD, farm_code: FARM_CODE })
    const token = loginRes.body.token

    const res = await request(app)
      .post(`/api/auth/switch-farm/${secondFarmId}`)
      .set('Authorization', `Bearer ${token}`)

    expect(res.status).toBe(200)
    expect(res.body.token).toBeDefined()
    expect(typeof res.body.token).toBe('string')
    expect(res.body.user.farm_id).toBe(secondFarmId)
    expect(res.body.farm.id).toBe(secondFarmId)
  })

  it('returns decoded JWT with correct farm_id after switch', async () => {
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'test_admin', password: ADMIN_PASSWORD, farm_code: FARM_CODE })
    const token = loginRes.body.token

    const switchRes = await request(app)
      .post(`/api/auth/switch-farm/${secondFarmId}`)
      .set('Authorization', `Bearer ${token}`)

    const decoded = jwt.verify(switchRes.body.token, jwtSecret)
    expect(decoded.farm_id).toBe(secondFarmId)
    expect(decoded.username).toBe('test_admin')
  })

  it('returns 403 when target farm is not in the same group', async () => {
    const { seedFarm } = require('./helpers/setup')
    const outsideFarmId = await seedFarm(db, 'OUTSIDE', 'Outside Farm')

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'test_admin', password: ADMIN_PASSWORD, farm_code: FARM_CODE })
    const token = loginRes.body.token

    const res = await request(app)
      .post(`/api/auth/switch-farm/${outsideFarmId}`)
      .set('Authorization', `Bearer ${token}`)

    expect(res.status).toBe(403)
    expect(res.body.error).toMatch(/not in the same group/i)

    // Clean up
    await db('farms').where({ id: outsideFarmId }).del()
  })

  it('returns 403 when target farm does not exist', async () => {
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'test_admin', password: ADMIN_PASSWORD, farm_code: FARM_CODE })
    const token = loginRes.body.token

    const nonExistentFarmId = '00000000-dead-4000-beef-000000000000'
    const res = await request(app)
      .post(`/api/auth/switch-farm/${nonExistentFarmId}`)
      .set('Authorization', `Bearer ${token}`)

    expect(res.status).toBe(403)
    expect(res.body.error).toMatch(/not in the same group/i)
  })

  it('returns 404 when target farm exists in group but is inactive', async () => {
    const { seedFarm, seedFarmUser } = require('./helpers/setup')

    // Create a farm in the same group as DEFAULT_FARM_ID, with test_admin account
    const inactiveFarmId = await seedFarm(db, 'SWTEST', 'Switch Test Farm')
    await seedFarmUser(db, inactiveFarmId, { username: 'test_admin', password: ADMIN_PASSWORD })

    // Put it in the same group as DEFAULT_FARM_ID
    await db('farm_group_members').insert({
      id: randomUUID(),
      farm_group_id: switchGroupId,
      farm_id: inactiveFarmId,
      added_at: new Date().toISOString(),
    })

    // Deactivate that farm
    await db('farms').where({ id: inactiveFarmId }).update({ is_active: false })

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'test_admin', password: ADMIN_PASSWORD, farm_code: FARM_CODE })
    const token = loginRes.body.token

    const res = await request(app)
      .post(`/api/auth/switch-farm/${inactiveFarmId}`)
      .set('Authorization', `Bearer ${token}`)

    expect(res.status).toBe(404)
    expect(res.body.error).toMatch(/not found or inactive/i)

    // Clean up
    await db('farm_group_members').where({ farm_id: inactiveFarmId }).del()
    await db('users').where({ farm_id: inactiveFarmId }).del()
    await db('farms').where({ id: inactiveFarmId }).del()
  })

  it('preserves remember_me (90d) when switching farms with a remember token', async () => {
    const loginRes = await request(app).post('/api/auth/login').send({
      username: 'test_admin',
      password: ADMIN_PASSWORD,
      farm_code: FARM_CODE,
      remember_me: true,
    })

    const res = await request(app)
      .post(`/api/auth/switch-farm/${secondFarmId}`)
      .set('Authorization', `Bearer ${loginRes.body.token}`)

    expect(res.status).toBe(200)
    expect(lifetime(res.body.token)).toBe(90 * DAY)
    expect(jwt.decode(res.body.token).remember_me).toBe(true)
  })

  it('uses the default expiry when switching farms with a non-remember token', async () => {
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'test_admin', password: ADMIN_PASSWORD, farm_code: FARM_CODE })

    const res = await request(app)
      .post(`/api/auth/switch-farm/${secondFarmId}`)
      .set('Authorization', `Bearer ${loginRes.body.token}`)

    expect(lifetime(res.body.token)).toBe(DAY)
    expect(jwt.decode(res.body.token).remember_me).toBe(false)
  })

  it('returns 401 without authentication', async () => {
    const res = await request(app).post(`/api/auth/switch-farm/${DEFAULT_FARM_ID}`)
    expect(res.status).toBe(401)
  })
})

// ─── Remember me ───────────────────────────────────────────────────────────────

describe('remember_me login', () => {
  beforeEach(async () => {
    await db('users')
      .whereIn('id', [ADMIN_ID, WORKER_ID])
      .update({ failed_attempts: 0, locked_until: null, token_version: 0 })
  })

  const adminLogin = (extra = {}) =>
    request(app)
      .post('/api/auth/login')
      .send({ username: 'test_admin', password: ADMIN_PASSWORD, farm_code: FARM_CODE, ...extra })

  const pinLogin = (extra = {}) =>
    request(app)
      .post('/api/auth/login-pin')
      .send({ username: 'test_worker', pin: WORKER_PIN, farm_code: FARM_CODE, ...extra })

  it('/login with remember_me issues a 90d token flagged remember_me', async () => {
    const res = await adminLogin({ remember_me: true })
    expect(res.status).toBe(200)
    expect(lifetime(res.body.token)).toBe(90 * DAY)
    expect(jwt.decode(res.body.token).remember_me).toBe(true)
  })

  it('/login without remember_me keeps the 24h expiry', async () => {
    const res = await adminLogin()
    expect(lifetime(res.body.token)).toBe(DAY)
    expect(jwt.decode(res.body.token).remember_me).toBe(false)
  })

  it('/login-pin with remember_me issues a 90d token', async () => {
    const res = await pinLogin({ remember_me: true })
    expect(res.status).toBe(200)
    expect(lifetime(res.body.token)).toBe(90 * DAY)
    expect(jwt.decode(res.body.token).remember_me).toBe(true)
  })

  it('/login-pin without remember_me keeps the 7d expiry', async () => {
    const res = await pinLogin()
    expect(lifetime(res.body.token)).toBe(7 * DAY)
    expect(jwt.decode(res.body.token).remember_me).toBe(false)
  })

  it('rejects a non-boolean remember_me with 400 on both login routes', async () => {
    expect((await adminLogin({ remember_me: 'yes' })).status).toBe(400)
    expect((await pinLogin({ remember_me: 'yes' })).status).toBe(400)
  })

  it('/refresh preserves remember_me and the 90d lifetime', async () => {
    const login = await adminLogin({ remember_me: true })
    const res = await request(app)
      .post('/api/auth/refresh')
      .set('Authorization', `Bearer ${login.body.token}`)

    expect(res.status).toBe(200)
    expect(lifetime(res.body.token)).toBe(90 * DAY)
    const decoded = jwt.decode(res.body.token)
    expect(decoded.remember_me).toBe(true)
    expect(decoded.login_type).toBe('password')
  })

  it('/refresh of a legacy token without remember_me uses the default expiry', async () => {
    const login = await adminLogin()
    const legacy = { ...jwt.decode(login.body.token) }
    for (const key of ['exp', 'iat', 'remember_me']) delete legacy[key]
    const legacyToken = jwt.sign(legacy, jwtSecret, { expiresIn: '1h' })

    const res = await request(app)
      .post('/api/auth/refresh')
      .set('Authorization', `Bearer ${legacyToken}`)

    expect(res.status).toBe(200)
    expect(lifetime(res.body.token)).toBe(DAY)
    expect(jwt.decode(res.body.token).remember_me).toBe(false)
  })

  it('/refresh of a remember token is still rejected after token_version is bumped', async () => {
    const login = await adminLogin({ remember_me: true })
    await db('users').where({ id: ADMIN_ID }).update({ token_version: 1 })

    const res = await request(app)
      .post('/api/auth/refresh')
      .set('Authorization', `Bearer ${login.body.token}`)

    expect(res.status).toBe(401)
    expect(res.body.error).toBe('Token revoked')
  })
})

// ─── Rate limiting ─────────────────────────────────────────────────────────────

describe('login rate limiter', () => {
  it('/login and /login-pin share one attempt counter', async () => {
    const express = require('express')
    const LIMIT = 3
    const originalMax = process.env.LOGIN_RATE_LIMIT_MAX
    const originalWindow = process.env.LOGIN_RATE_LIMIT_WINDOW
    let isolatedDb

    try {
      process.env.LOGIN_RATE_LIMIT_MAX = String(LIMIT)
      process.env.LOGIN_RATE_LIMIT_WINDOW = '60000'

      let isolatedApp
      jest.isolateModules(() => {
        isolatedDb = require('../config/database')
        isolatedApp = express().use(express.json()).use('/api/auth', require('../routes/auth'))
      })

      // Empty bodies fail validation (400) before touching the DB, but still count toward the limit
      const first = await request(isolatedApp).post('/api/auth/login').send({})
      const second = await request(isolatedApp).post('/api/auth/login-pin').send({})
      const third = await request(isolatedApp).post('/api/auth/login').send({})
      const fourth = await request(isolatedApp).post('/api/auth/login-pin').send({})

      expect([first.status, second.status, third.status]).toEqual([400, 400, 400])
      expect(fourth.status).toBe(429)
    } finally {
      if (originalMax === undefined) delete process.env.LOGIN_RATE_LIMIT_MAX
      else process.env.LOGIN_RATE_LIMIT_MAX = originalMax
      if (originalWindow === undefined) delete process.env.LOGIN_RATE_LIMIT_WINDOW
      else process.env.LOGIN_RATE_LIMIT_WINDOW = originalWindow
      await isolatedDb?.destroy()
    }
  })
})
