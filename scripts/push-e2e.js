#!/usr/bin/env node
// Phase 20D Slice 5: end-to-end push delivery test.
//
// Builds the compiled server into a Linux image, starts MariaDB 11.4 (prod engine),
// the app and a fake push service (stands in for Google/Apple/Mozilla), seeds farms
// and phones, then runs the real cron (`dist/cron/breedingAlerts.js`) against a
// fake clock and checks what the "push service" received: timing, retries, dead
// phones, headers, decrypted wording, midnight handling, who gets what, receipts.
//
//   npm run test:push-e2e        needs Docker; leaves no containers or volumes behind
const { spawnSync } = require('child_process')
const crypto = require('crypto')
const fs = require('fs')
const https = require('https')
const path = require('path')
const knexLib = require('knex')
const bcrypt = require('bcryptjs')
const webpush = require('web-push')

const ROOT = path.join(__dirname, '..')
const E2E = path.join(ROOT, 'docker', 'push-e2e')
const BUILD = path.join(E2E, 'build')
const COMPOSE = path.join(E2E, 'docker-compose.yml')
const PUSH_HOST = 'https://fakepush:8443'
const VAPID_SUBJECT = 'mailto:e2e@example.com'
const PASSWORD = 'e2e-password'

const vapid = webpush.generateVAPIDKeys()
const composeEnv = {
  ...process.env,
  VAPID_PUBLIC_KEY: vapid.publicKey,
  VAPID_PRIVATE_KEY: vapid.privateKey,
}

function run(cmd, args, opts = {}) {
  // timeout: a hung docker command fails the test loudly instead of hanging it
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: 'utf8',
    env: composeEnv,
    timeout: 300000,
    ...opts,
  })
  if (res.error) throw res.error
  return res
}

function compose(args, opts) {
  return run('docker', ['compose', '-f', COMPOSE, ...args], opts)
}

function mustCompose(args) {
  const res = compose(args)
  if (res.status !== 0) {
    throw new Error(`docker compose ${args.join(' ')} failed:\n${res.stdout}\n${res.stderr}`)
  }
  return res.stdout.trim()
}

function hostPort(service, containerPort) {
  const out = mustCompose(['port', service, String(containerPort)])
  return Number(out.split('\n')[0].split(':').pop())
}

// ── Build context ────────────────────────────────────────────────

function prepareBuild() {
  fs.rmSync(BUILD, { recursive: true, force: true })
  fs.mkdirSync(BUILD, { recursive: true })
  const tsc = run(process.execPath, [
    path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),
    '-p',
    'server/tsconfig.json',
    '--outDir',
    path.join(BUILD, 'dist'),
  ])
  if (tsc.status !== 0) throw new Error(`tsc failed:\n${tsc.stdout}\n${tsc.stderr}`)
  for (const file of ['package.json', 'package-lock.json', 'knexfile.js']) {
    fs.copyFileSync(path.join(ROOT, file), path.join(BUILD, file))
  }
  fs.copyFileSync(path.join(E2E, 'fakepush.js'), path.join(BUILD, 'fakepush.js'))
  fs.copyFileSync(path.join(E2E, 'Dockerfile'), path.join(BUILD, 'Dockerfile'))
}

// ── Small HTTP helpers ───────────────────────────────────────────

function request(url, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method,
        rejectUnauthorized: false,
        headers: { 'Content-Type': 'application/json', ...headers },
      },
      (res) => {
        let data = ''
        res.on('data', (c) => (data += c))
        res.on('end', () =>
          resolve({ status: res.statusCode, json: data ? JSON.parse(data) : null })
        )
      }
    )
    req.on('error', reject)
    // Docker Desktop's port forwarding can accept a connection and never answer
    req.setTimeout(10000, () => req.destroy(new Error('request timed out')))
    if (body) req.write(JSON.stringify(body))
    req.end()
  })
}

async function appRequest(port, pathname, { method = 'GET', body, token } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  })
  return { status: res.status, json: await res.json().catch(() => null) }
}

async function waitFor(label, fn, tries = 90) {
  for (let i = 0; i < tries; i++) {
    try {
      if (await fn()) return
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

// ── Checks ───────────────────────────────────────────────────────

const results = []
function check(name, ok, detail) {
  results.push({ name, ok: !!ok })
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${ok ? '' : `  -> ${detail ?? ''}`}`)
}

// ── Seeding ──────────────────────────────────────────────────────

const uuid = () => crypto.randomUUID()
const NOW_ISO = '2026-12-01T00:00:00.000Z'
const phones = {} // label -> { id, user }

async function seed(db, fakePort) {
  const farm = async (code, { breeding = true } = {}) => {
    const id = uuid()
    await db('farms').insert({
      id,
      name: `Farm ${code}`,
      code,
      slug: code.toLowerCase(),
      is_active: true,
      created_at: NOW_ISO,
    })
    await db('feature_flags').insert({ farm_id: id, key: 'breeding', enabled: breeding })
    return id
  }
  const user = async (
    farmId,
    username,
    { role = 'admin', language = 'en', permissions = [] } = {}
  ) => {
    const id = uuid()
    await db('users').insert({
      id,
      farm_id: farmId,
      username,
      full_name: username,
      role,
      language,
      permissions: JSON.stringify(permissions),
      is_active: true,
      failed_attempts: 0,
      token_version: 0,
      password_hash: bcrypt.hashSync(PASSWORD, 4),
    })
    return { id, username }
  }
  const phone = async (label, farmId, owner) => {
    const id = uuid()
    const ecdh = crypto.createECDH('prime256v1')
    ecdh.generateKeys()
    const auth = crypto.randomBytes(16).toString('base64url')
    const endpoint = `${PUSH_HOST}/push/${id}`
    await db('push_subscriptions').insert({
      id,
      user_id: owner.id,
      farm_id: farmId,
      endpoint,
      endpoint_hash: crypto.createHash('sha256').update(endpoint).digest('hex'),
      p256dh: ecdh.getPublicKey().toString('base64url'),
      auth,
      created_at: NOW_ISO,
    })
    await request(`https://127.0.0.1:${fakePort}/keys/${id}`, {
      method: 'PUT',
      body: { privateKey: ecdh.getPrivateKey().toString('base64url'), auth },
    })
    phones[label] = { id, owner }
  }
  const animal = async (farmId, tag) => {
    const id = uuid()
    await db('animals').insert({
      id,
      farm_id: farmId,
      tag_number: tag,
      sex: 'female',
      status: 'active',
    })
    return id
  }
  const heat = async (farmId, tag, date) => {
    const animalId = await animal(farmId, tag)
    await db('breeding_events').insert({
      id: uuid(),
      farm_id: farmId,
      animal_id: animalId,
      event_type: 'ai_insemination',
      event_date: '2026-11-25T08:00:00.000Z',
      expected_next_heat: date,
      created_at: NOW_ISO,
      updated_at: NOW_ISO,
    })
    return animalId
  }
  const sendTimes = (farmId, times) =>
    db('breeding_alert_settings').insert({
      farm_id: farmId,
      enabled: true,
      types: '{}',
      send_times: JSON.stringify(times),
      send_days: JSON.stringify([1, 2, 3, 4, 5, 6, 7]),
      updated_at: NOW_ISO,
    })

  // Farm A: 06:00. English admin with three phones (fine / flaky / dead), an
  // Afrikaans worker with permission, a worker without it.
  const A = await farm('AAA')
  const adminA = await user(A, 'adminA')
  const workerAf = await user(A, 'workerAf', {
    role: 'worker',
    language: 'af',
    permissions: ['can_log_breeding'],
  })
  const workerNo = await user(A, 'workerNo', { role: 'worker', permissions: ['can_record_milk'] })
  await phone('ok', A, adminA)
  await phone('flaky', A, adminA)
  await phone('dead', A, adminA)
  await phone('af', A, workerAf)
  await phone('noperm', A, workerNo)
  await heat(A, 'A1', '2026-12-16')
  await heat(A, 'A2', '2026-12-16')
  const mutedCow = await heat(A, 'A3-MUTED', '2026-12-16')
  await db('breeding_alert_mutes').insert({
    id: uuid(),
    farm_id: A,
    animal_id: mutedCow,
    event_type: 'heat',
    muted_by: adminA.id,
    created_at: NOW_ISO,
    updated_at: NOW_ISO,
  })
  await sendTimes(A, ['06:00'])

  // Farm B: 06:20; the cron only runs at 06:15 and 06:30 (the "missed run" case)
  const B = await farm('BBB')
  const adminB = await user(B, 'adminB')
  await phone('b', B, adminB)
  await heat(B, 'B1', '2026-12-16')
  await sendTimes(B, ['06:20'])

  // Farm C: 00:30 (the midnight case): heats due on the farm's date, a day and two days
  // earlier. A heat stays two days (Phase 25): 16 + 15 are heats, 14 is overdue. On the
  // server's UTC date (still 15 Dec) 14 would be a heat on its second day instead.
  const C = await farm('CCC')
  const adminC = await user(C, 'adminC')
  await phone('c', C, adminC)
  await heat(C, 'C16', '2026-12-16')
  await heat(C, 'C15', '2026-12-15')
  await heat(C, 'C14', '2026-12-14')
  await sendTimes(C, ['00:30'])

  // Farm D: breeding switched off
  const D = await farm('DDD', { breeding: false })
  const adminD = await user(D, 'adminD')
  await phone('d', D, adminD)
  await heat(D, 'D1', '2026-12-16')

  return { A, B, C, D }
}

// ── Test ─────────────────────────────────────────────────────────

const fakeNow = (iso) => `--now=${iso}`

async function runCron(iso) {
  const res = compose(['exec', '-T', 'app', 'node', 'dist/cron/breedingAlerts.js', fakeNow(iso)])
  if (res.status !== 0) throw new Error(`cron failed at ${iso}:\n${res.stdout}\n${res.stderr}`)
  return res.stdout
}

const received = (fakePort) => request(`https://127.0.0.1:${fakePort}/received`).then((r) => r.json)
const setStatus = (fakePort, label, code) =>
  request(`https://127.0.0.1:${fakePort}/status/${phones[label].id}`, {
    method: 'PUT',
    body: { code },
  })
const forPhone = (list, label) => list.filter((r) => r.id === phones[label].id)

function verifyVapid(authorization) {
  const match = /^vapid t=([^,]+), ?k=(.+)$/.exec(authorization || '')
  if (!match) return null
  const [, jwt, key] = match
  const [h, p, s] = jwt.split('.')
  const raw = Buffer.from(key, 'base64url')
  const publicKey = crypto.createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: raw.subarray(1, 33).toString('base64url'),
      y: raw.subarray(33, 65).toString('base64url'),
    },
    format: 'jwk',
  })
  const valid = crypto.verify(
    'sha256',
    Buffer.from(`${h}.${p}`),
    { key: publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(s, 'base64url')
  )
  return { claims: JSON.parse(Buffer.from(p, 'base64url').toString()), key, valid }
}

async function scenario() {
  console.log('Building image and starting db + fake push service ...')
  mustCompose(['up', '-d', '--build', 'db', 'fakepush'])
  const dbPort = hostPort('db', 3306)
  const fakePort = hostPort('fakepush', 8443)
  const db = knexLib({
    client: 'mysql2',
    connection: {
      host: '127.0.0.1',
      port: dbPort,
      user: 'root',
      password: 'e2e',
      database: 'mh_e2e',
      charset: 'utf8mb4',
      dateStrings: ['DATE'],
    },
    migrations: { directory: path.join(ROOT, 'server', 'migrations') },
  })
  try {
    await waitFor('MariaDB', () => db.raw('select 1'))
    await waitFor('fake push service', () => request(`https://127.0.0.1:${fakePort}/received`))
    await db.migrate.latest()
    const farms = await seed(db, fakePort)

    mustCompose(['up', '-d', 'app'])
    const appPort = hostPort('app', 3000)
    await waitFor(
      'app',
      async () =>
        (
          await fetch(`http://127.0.0.1:${appPort}/api/sync/health`, {
            signal: AbortSignal.timeout(5000),
          })
        ).ok
    )

    // 1. On time: nothing a minute early, then exactly one push per phone at 06:00
    console.log('\nCase 1: on time')
    await runCron('2026-12-16T03:59:00Z')
    check('nothing sent at 05:59', (await received(fakePort)).length === 0)
    await setStatus(fakePort, 'flaky', 500)
    await setStatus(fakePort, 'dead', 410)
    await runCron('2026-12-16T04:00:00Z')
    let got = await received(fakePort)
    const ok1 = forPhone(got, 'ok')
    check('06:00: the working phone got one push', ok1.length === 1, JSON.stringify(ok1.length))
    check(
      'a second run 15 min later sends nothing new to it',
      (await (async () => {
        await runCron('2026-12-16T04:15:00Z')
        return forPhone(await received(fakePort), 'ok').length
      })()) === 1
    )

    // 3. Push service 500, then retried on the next run
    console.log('\nCase 3: push service answers 500')
    const flaky = forPhone(got, 'flaky')
    check(
      'the flaky phone was tried once and got 500',
      flaky.length === 1 && flaky[0].status === 500
    )
    let delivery = await db('push_deliveries').where({ subscription_id: phones.flaky.id }).first()
    check(
      'its delivery is marked failed',
      delivery && delivery.status === 'failed',
      delivery && delivery.status
    )
    // (the 04:15 run above already retried it against a still-broken service)
    check(
      'farm B (06:20) had nothing at 06:15',
      forPhone(await received(fakePort), 'b').length === 0
    )
    await setStatus(fakePort, 'flaky', 201)
    await runCron('2026-12-16T04:30:00Z')
    got = await received(fakePort)
    const retried = forPhone(got, 'flaky').filter((r) => r.status === 201)
    check(
      'once the service recovers the next run delivers it',
      retried.length === 1,
      retried.length
    )
    delivery = await db('push_deliveries').where({ subscription_id: phones.flaky.id }).first()
    check('and marks it sent', delivery && delivery.status === 'sent')
    check('the working phone still has exactly one push', forPhone(got, 'ok').length === 1)

    // 4. Dead phone
    console.log('\nCase 4: dead phone (410)')
    check('dead phone was tried', forPhone(got, 'dead').length >= 1)
    check(
      'its subscription was deleted',
      !(await db('push_subscriptions').where({ id: phones.dead.id }).first())
    )
    check(
      'other phones keep their subscriptions',
      !!(await db('push_subscriptions').where({ id: phones.ok.id }).first())
    )

    // 5. Headers
    console.log('\nCase 5: headers')
    const h = ok1[0].headers
    check('Urgency is high', h.urgency === 'high', h.urgency)
    const ttl = Number(h.ttl)
    check(
      'TTL runs to the farm midnight (18h at 06:00, minus a little)',
      ttl <= 64800 && ttl > 64800 - 120,
      ttl
    )
    check('Topic is the alert type', h.topic === 'heat', h.topic)
    check('body is aes128gcm', h['content-encoding'] === 'aes128gcm', h['content-encoding'])
    const v = verifyVapid(h.authorization)
    check('VAPID header is present and its signature verifies', v && v.valid, h.authorization)
    check('VAPID key is the farm server key', v && v.key === vapid.publicKey)
    check(
      'VAPID aud is the push service origin',
      v && v.claims.aud === PUSH_HOST,
      v && v.claims.aud
    )
    check(
      'VAPID sub is the contact address',
      v && v.claims.sub === VAPID_SUBJECT,
      v && v.claims.sub
    )
    check(
      'VAPID exp is within 24h',
      v && v.claims.exp > Date.now() / 1000 && v.claims.exp <= Date.now() / 1000 + 86400
    )
    const retryTtl = Number(retried[0].headers.ttl)
    check(
      'a retry at 06:30 carries the shorter remaining TTL',
      retryTtl <= 63000 && retryTtl > 63000 - 120,
      retryTtl
    )

    // 6. Decrypted content, English and Afrikaans
    console.log('\nCase 6: decrypted content')
    const en = ok1[0].payload
    check('English title', en && en.title === '2 heats due', en && en.title)
    check('English body lists the tags', en && en.body === 'A1, A2', en && en.body)
    check(
      'payload opens the right screen',
      en && en.url === '/breed/notifications?type=heat',
      en && en.url
    )
    check('payload carries a delivery id', en && /^[0-9a-f-]{36}$/.test(en.delivery_id))
    const af = forPhone(got, 'af')[0]
    check(
      'Afrikaans phone got Afrikaans',
      af && af.payload && af.payload.title === '2 op hitte',
      af && af.payload && af.payload.title
    )

    // 2. Missed run: nobody ran the cron between 06:15 and 06:30; the 06:30 run (10 min
    // after farm B's 06:20 send time) still sends it, once
    console.log('\nCase 2: missed run')
    check('the late 06:30 run delivered the 06:20 alert', forPhone(got, 'b').length === 1)
    await runCron('2026-12-16T04:40:00Z')
    got = await received(fakePort)
    check('a later run does not send it again', forPhone(got, 'b').length === 1)
    await runCron('2026-12-16T05:31:00Z')
    check(
      'an hour past the send time (07:31) nothing more goes out',
      (await received(fakePort)).length === got.length
    )

    // 7. Midnight: 00:30 SAST is still the previous day in UTC
    console.log('\nCase 7: 00:30 SAST')
    await runCron('2026-12-15T22:30:00Z')
    got = await received(fakePort)
    const c = forPhone(got, 'c')
    const cHeat = c.find((r) => r.payload && r.payload.type === 'heat')
    const cOverdue = c.find((r) => r.payload && r.payload.type === 'overdue')
    check(
      'heat alert uses the farm date: due today and yesterday (day 2)',
      cHeat && cHeat.payload.body === 'C15, C16',
      cHeat && cHeat.payload.body
    )
    check(
      'the tag due two days before is overdue, not a heat',
      cOverdue && cOverdue.payload.body === 'C14',
      cOverdue && cOverdue.payload.body
    )
    const midnightTtl = cHeat ? Number(cHeat.headers.ttl) : 0
    check(
      'TTL is the 23.5h left until farm midnight',
      midnightTtl <= 84600 && midnightTtl > 84600 - 120,
      midnightTtl
    )

    // 8. Who gets it
    console.log('\nCase 8: who gets it')
    check('worker without can_log_breeding got nothing', forPhone(got, 'noperm').length === 0)
    check('breeding switched off: farm D got nothing', forPhone(got, 'd').length === 0)
    check(
      'muted cow is not in the tag list',
      !got.some((r) => r.payload && /MUTED/.test(r.payload.body || ''))
    )
    const farmOf = { ok: 'A', flaky: 'A', dead: 'A', af: 'A', b: 'B', c: 'C' }
    const crossFarm = got.filter((r) => {
      const label = Object.keys(phones).find((l) => phones[l].id === r.id)
      return r.payload && r.payload.farm_id !== farms[farmOf[label]]
    })
    check(
      "no farm's alert reached another farm's phone",
      crossFarm.length === 0,
      JSON.stringify(crossFarm.map((r) => r.id))
    )

    // 9. Shown receipt
    console.log('\nCase 9: shown receipt')
    const login = await appRequest(appPort, '/api/auth/login', {
      method: 'POST',
      body: { username: 'adminA', password: PASSWORD, farm_code: 'AAA' },
    })
    const token = login.json && login.json.token
    check('worker can log in to the live server', !!token, JSON.stringify(login))
    const subscribeBody = (endpoint) => ({
      method: 'POST',
      token,
      body: { endpoint, keys: { p256dh: 'p', auth: 'a' } },
    })
    const okSub = await appRequest(
      appPort,
      '/api/push/subscribe',
      subscribeBody(`${PUSH_HOST}/push/${uuid()}`)
    )
    check(
      'subscribe accepts the allowed extra host (fake push service)',
      okSub.status === 201,
      okSub.status
    )
    const badSub = await appRequest(
      appPort,
      '/api/push/subscribe',
      subscribeBody('https://169.254.169.254/latest/meta-data')
    )
    check('subscribe rejects an internal address', badSub.status === 400, badSub.status)
    const deliveryId = en.delivery_id
    const shown = await appRequest(appPort, '/api/push/shown', {
      method: 'POST',
      body: { delivery_id: deliveryId },
      token,
    })
    check('POST /api/push/shown is accepted', shown.status === 200, shown.status)
    let row = await db('push_deliveries').where({ id: deliveryId }).first()
    check('the delivery records when it was shown', row && row.shown_at, row && row.shown_at)
    const firstShown = row.shown_at
    await appRequest(appPort, '/api/push/shown', {
      method: 'POST',
      body: { delivery_id: deliveryId },
      token,
    })
    row = await db('push_deliveries').where({ id: deliveryId }).first()
    check('showing it again keeps the first time', row.shown_at === firstShown)
    const other = await appRequest(appPort, '/api/auth/login', {
      method: 'POST',
      body: { username: 'adminB', password: PASSWORD, farm_code: 'BBB' },
    })
    const cross = await appRequest(appPort, '/api/push/shown', {
      method: 'POST',
      body: { delivery_id: deliveryId },
      token: other.json && other.json.token,
    })
    check('another farm cannot mark it shown', cross.status === 404, cross.status)

    // Shared phone: the phone follows whoever is logged in
    console.log('\nShared phone')
    const sharedEndpoint = `${PUSH_HOST}/push/${uuid()}`
    const bToken = other.json && other.json.token
    await appRequest(appPort, '/api/push/subscribe', {
      method: 'POST',
      token,
      body: { endpoint: sharedEndpoint, keys: { p256dh: 'p', auth: 'a' } },
    })
    await appRequest(appPort, '/api/push/subscribe', {
      method: 'POST',
      token: bToken,
      body: { endpoint: sharedEndpoint, keys: { p256dh: 'p', auth: 'a' } },
    })
    let rows = await db('push_subscriptions').where({ endpoint: sharedEndpoint })
    check(
      'user B (other farm) logging in on the same phone takes it over from user A',
      rows.length === 1 && rows[0].farm_id === farms.B,
      JSON.stringify(rows.map((r) => r.farm_id))
    )
    const released = await appRequest(appPort, '/api/push/release', {
      method: 'POST',
      token: bToken,
      body: { endpoint: sharedEndpoint },
    })
    rows = await db('push_subscriptions').where({ endpoint: sharedEndpoint })
    check(
      'logout releases the phone',
      released.status === 204 && rows.length === 0,
      released.status
    )
  } finally {
    await db.destroy()
  }
}

async function main() {
  const docker = run('docker', ['info', '--format', '{{.ServerVersion}}'])
  if (docker.status !== 0) {
    console.error('Docker is not available; this test needs it.')
    process.exit(2)
  }
  let failed = true
  try {
    prepareBuild()
    await scenario()
    failed = results.some((r) => !r.ok) || results.length === 0
  } catch (err) {
    console.error('\nE2E aborted:', err.message)
  } finally {
    const down = compose(['down', '-v', '--remove-orphans', '--rmi', 'local'])
    if (down.status !== 0) console.error('compose down failed:', down.stderr)
    fs.rmSync(BUILD, { recursive: true, force: true })
  }
  const passed = results.filter((r) => r.ok).length
  console.log(`\n${passed}/${results.length} checks passed`)
  process.exit(failed ? 1 : 0)
}

main()
