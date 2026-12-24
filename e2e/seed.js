// Test data for the production stack: one farm, an admin, a PIN worker, ~150 animals,
// 30 days of milk up to yesterday, open issues, a cow on withdrawal, upcoming breeding
// events. Made through the app's own API (the write path, like a farmer would), except
// the 9000 milk rows of the past, which go straight into MariaDB.
// Today has no milk: every row of today comes from the test.
const path = require('path')
const crypto = require('crypto')
const { Secret, TOTP } = require(path.join(__dirname, '..', 'node_modules', 'otpauth'))
const { mustApi } = require('./http')
const { phoneDate } = require('./clock')
const { SUPER_PASSWORD } = require('./stack')

const FARM = { code: 'E2E', name: 'E2E Farm' }
const ADMIN = { username: 'admin', password: 'admin123', farm: FARM.code }
const WORKER = { username: 'sipho', pin: '1234', farm: FARM.code }
// Records milk and nothing else: may not see treatments, issues or breeding
const MILKER = { username: 'milla', pin: '4321', farm: FARM.code }
const COWS = 100 // in milk: C001-C100 (the last one is on milk withdrawal)
const DAY = 86_400_000

const tagRange = (prefix, n, width = 3) =>
  Array.from({ length: n }, (_, i) => `${prefix}${String(i + 1).padStart(width, '0')}`)

// The super admin needs 2FA; set it up the way a person would
async function superToken(base) {
  const first = await mustApi(base, '/api/auth/login', {
    method: 'POST',
    body: { username: 'super_admin', password: SUPER_PASSWORD },
  })
  const temp = first.json.temp_token
  const setup = await mustApi(base, '/api/auth/setup-2fa', { method: 'POST', token: temp })
  const totp = new TOTP({
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret: Secret.fromBase32(setup.json.secret),
  })
  const done = await mustApi(base, '/api/auth/confirm-2fa', {
    method: 'POST',
    token: temp,
    body: { code: totp.generate() },
  })
  return done.json.token
}

const login = async (base, { username, password, pin, farm }) =>
  (
    await mustApi(base, pin ? '/api/auth/login-pin' : '/api/auth/login', {
      method: 'POST',
      body: { username, ...(pin ? { pin } : { password }), farm_code: farm },
    })
  ).json.token

async function animals(base, token, defaults, tags) {
  const res = await mustApi(base, '/api/animals/batch', {
    method: 'POST',
    token,
    body: { defaults, tags },
  })
  return res.json.animals
}

async function milkHistory(db, { farmId, workerId, cows }) {
  const sessions = ['morning', 'late_morning', 'afternoon']
  const rows = []
  for (let back = 1; back <= 30; back++) {
    const date = phoneDate(-back)
    cows.forEach((cow, i) => {
      sessions.forEach((session, s) => {
        const litres = 8 + ((i * 7 + back * 3 + s * 5) % 14) + (s === 2 ? 0 : 4)
        const at = `${date} ${String([5, 9, 14][s]).padStart(2, '0')}:00:00`
        rows.push([crypto.randomUUID(), cow.id, workerId, session, litres, date, farmId, at, at])
      })
    })
  }
  const sql =
    'insert into milk_records (id, animal_id, recorded_by, session, litres, recording_date, farm_id, created_at, updated_at) values ?'
  for (let i = 0; i < rows.length; i += 1000) await db.rows(sql, [rows.slice(i, i + 1000)])
  return rows.length
}

/** Returns what the checks need to know about the data. */
async function seed({ base, db }) {
  const sup = await superToken(base)
  const created = await mustApi(base, '/api/farms', {
    method: 'POST',
    token: sup,
    body: {
      name: FARM.name,
      code: FARM.code,
      admin_username: ADMIN.username,
      admin_password: ADMIN.password,
      admin_full_name: 'E2E Admin',
    },
  })
  const farmId = created.json.farm.id
  const admin = await login(base, ADMIN)
  const worker = await mustApi(base, '/api/users', {
    method: 'POST',
    token: admin,
    body: {
      username: WORKER.username,
      full_name: 'Sipho',
      role: 'worker',
      pin: WORKER.pin,
      language: 'en',
      permissions: ['can_record_milk', 'can_log_issues', 'can_log_treatments', 'can_log_breeding'],
    },
  })

  await mustApi(base, '/api/users', {
    method: 'POST',
    token: admin,
    body: {
      username: MILKER.username,
      full_name: 'Milla',
      role: 'worker',
      pin: MILKER.pin,
      language: 'en',
      permissions: ['can_record_milk'],
    },
  })

  const cows = await animals(
    base,
    admin,
    { sex: 'female', status: 'active', life_phase_override: 'cow' },
    tagRange('C', COWS)
  )
  await animals(
    base,
    admin,
    { sex: 'female', status: 'active', life_phase_override: 'heifer' },
    tagRange('H', 30, 2)
  )
  await animals(base, admin, { sex: 'male', status: 'active' }, tagRange('M', 10, 2))
  await animals(
    base,
    admin,
    { sex: 'female', status: 'sold', life_phase_override: 'cow' },
    tagRange('S', 5, 2)
  )
  await animals(
    base,
    admin,
    { sex: 'female', status: 'dead', life_phase_override: 'cow' },
    tagRange('D', 5, 2)
  )
  const byTag = Object.fromEntries(cows.map((c) => [c.tag_number, c]))

  const milkRows = await milkHistory(db, { farmId, workerId: worker.json.id, cows })

  // Health: 6 open, 2 treating, 2 resolved
  const types = (await mustApi(base, '/api/issue-types', { token: admin })).json
  const typeCode = (i) => types[i % types.length].code
  const statuses = [
    'open',
    'open',
    'open',
    'open',
    'open',
    'open',
    'treating',
    'treating',
    'resolved',
    'resolved',
  ]
  for (const [i, status] of statuses.entries()) {
    await mustApi(base, '/api/health-issues', {
      method: 'POST',
      token: admin,
      body: {
        animal_id: byTag[`C0${31 + i}`].id,
        issue_types: [typeCode(i)],
        severity: ['low', 'medium', 'high'][i % 3],
        observed_at: new Date(Date.now() - (i + 1) * DAY).toISOString(),
        status,
      },
    })
  }

  // Treatments: history long over, and one cow on milk withdrawal now
  const meds = (await mustApi(base, '/api/medications', { token: admin })).json.filter(
    (m) => m.withdrawal_milk_hours > 0
  )
  const treat = (tag, medication, when, ...more) =>
    mustApi(base, '/api/treatments', {
      method: 'POST',
      token: admin,
      body: {
        animal_id: byTag[tag].id,
        medications: [medication, ...more].map((m) => ({ medication_id: m.id, dosage: '10 ml' })),
        treatment_date: when.toISOString(),
        cost: 120,
      },
    })
  for (const [i, days] of [60, 75, 90].entries())
    await treat('C020', meds[i % meds.length], new Date(Date.now() - days * DAY))
  await treat('C021', meds[0], new Date(Date.now() - 70 * DAY))
  // Two medicines in one treatment: the phone must know both
  const TWO = 'C022'
  const twoMeds = [meds[0], meds[1]]
  const two = (await treat(TWO, meds[0], new Date(Date.now() - 80 * DAY), meds[1])).json
  const onWithdrawal = `C${COWS}`
  await treat(onWithdrawal, meds[1 % meds.length], new Date(Date.now() - 3_600_000))

  // Breeding: heats due (inseminated 20 days ago), pregnancy checks due (35 days), calvings coming
  const event = (tag, type, daysAgo, extra = {}) =>
    mustApi(base, '/api/breeding-events', {
      method: 'POST',
      token: admin,
      body: {
        animal_id: byTag[tag].id,
        event_type: type,
        event_date: new Date(Date.now() - daysAgo * DAY).toISOString(),
        ...extra,
      },
    })
  for (let i = 61; i <= 68; i++) await event(`C0${i}`, 'ai_insemination', 20)
  for (let i = 81; i <= 85; i++) await event(`C0${i}`, 'ai_insemination', 35)
  for (let i = 71; i <= 78; i++) {
    await event(`C0${i}`, 'preg_check_positive', 100, {
      expected_calving: phoneDate(10 + i - 71),
      expected_dry_off: phoneDate(-5 + i - 71),
    })
  }

  const kpis = (await mustApi(base, '/api/analytics/daily-kpis', { token: admin })).json
  const summary = (await mustApi(base, '/api/analytics/herd-summary', { token: admin })).json
  // The herd card counts the animals on the farm: sold and dead left out (liveHerdCount)
  const onFarm = summary.by_status
    .filter((r) => r.status !== 'sold' && r.status !== 'dead')
    .reduce((sum, r) => sum + Number(r.count), 0)
  const open = (
    await mustApi(base, '/api/health-issues?status=open&page=1&limit=1', { token: admin })
  ).headers
  const withdrawal = (await mustApi(base, '/api/treatments/withdrawal', { token: admin })).json
  return {
    farmId,
    // The super admin's 2FA is set up once: later steps reuse this token
    superToken: sup,
    workerId: worker.json.id,
    admin: ADMIN,
    worker: WORKER,
    milker: MILKER,
    inMilk: kpis.cows_expected,
    herdTotal: onFarm,
    openIssues: Number(open.get('x-total-count')),
    withdrawalCount: withdrawal.length,
    milkRows,
    withdrawalTag: onWithdrawal,
    allMeds: meds.map((m) => m.name),
    twoMeds: { id: two.id, animalId: byTag[TWO].id, names: twoMeds.map((m) => m.name) },
    idOf: Object.fromEntries(cows.map((c) => [c.tag_number, c.id])),
    treatedTag: 'C020',
    treatedId: byTag.C020.id,
  }
}

// ── The BIG farm (Phase 31): as big as ANGORA's, for the first-download scenarios ──────────
// ANGORA's full pull is 8.4 MB (2026-12-23): ~900 animals, 8,461 breeding events (82% of it,
// most of them imported history back to 2009), ~1,300 health issues. Animals come through the
// app; the events and issues are copies of one real row each (made through the app, so every
// column is the app's own), inserted straight into MariaDB like the 9000 milk rows.
const BIG = { code: 'BIG', name: 'BIG Farm', admin: 'bigadmin', password: 'bigadmin123' }
const BIG_COUNTS = { animals: 900, events: 8500, issues: 1300 }
const ANGORA_PULL_BYTES = 8_400_000
// Notes text on an event: sets the row size (tuned so the whole pull is ANGORA's size)
const EVENT_NOTE = 'Imported from the old herd records. '
  .repeat(Number(process.env.E2E_NOTE_REPEAT || 1))
  .trim()
const EVENT_TYPES = ['ai_insemination', 'heat_observed', 'preg_check_positive', 'calving']
const YEAR = 365 * DAY

const sqlDate = (ms) => new Date(ms).toISOString().slice(0, 10)

async function cloneRows(db, table, template, count, make) {
  const [row] = await db.rows(`select * from ${table} where id = ?`, [template])
  const cols = Object.keys(row)
  const sql = `insert into ${table} (${cols.map((c) => `\`${c}\``).join(', ')}) values ?`
  const rows = []
  for (let i = 0; i < count; i++) {
    const copy = { ...row, id: crypto.randomUUID(), ...make(i, row) }
    rows.push(cols.map((c) => copy[c]))
  }
  for (let i = 0; i < rows.length; i += 500) await db.rows(sql, [rows.slice(i, i + 500)])
}

/** Creates the BIG farm; returns { farmId, admin, counts } with the counts read from MariaDB. */
async function seedBig({ base, db, superToken }) {
  const created = await mustApi(base, '/api/farms', {
    method: 'POST',
    token: superToken,
    body: {
      name: BIG.name,
      code: BIG.code,
      admin_username: BIG.admin,
      admin_password: BIG.password,
      admin_full_name: 'BIG Admin',
    },
  })
  const farmId = created.json.farm.id
  const admin = { username: BIG.admin, password: BIG.password, farm: BIG.code }
  const token = await login(base, admin)
  const defaults = { sex: 'female', status: 'active', life_phase_override: 'cow' }
  const tags = tagRange('B', BIG_COUNTS.animals, 4)
  const made = []
  for (let i = 0; i < tags.length; i += 500) {
    made.push(...(await animals(base, token, defaults, tags.slice(i, i + 500))))
  }

  const ev = await mustApi(base, '/api/breeding-events', {
    method: 'POST',
    token,
    body: {
      animal_id: made[0].id,
      event_type: 'ai_insemination',
      event_date: new Date().toISOString(),
    },
  })
  const types = (await mustApi(base, '/api/issue-types', { token })).json
  const issue = await mustApi(base, '/api/health-issues', {
    method: 'POST',
    token,
    body: {
      animal_id: made[0].id,
      issue_types: [types[0].code],
      severity: 'low',
      observed_at: new Date().toISOString(),
      status: 'resolved',
    },
  })

  const now = Date.now()
  const total = BIG_COUNTS.events - 1
  await cloneRows(db, 'breeding_events', ev.json.id, total, (i) => {
    // spread over 15 years, oldest first; only the newest few are still open alerts
    const at = now - (15 * YEAR * (total - i)) / total - 40 * DAY
    const recent = i >= total - 60
    const stamp = new Date(at)
    return {
      animal_id: made[i % made.length].id,
      event_type: EVENT_TYPES[i % EVENT_TYPES.length],
      event_date: stamp,
      expected_next_heat: sqlDate(at + 21 * DAY),
      expected_preg_check: sqlDate(at + 35 * DAY),
      expected_calving: sqlDate(at + 280 * DAY),
      expected_dry_off: sqlDate(at + 220 * DAY),
      notes: EVENT_NOTE,
      created_at: stamp,
      updated_at: stamp,
      dismissed_at: recent ? null : new Date(at + DAY),
      dismiss_reason: recent ? null : 'Imported history',
      dismissed_alerts: recent
        ? null
        : JSON.stringify(['heat', 'preg_check', 'calving', 'dry_off']),
    }
  })
  await cloneRows(db, 'health_issues', issue.json.id, BIG_COUNTS.issues - 1, (i) => {
    const at = new Date(now - (i + 1) * 3 * DAY)
    return {
      animal_id: made[(i * 7) % made.length].id,
      issue_types: JSON.stringify([types[i % types.length].code]),
      observed_at: at,
      created_at: at,
      updated_at: at,
    }
  })

  const count = async (table) =>
    Number((await db.rows(`select count(*) n from ${table} where farm_id = ?`, [farmId]))[0].n)
  return {
    farmId,
    admin,
    counts: {
      animals: await count('animals'),
      events: await count('breeding_events'),
      issues: await count('health_issues'),
    },
  }
}

module.exports = { seed, seedBig, superToken, login, BIG, ANGORA_PULL_BYTES }
