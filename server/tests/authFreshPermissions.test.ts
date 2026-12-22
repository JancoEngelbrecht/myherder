// Phase 27: role and permissions come from the user row on every request, so an
// admin's change applies at once; the app is told to renew its login when they differ.
const { randomUUID } = require('crypto')
const request = require('supertest')
const app = require('../app')
const db = require('../config/database')
const { seedUsers, tokenForFarm, DEFAULT_FARM_ID } = require('./helpers/setup')
const { superAdminToken, SUPER_ADMIN_ID } = require('./helpers/tokens')

const HEADER = 'x-session-refresh'

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

/** A worker whose row has `rowPermissions`, and a token that says `tokenPermissions`. */
async function worker(rowPermissions: unknown, tokenPermissions: string[]) {
  const id = randomUUID()
  const username = `fresh_${id.slice(0, 8)}`
  await db('users').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    username,
    full_name: 'Fresh Worker',
    role: 'worker',
    permissions:
      typeof rowPermissions === 'string' ? rowPermissions : JSON.stringify(rowPermissions),
    language: 'en',
    is_active: true,
    failed_attempts: 0,
  })
  const token = tokenForFarm(DEFAULT_FARM_ID, id, {
    role: 'worker',
    permissions: tokenPermissions,
    username,
  })
  return { id, token }
}

async function createAnimal() {
  const id = randomUUID()
  await db('animals').insert({
    id,
    farm_id: DEFAULT_FARM_ID,
    tag_number: `FP-${id.slice(0, 8)}`,
    sex: 'female',
    status: 'active',
    life_phase_override: 'cow',
  })
  return id
}

const postMilk = async (token: string) =>
  request(app)
    .post('/api/milk-records')
    .set('Authorization', token)
    .send({
      animal_id: await createAnimal(),
      session: 'morning',
      litres: 10,
      recording_date: new Date().toISOString().slice(0, 10),
    })

describe('permissions follow the user row', () => {
  it('a removed permission is refused at once, and the app is told to renew', async () => {
    const { token } = await worker([], ['can_record_milk'])
    const res = await postMilk(token)
    expect(res.status).toBe(403)
    expect(res.headers[HEADER]).toBe('1')
  })

  it('a granted permission works at once, with the renew header', async () => {
    const { token } = await worker(['can_record_milk'], [])
    const res = await postMilk(token)
    expect(res.status).toBe(201)
    expect(res.headers[HEADER]).toBe('1')
  })

  it('worker made admin in the row reaches an admin-only route', async () => {
    const { id, token } = await worker([], [])
    expect((await request(app).get('/api/users').set('Authorization', token)).status).toBe(403)
    await db('users').where({ id }).update({ role: 'admin' })
    const res = await request(app).get('/api/users').set('Authorization', token)
    expect(res.status).toBe(200)
    expect(res.headers[HEADER]).toBe('1')
  })

  it('unchanged permissions (any order) send no header', async () => {
    const { token } = await worker(
      ['can_log_issues', 'can_record_milk'],
      ['can_record_milk', 'can_log_issues']
    )
    const res = await postMilk(token)
    expect(res.status).toBe(201)
    expect(res.headers[HEADER]).toBeUndefined()
  })

  it('permissions that are not a list count as none', async () => {
    // (MariaDB refuses invalid JSON in the column; SQLite would also hit the parse guard)
    const { token } = await worker('{"can_record_milk":true}', ['can_record_milk'])
    const res = await postMilk(token)
    expect(res.status).toBe(403)
    expect(res.headers[HEADER]).toBe('1')
  })

  it('a super-admin token entered into a farm is left as it is', async () => {
    await db('users')
      .insert({
        id: SUPER_ADMIN_ID,
        farm_id: null,
        username: 'super_admin',
        full_name: 'Super Admin',
        role: 'super_admin',
        permissions: JSON.stringify([]),
        language: 'en',
        is_active: true,
        failed_attempts: 0,
      })
      .onConflict('id')
      .ignore()
    const token = tokenForFarm(DEFAULT_FARM_ID, SUPER_ADMIN_ID, {
      role: 'super_admin',
      permissions: [],
      username: 'super_admin',
    })
    const res = await request(app).get('/api/medications').set('Authorization', token)
    expect(res.status).toBe(200)
    expect(res.headers[HEADER]).toBeUndefined()
    const plain = await request(app).get('/api/farms').set('Authorization', superAdminToken())
    expect(plain.headers[HEADER]).toBeUndefined()
  })

  it('a sync push uses the current permissions', async () => {
    const { token } = await worker([], ['can_record_milk'])
    const res = await request(app)
      .post('/api/sync/push')
      .set('Authorization', token)
      .send({
        deviceId: randomUUID(),
        changes: [
          {
            entityType: 'milkRecords',
            action: 'create',
            id: randomUUID(),
            data: {
              animal_id: await createAnimal(),
              session: 'morning',
              litres: 8,
              recording_date: new Date().toISOString().slice(0, 10),
            },
          },
        ],
      })
    expect(res.headers[HEADER]).toBe('1')
    expect(res.body.results?.[0]?.status ?? 'refused').not.toBe('applied')
  })
})
