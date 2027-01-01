#!/usr/bin/env node
// Weak-signal check (Phase 26): the app on a connection that is "up" but where
// nothing gets through. /api requests are made to hang (never answered), which is
// what a dropping shed signal or Wi-Fi without internet looks like to the browser
// (navigator.onLine stays true). Truly offline is checked too.
//
//   npm run test:weak-signal                  all scenarios (~10 min)
//   npm run test:weak-signal -- main late     only the ones named
//   (build first: npm --prefix client run build)
//
// Scenarios (each in a fresh browser, logged in, first sync done, on the milk screen):
//   main      signal drops: the first save is kept on the phone within the 8 s write
//             limit, the next at once, header says weak; the held requests then die
//             and the queue itself reaches the server after the 2-minute hold
//   offline   no network at all: saves at once, app reopens from the phone, the
//             queue goes the moment the network is back (no hold)
//   reload    reload while weak: still weak after the reload, next save at once
//   syncnow   "Sync now" tries at once while weak, and clears the weak state
//   late      a save that missed the 8 s limit still lands on the server, then the
//             farmer corrects it: the server ends with the correction, no clash
//   flapping  probes get through but syncs hang: online after the hold, weak
//             again after the failed sync, nothing lost, all sent once it is back
//   open      screens open while nothing gets through and the app doesn't know yet:
//             milk cards, today's litres, the withdrawal warning, another session
//             and the herd list all show from the phone in < 1 s
//   merge     a second phone records milk: it shows up here; a value typed before a
//             slow server answer is kept
//   restart   the server is down (a deploy): the web server answers with a bare 503 page;
//             the save is kept on the phone and sent once the server is back
//   tooold    Phase 35 slice 4: the server runs with MIN_APP_VERSION = this build (so every
//             other scenario also proves an up-to-date app is never refused); this one
//             makes the app look older (its X-App-Version rewritten, page and service
//             worker): a milking saved offline stays queued untouched when sync is refused,
//             the banner explains, the header is not weak; after the "update" it is sent once
// Last, the server database must hold exactly one milking per tested cow, with the
// litres typed last. Prints a pass/fail table and exits 1 when a check fails.
//
// The test database is throw-away (temp folder): all migrations + the seeds (farm
// DEFAULT, admin/admin123), or a migrated copy of WEAK_SIGNAL_DB; the real server
// runs on it on a free port, serving client/dist.
// On MariaDB/MySQL (the production engine) instead: set TEST_DB_HOST, TEST_DB_PORT,
// TEST_DB_PASSWORD (as for npm run test:mysql); database mh_weak_signal is recreated.
// WEAK_SIGNAL_SHOT_DIR=<dir> keeps a screenshot of each scenario that stopped.
// Needs Playwright's Chromium (root devDependency): npx playwright install chromium

const { spawn } = require('child_process')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const cheapPhone = require('../e2e/cheapPhone')

const ROOT = path.resolve(__dirname, '..')
const USER = process.env.WEAK_SIGNAL_USER || 'admin'
const PASSWORD = process.env.WEAK_SIGNAL_PASSWORD || 'admin123'
const FARM = process.env.WEAK_SIGNAL_FARM || 'DEFAULT'
// Who logs in, where, and what the phone looks like. Started directly, the script uses the
// defaults; the Docker test (scripts/prod-e2e.js) passes its own, plus `attach(context, page)`
// to watch the browser and `timezoneId` for the phone's clock.
const DEFAULT_PHONE = {
  user: USER,
  password: PASSWORD,
  farm: FARM,
  viewport: { width: 420, height: 860 },
}

const DEBOUNCE_MS = 1500 // milk screen waits this long after typing before saving
const WRITE_TIMEOUT_MS = 8000
const FIRST_SAVE_MAX_MS = WRITE_TIMEOUT_MS + 2000 // + margin
const QUICK_SAVE_MAX_MS = 1000
const QUEUE_EMPTY_MAX_MS = 150_000 // 2-minute hold + two probes + the sync
const SHOWN_MAX_MS = 1000 // a screen shows the phone's data within this time
const COWS_NEEDED = 16 // one cow per save across all scenarios, so the end check is exact

const results = []
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail ?? '' })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
}

/** A port nothing listens on (another dev server may hold 3000/3099). */
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.on('error', reject)
    probe.listen(0, () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

const MYSQL = process.env.TEST_DB_HOST && {
  host: process.env.TEST_DB_HOST,
  port: Number(process.env.TEST_DB_PORT || 3306),
  user: process.env.TEST_DB_USER || 'root',
  password: process.env.TEST_DB_PASSWORD,
}
const MYSQL_DB = 'mh_weak_signal'

function knexFor(file, extra = {}) {
  const dirs = {
    migrations: { directory: path.join(ROOT, 'server/migrations') },
    seeds: { directory: path.join(ROOT, 'server/seeds') },
  }
  if (MYSQL) {
    return require(path.join(ROOT, 'node_modules/knex'))({
      client: 'mysql2',
      connection: { ...MYSQL, database: MYSQL_DB, charset: 'utf8mb4', dateStrings: ['DATE'] },
      ...dirs,
    })
  }
  return require(path.join(ROOT, 'node_modules/knex'))({
    client: 'better-sqlite3',
    connection: { filename: file, ...extra },
    useNullAsDefault: true,
    ...dirs,
  })
}

/** A datetime as the server stores it: MariaDB takes a Date, SQLite keeps ISO text. */
function dbTime(offsetMs) {
  const at = new Date(Date.now() + offsetMs)
  return MYSQL ? at : at.toISOString()
}

/** Fills the database; returns the ids of the milkings that were there before. */
async function prepareDb(file) {
  const source = !MYSQL && process.env.WEAK_SIGNAL_DB && path.resolve(process.env.WEAK_SIGNAL_DB)
  if (source) fs.copyFileSync(source, file)
  if (MYSQL) {
    const conn = await require(path.join(ROOT, 'node_modules/mysql2/promise')).createConnection(
      MYSQL
    )
    await conn.query(`DROP DATABASE IF EXISTS \`${MYSQL_DB}\``)
    await conn.query(`CREATE DATABASE \`${MYSQL_DB}\` CHARACTER SET utf8mb4`)
    await conn.end()
  }
  const knex = knexFor(file)
  try {
    await knex.migrate.latest()
    if (!source) {
      await knex.seed.run({ specific: '001_initial_data.js' })
      await knex.seed.run({ specific: '002_medications.js' })
    }
    // The milk screen lists only cows in milk (a female becomes a cow at her first
    // calving): make sure the farm has enough, whatever the data holds
    const farm = await knex('farms').where({ code: FARM }).first()
    if (!farm) throw new Error(`No farm ${FARM} in the test database`)
    const ids = await knex('animals')
      .where({ farm_id: farm.id, sex: 'female', status: 'active' })
      .whereNull('deleted_at')
      .orderBy('tag_number')
      .limit(COWS_NEEDED + 3)
      .pluck('id')
    await knex('animals').whereIn('id', ids).update({ life_phase_override: 'cow' })
    // One cow on milk withdrawal (not one the scenarios record milk for: the last)
    const user = await knex('users').where({ farm_id: farm.id, username: USER }).first()
    const medication = await knex('medications').where({ farm_id: farm.id }).first()
    await knex('treatments').insert({
      id: require('crypto').randomUUID(),
      farm_id: farm.id,
      animal_id: ids[ids.length - 1],
      medication_id: medication.id,
      administered_by: user.id,
      treatment_date: dbTime(-3600_000),
      withdrawal_end_milk: dbTime(5 * 86_400_000),
    })
    // Production has a real DATE column; SQLite keeps the date as sent (full ISO text),
    // so the server's lookup by date would miss milkings saved through the API
    if (!MYSQL) {
      await knex.raw(`CREATE TRIGGER milk_date_only AFTER INSERT ON milk_records
        WHEN length(NEW.recording_date) > 10 BEGIN
        UPDATE milk_records SET recording_date = substr(NEW.recording_date, 1, 10)
        WHERE id = NEW.id; END`)
    }
    return new Set(await knex('milk_records').pluck('id'))
  } finally {
    await knex.destroy()
  }
}

/** The build's stamp (YYYY-MM-DD.HHmm) from client/dist/version.json, '' when it has none. */
function buildStamp() {
  try {
    const { version } = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'client/dist/version.json'), 'utf8')
    )
    return /^\d{4}-\d{2}-\d{2}\.\d{4}/.test(version) ? version.slice(0, 15) : ''
  } catch {
    return ''
  }
}

/** The real server as ONE process (tsx as a loader, not its CLI) so kill() stops it. */
async function startServer(dbPath, base, port) {
  // MariaDB: the server's "test" config reads TEST_DB_* (test mode changes nothing else)
  const dbEnv = MYSQL
    ? { NODE_ENV: 'test', TEST_DB_NAME: MYSQL_DB }
    : { NODE_ENV: 'development', DB_PATH: dbPath }
  const server = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: ROOT,
    // Slice 4's check on, at this build: an up-to-date app must never be refused.
    // Every scenario logs in afresh: more than the 10 logins per 15 minutes production allows
    env: {
      ...process.env,
      ...dbEnv,
      PORT: String(port),
      MIN_APP_VERSION: buildStamp(),
      LOGIN_RATE_LIMIT_MAX: '10000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  server.stdout.on('data', (d) => (log += d))
  server.stderr.on('data', (d) => (log += d))
  const until = Date.now() + 60_000
  while (Date.now() < until) {
    if (server.exitCode !== null) throw new Error(`Server exited:\n${log}`)
    // Our server says so in its log: never test against another one on the port
    if (log.includes(`port ${port}`)) {
      try {
        const res = await fetch(`${base}/api/sync/health`)
        if (res.ok) return server
      } catch {
        // not answering yet
      }
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  server.kill()
  throw new Error(`Server did not start:\n${log}`)
}

/** The app's IndexedDB (farm-scoped name): a syncMeta value with key, else a row count. */
function idb(page, store, key) {
  return page.evaluate(
    async ({ store, key }) => {
      const name = (await indexedDB.databases())
        .map((d) => d.name)
        .find((n) => n && n.startsWith('myherder_db_'))
      if (!name) return null
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(name)
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })
      try {
        return await new Promise((resolve) => {
          const os = db.transaction(store).objectStore(store)
          const req = key ? os.get(key) : os.count()
          req.onsuccess = () => resolve(key ? (req.result?.value ?? null) : req.result)
          req.onerror = () => resolve(null)
        })
      } finally {
        db.close()
      }
    },
    { store, key }
  )
}

async function waitUntil(fn, ms, step = 500) {
  const until = Date.now() + ms
  for (;;) {
    if (await fn()) return true
    if (Date.now() > until) return false
    await new Promise((r) => setTimeout(r, step))
  }
}

/** Type litres into one milk card; ms from typing until it shows saved, minus the debounce. */
async function saveMilk(card, litres) {
  const input = card.locator('.litres-input')
  await input.fill('')
  const started = Date.now()
  await input.fill(String(litres))
  await card.locator('.sync-badge.status-saved').waitFor({ timeout: 40_000 })
  return Math.max(0, Date.now() - started - DEBOUNCE_MS)
}

/** The card of one cow, whatever its place in the list. */
const cardOf = (page, tag) =>
  page.locator(`.milk-entry-card:has(.tag-number:text-is("${tag}"))`).first()

/** Litres shown for a cow, '' when empty (MariaDB sends 61 as "61.00"). */
async function litresOf(page, tag) {
  const value = await cardOf(page, tag).locator('.litres-input').inputValue({ timeout: 100 })
  return value === '' ? '' : String(Number(value))
}

/** ms until `ready` holds (checked every 25 ms), or null after `ms`. */
async function timed(started, ready, ms = 30_000) {
  const ok = await waitUntil(() => ready().catch(() => false), ms, 25)
  return ok ? Date.now() - started : null
}
const inTime = (ms) => ms !== null && ms < SHOWN_MAX_MS
const took = (ms) => (ms === null ? 'never' : `${ms} ms`)

/** Open a page as if the app was just started and still thinks the signal is good. */
async function openFresh(page, url) {
  await page.evaluate(() => localStorage.removeItem('weak_since'))
  const started = Date.now()
  await page.goto(url, { waitUntil: 'commit' })
  return started
}

const tagOf = async (card) => (await card.locator('.tag-number').innerText()).trim()
const queueLen = (page) => idb(page, 'syncQueue')
const drained = (page, ms) => waitUntil(async () => (await queueLen(page)) === 0, ms)
const indicator = async (page) =>
  (await page.locator('.sync-indicator').getAttribute('class')) || ''

/**
 * What the network does to /api for this browser context.
 * `link.mode`: pass | hang (held, never answered) | healthOnly (only probes answer)
 * | down (a bare 503 page) | slow (every answer after link.delayMs; the request does reach the server).
 * `link.appVersion`: when set, every /api request goes out with this X-App-Version instead.
 */
async function newLink(context) {
  const link = { mode: 'pass', delayMs: 0, held: [], appVersion: null }
  const asSent = (route) =>
    link.appVersion
      ? { headers: { ...route.request().headers(), 'x-app-version': link.appVersion } }
      : undefined
  // The context route also sees requests that pass through the service worker
  await context.route(/\/api\//, (route) => {
    const health = route.request().url().includes('/api/sync/health')
    if (link.mode === 'slow') {
      setTimeout(() => route.continue(asSent(route)).catch(() => {}), link.delayMs)
    } else if (link.mode === 'down') {
      route
        .fulfill({ status: 503, contentType: 'text/html', body: '<h1>Service Unavailable</h1>' })
        .catch(() => {})
    } else if (link.mode === 'hang' || (link.mode === 'healthOnly' && !health)) {
      link.held.push(route)
    } else {
      route.continue(asSent(route)).catch(() => {})
    }
  })
  /** Signal back. The held requests die (as on a real phone): only the queue can deliver. */
  link.restore = () => {
    link.mode = 'pass'
    for (const route of link.held.splice(0)) route.abort('connectionfailed').catch(() => {})
  }
  return link
}

/** Fresh browser context, logged in, first sync done, on the milk screen. */
async function session(browser, base, phone = DEFAULT_PHONE) {
  const { user, password, farm, viewport, timezoneId, attach } = { ...DEFAULT_PHONE, ...phone }
  const context = await browser.newContext({
    viewport,
    ...(timezoneId ? { timezoneId } : {}),
    ...cheapPhone.contextOptions(),
  })
  const page = await context.newPage()
  await cheapPhone.applyCheapPhone(context, page)
  page.on('pageerror', (e) => console.log('  page error:', e.message))
  attach?.(context, page)
  const link = await newLink(context)

  await page.goto(`${base}/login`)
  await page.fill('.farm-code-input', farm)
  await page.fill('.login-form input[autocomplete="username"]', user)
  await page.fill('.login-form input[type="password"]', password)
  await page.click('.login-form button[type="submit"]')
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20_000 })
  await page.waitForFunction(() => navigator.serviceWorker.controller, null, { timeout: 30_000 })
  await waitUntil(async () => !!(await idb(page, 'syncMeta', 'lastPullTimestamp')), 60_000)
  await page.goto(`${base}/milk`)
  const cards = page.locator('.milk-entry-card:has(.litres-input:not([disabled]))')
  await cards.first().waitFor({ timeout: 30_000 })
  return { browser, base, context, page, link, cards, phone }
}

/** [tag, litres]: the server must end with exactly one milking of that cow, with these litres. */
const expected = []

// ── Scenarios ────────────────────────────────────────────────────

async function main({ page, link, cards }) {
  const count = await cards.count()
  check('main: milk screen lists enough cows (online)', count >= COWS_NEEDED, `${count} cows`)
  const tags = [await tagOf(cards.nth(0)), await tagOf(cards.nth(1))]

  link.mode = 'hang'
  const firstMs = await saveMilk(cards.nth(0), 11.5)
  check(
    'main: first save after the signal drops is kept on the phone within the write limit',
    firstMs <= FIRST_SAVE_MAX_MS,
    `${firstMs} ms after the ${DEBOUNCE_MS} ms debounce; was 15000 ms`
  )
  const weak = page.locator('.sync-indicator.weak')
  await weak.waitFor({ timeout: 20_000 }).catch(() => {})
  check('main: header shows weak signal', await weak.count(), await indicator(page))

  const quickMs = await saveMilk(cards.nth(1), 12.5)
  check(
    'main: next save shows saved-on-phone in < 1 s',
    quickMs < QUICK_SAVE_MAX_MS,
    `${quickMs} ms after the ${DEBOUNCE_MS} ms debounce`
  )
  const badge = (await page.locator('.sync-indicator .badge').innerText()).trim()
  check('main: both saves wait in the queue', badge === '2', `badge ${badge}`)

  link.restore()
  const released = Date.now()
  const ok = await page
    .locator('.sync-indicator.synced')
    .waitFor({ timeout: QUEUE_EMPTY_MAX_MS + 15_000 })
    .then(() => true)
    .catch(() => false)
  const secs = Math.round((Date.now() - released) / 1000)
  check(
    'main: queue reaches the server within 2.5 min of the signal coming back',
    ok && Date.now() - released <= QUEUE_EMPTY_MAX_MS,
    ok ? `${secs} s` : 'not emptied'
  )
  expected.push([tags[0], 11.5], [tags[1], 12.5])
}

async function offline({ context, page, cards }) {
  const card = cards.nth(2)
  const tag = await tagOf(card)
  await context.setOffline(true)
  const ms = await saveMilk(card, 21)
  check('offline: save kept on the phone in < 1 s', ms < QUICK_SAVE_MAX_MS, `${ms} ms`)
  check('offline: header shows offline', (await indicator(page)).includes('offline'))
  await page.reload({ waitUntil: 'domcontentloaded' })
  const back = page.locator(`.milk-entry-card:has(.tag-number:text-is("${tag}")) .litres-input`)
  const reopened = await back
    .waitFor({ timeout: 20_000 })
    .then(() => true)
    .catch(() => false)
  check('offline: app reopens from the phone', reopened)
  const shown = reopened ? await back.inputValue() : ''
  check('offline: saved litres still shown after the reload', shown === '21', shown)
  const t = Date.now()
  await context.setOffline(false)
  const ok = await drained(page, 30_000)
  check('offline: network back → queue sent at once (no hold)', ok, `${Date.now() - t} ms`)
  // The reload on reconnect may be answered before the queue is sent: its answer lacks her
  await page.waitForTimeout(3000)
  const after = await litresOf(page, tag).catch(() => 'no card')
  check('offline: the litres stay on screen when the network is back', after === '21', after)
  expected.push([tag, 21])
}

async function reload({ page, link, cards }) {
  const tag = await tagOf(cards.nth(3))
  link.mode = 'hang'
  await saveMilk(cards.nth(3), 31)
  check('reload: weak before the reload', (await indicator(page)).includes('weak'))
  const started = Date.now()
  await page.reload({ waitUntil: 'domcontentloaded' })
  const card = page.locator('.milk-entry-card:has(.litres-input:not([disabled]))').nth(4)
  const listed = await card
    .waitFor({ timeout: 40_000 })
    .then(() => true)
    .catch(() => false)
  const listedMs = listed ? Date.now() - started : null
  check('reload: milk cows show in < 1 s after the reload', inTime(listedMs), took(listedMs))
  check('reload: still weak after the reload', (await indicator(page)).includes('weak'))
  if (listed) {
    const tag2 = await tagOf(card)
    const ms = await saveMilk(card, 32).catch(() => null)
    check(
      'reload: next save kept on the phone in < 1 s',
      ms !== null && ms < QUICK_SAVE_MAX_MS,
      ms === null ? 'not saved' : `${ms} ms`
    )
    expected.push([tag2, 32])
  }
  link.restore()
  check('reload: queue drains once the signal is back', await drained(page, 180_000))
  expected.push([tag, 31])
}

async function syncNow({ page, link, cards }) {
  const tag = await tagOf(cards.nth(5))
  link.mode = 'hang'
  await saveMilk(cards.nth(5), 41)
  link.restore()
  await page.click('.sync-indicator')
  const hint = page.locator('.weak-hint')
  check(
    'syncnow: panel explains the weak signal',
    await hint.isVisible().catch(() => false),
    await hint.innerText().catch(() => '')
  )
  const t = Date.now()
  await page.click('.panel-actions .btn-primary')
  check(
    'syncnow: a tap sends at once (no hold)',
    await drained(page, 20_000),
    `${Date.now() - t} ms`
  )
  await waitUntil(async () => (await indicator(page)).includes('synced'), 5000)
  check('syncnow: header back to synced', (await indicator(page)).includes('synced'))
  check('syncnow: weak hint gone', !(await hint.isVisible().catch(() => false)))
  expected.push([tag, 41])
}

async function late({ page, link, cards }) {
  const card = cards.nth(8)
  const tag = await tagOf(card)
  link.mode = 'slow'
  link.delayMs = WRITE_TIMEOUT_MS + 2000 // after the write limit: the save is queued too
  await saveMilk(card, 12)
  await page.waitForTimeout(4000) // the late request has reached the server
  await saveMilk(card, 14) // the farmer's correction
  link.mode = 'pass'
  await page.click('.sync-indicator')
  await page.click('.panel-actions .btn-primary')
  check('late: queue drains', await drained(page, 30_000))
  await page.keyboard.press('Escape').catch(() => {})
  const shown = await litresOf(page, tag)
  check('late: the phone still shows the correction', shown === '14', shown)
  const clashes = await idb(page, 'syncConflicts')
  check('late: no clash reported', clashes === 0, `${clashes} conflicts`)
  expected.push([tag, 14])
}

async function flapping({ page, link, cards }) {
  const tags = [await tagOf(cards.nth(6)), await tagOf(cards.nth(7))]
  link.mode = 'hang'
  await saveMilk(cards.nth(6), 51)
  await saveMilk(cards.nth(7), 52)
  link.mode = 'healthOnly' // a dropping signal: probes get through, a sync does not
  const back = await waitUntil(async () => !(await indicator(page)).includes('weak'), 150_000, 1000)
  check('flapping: two good probes end the hold', back, await indicator(page))
  const reweak = await waitUntil(async () => (await indicator(page)).includes('weak'), 90_000, 1000)
  check('flapping: the sync that hangs makes it weak again', reweak, await indicator(page))
  const queued = await queueLen(page)
  check('flapping: nothing lost while it flaps', queued === 2, `${queued} queued`)
  link.restore()
  check('flapping: queue drains once the signal is really back', await drained(page, 200_000))
  const clashes = await idb(page, 'syncConflicts')
  check('flapping: no clash reported', clashes === 0, `${clashes} conflicts`)
  expected.push([tags[0], 51], [tags[1], 52])
}

async function open({ base, page, link, cards }) {
  const tag = await tagOf(cards.nth(9))
  const tag2 = await tagOf(cards.nth(10))
  await saveMilk(cards.nth(9), 61)
  check('open: the milking is on the server first', await drained(page, 20_000))

  link.mode = 'hang'
  const litres = (t) => litresOf(page, t)
  const milkStart = await openFresh(page, `${base}/milk`)
  const milkMs = await timed(milkStart, async () => (await litres(tag)) === '61')
  check("open: milk cows and today's litres show in < 1 s", inTime(milkMs), took(milkMs))
  check('open: not because the app already knew', !(await indicator(page)).includes('weak'))
  const banners = await page.locator('.withdrawal-banner').count()
  check('open: the cow on withdrawal shows her warning at once', banners === 1, `${banners}`)

  // Type for a cow, then look at another session while that save still hangs, and back
  const time = page.locator('.time-input')
  const now = await time.inputValue()
  const other = Number(now.slice(0, 2)) < 11 ? '15:00' : '06:00'
  await cardOf(page, tag2).locator('.litres-input').fill('62')
  let t = Date.now()
  await time.fill(other)
  const empty = async () => (await litres(tag)) === '' && (await litres(tag2)) === ''
  const otherMs = await timed(t, empty)
  check('open: another session shows in < 1 s while a save hangs', inTime(otherMs), took(otherMs))
  t = Date.now()
  await time.fill(now)
  const backMs = await timed(
    t,
    async () => (await litres(tag)) === '61' && (await litres(tag2)) === '62'
  )
  check('open: back again, the hanging save is still shown', inTime(backMs), took(backMs))

  await page.locator('.sync-indicator.weak').waitFor({ timeout: 20_000 })
  check(
    'open: cows and litres stay when the requests fail',
    (await litres(tag)) === '61' && (await litres(tag2)) === '62'
  )
  const noteStart = Date.now()
  const noteMs = await timed(noteStart, () => page.locator('.offline-note').isVisible(), 15_000)
  check('open: says it works from the phone', noteMs !== null, took(noteMs))
  await waitUntil(async () => (await queueLen(page)) === 1, 20_000)

  const herdStart = await openFresh(page, `${base}/animals`)
  const herdMs = await timed(
    herdStart,
    async () => (await page.locator('.animal-card').count()) === 20
  )
  check('open: herd list shows in < 1 s', inTime(herdMs), took(herdMs))
  t = Date.now()
  await page.locator('.page-content input').first().fill(tag)
  const searchMs = await timed(
    t,
    async () =>
      (await page.locator('.animal-card').count()) === 1 &&
      (await page.locator('.animal-card .animal-tag').innerText()).trim() === tag
  )
  check('open: herd search answers in < 1 s', inTime(searchMs), took(searchMs))

  link.restore()
  await page.click('.sync-indicator')
  await page.click('.panel-actions .btn-primary')
  check('open: queue drains once the signal is back', await drained(page, 30_000))
  expected.push([tag, 61], [tag2, 62])
}

async function merge({ browser, base, page, link, cards, phone }) {
  const [typed, theirs, later] = [
    await tagOf(cards.nth(11)),
    await tagOf(cards.nth(12)),
    await tagOf(cards.nth(13)),
  ]
  const shown = (tag) => litresOf(page, tag)
  await saveMilk(cards.nth(11), 71)
  const second = await session(browser, base, phone)
  try {
    await saveMilk(cardOf(second.page, theirs), 73)

    link.mode = 'slow'
    link.delayMs = 5000
    const started = await openFresh(page, `${base}/milk`)
    const ms = await timed(started, async () => (await shown(typed)) === '71')
    check("merge: the phone's litres show in < 1 s on a slow link", inTime(ms), took(ms))
    const before = await shown(theirs).catch(() => '?')
    check('merge: the server has not answered yet', before === '', before)
    await cardOf(page, typed).locator('.litres-input').fill('72')
    await cardOf(page, typed).locator('.litres-input').blur()
    const came = await timed(started, async () => (await shown(theirs)) === '73')
    check("merge: the second phone's milking appears when the server answers", came, took(came))
    const kept = await shown(typed)
    check('merge: the value typed before the answer is kept', kept === '72', kept)
    await cardOf(page, typed).locator('.sync-badge.status-saved').waitFor({ timeout: 20_000 })
    check('merge: and still shown once saved', (await shown(typed)) === '72', await shown(typed))

    link.mode = 'pass'
    await saveMilk(cardOf(second.page, later), 74)
    const again = await openFresh(page, `${base}/milk`)
    const good = await timed(again, async () => (await shown(later)) === '74')
    check("merge: good signal: the second phone's milking shows", good !== null, took(good))
    check('merge: queue empty', await drained(page, 30_000))
    const clashes = await idb(page, 'syncConflicts')
    check('merge: no clash reported', clashes === 0, `${clashes} conflicts`)
  } finally {
    await second.context.close().catch(() => {})
  }
  expected.push([typed, 72], [theirs, 73], [later, 74])
}

async function restart({ page, link, cards }) {
  const card = cards.nth(14)
  const tag = await tagOf(card)
  link.mode = 'down'
  const ms = await saveMilk(card, 81).catch(() => null)
  check(
    'restart: the save is kept on the phone in < 1 s',
    ms !== null && ms < QUICK_SAVE_MAX_MS,
    took(ms)
  )
  const queued = await queueLen(page)
  check('restart: it waits in the queue', queued === 1, `${queued} queued`)
  link.mode = 'pass'
  check('restart: sent by itself once the server is back', await drained(page, QUEUE_EMPTY_MAX_MS))
  const shown = await litresOf(page, tag)
  check('restart: the litres stay on screen', shown === '81', shown)
  expected.push([tag, 81])
}

/** The queue's entries as the app keeps them. */
function queueEntries(page) {
  return page.evaluate(async () => {
    const name = (await indexedDB.databases())
      .map((d) => d.name)
      .find((n) => n && n.startsWith('myherder_db_'))
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(name)
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    try {
      return await new Promise((resolve) => {
        const req = db.transaction('syncQueue').objectStore('syncQueue').getAll()
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => resolve([])
      })
    } finally {
      db.close()
    }
  })
}

async function tooOld({ context, page, link, cards }) {
  const card = cards.nth(15)
  const tag = await tagOf(card)
  // The real build syncs with the check on (session() just did a full first sync)
  check(
    'tooold: this build syncs with the check on',
    !!(await idb(page, 'syncMeta', 'lastPullTimestamp'))
  )
  const stored = await idb(page, 'syncMeta', 'appVersion')
  check('tooold: the app saved its version for the service worker', !!stored, stored ?? 'none')

  const refused = []
  context.on('response', (res) => {
    if (/\/api\/sync\/(push|pull)/.test(res.url()) && res.status() === 429) {
      refused.push(`${res.request().method()} ${new URL(res.url()).pathname}`)
    }
  })

  // Saved without signal, so it waits in the queue (online saves go by REST, never refused)
  await context.setOffline(true)
  await saveMilk(card, 91)
  check('tooold: the milking waits in the queue', (await queueLen(page)) === 1)

  // Back online, but on an "old" build
  link.appVersion = '2026-01-01.0000-0000000'
  await context.setOffline(false)
  const banner = page.locator('[data-testid="update-required"]')
  const shown = await banner
    .waitFor({ timeout: 30_000 })
    .then(() => true)
    .catch(() => false)
  check(
    'tooold: sync refused (429 APP_UPDATE_REQUIRED)',
    refused.length > 0,
    refused.join(', ') || 'none'
  )
  check(
    'tooold: the banner says it is too old',
    shown,
    shown ? await banner.innerText() : 'no banner'
  )
  const header = await indicator(page)
  check('tooold: the header does not say weak signal', !header.includes('weak'), header)
  const [entry] = await queueEntries(page)
  check(
    'tooold: the milking is still queued, untouched (0 attempts, no error)',
    entry && entry.attempts === 0 && !entry.lastError,
    entry ? `attempts ${entry.attempts}, lastError ${entry.lastError ?? 'none'}` : 'gone'
  )
  // A second try (Sync now) is refused the same way and still touches nothing
  await page.click('.sync-indicator')
  await page.click('.panel-actions .btn-primary').catch(() => {})
  await page.waitForTimeout(3000)
  const [again] = await queueEntries(page)
  check(
    'tooold: Sync now on the old build keeps it queued, untouched',
    again && again.attempts === 0 && !again.lastError,
    again ? `attempts ${again.attempts}` : 'gone'
  )
  const litres = await litresOf(page, tag).catch(() => 'no card')
  check('tooold: the litres stay on screen', litres === '91', litres)
  await page.keyboard.press('Escape').catch(() => {})
  await waitUntil(async () => !(await indicator(page)).includes('syncing'), 15_000)
  const settled = await indicator(page)
  check(
    'tooold: the header settles (not stuck on syncing, not weak)',
    !settled.includes('syncing') && !settled.includes('weak'),
    settled
  )

  // "Updated": the app sends its real version again
  link.appVersion = null
  await page.click('.sync-indicator').catch(() => {})
  await page.click('.panel-actions .btn-primary').catch(() => {})
  check('tooold: after the update the milking is sent', await drained(page, 30_000))
  const gone = await banner
    .waitFor({ state: 'detached', timeout: 10_000 })
    .then(() => true)
    .catch(() => false)
  check('tooold: the banner goes after a sync that gets through', gone)
  expected.push([tag, 91])
}

const SCENARIOS = {
  main,
  offline,
  reload,
  syncnow: syncNow,
  late,
  flapping,
  open,
  merge,
  restart,
  tooold: tooOld,
}

async function run() {
  const pick = process.argv.slice(2)
  const unknown = pick.filter((p) => !SCENARIOS[p])
  if (unknown.length) throw new Error(`Unknown scenario: ${unknown.join(', ')}`)
  if (!fs.existsSync(path.join(ROOT, 'client/dist/index.html'))) {
    throw new Error('client/dist is missing: run `npm --prefix client run build` first')
  }
  const { chromium } = require(path.join(ROOT, 'node_modules/playwright'))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weak-signal-'))
  const file = path.join(dir, 'weak-signal.sqlite3')
  let server
  let browser
  try {
    const before = await prepareDb(file)
    const port = Number(process.env.WEAK_SIGNAL_PORT) || (await freePort())
    const base = `http://localhost:${port}`
    server = await startServer(file, base, port)
    browser = await chromium.launch()

    for (const [name, scenario] of Object.entries(SCENARIOS)) {
      if (pick.length && !pick.includes(name)) continue
      console.log(`\n── ${name}`)
      let s
      try {
        s = await session(browser, base)
        await scenario(s)
      } catch (err) {
        check(`${name}: ran to the end`, false, err.message.split('\n')[0])
        if (s && process.env.WEAK_SIGNAL_SHOT_DIR) {
          const shot = path.join(process.env.WEAK_SIGNAL_SHOT_DIR, `weak-signal-${name}.png`)
          await s.page.screenshot({ path: shot }).catch(() => {})
          console.log(`  screenshot: ${shot}`)
        }
      } finally {
        await s?.context.close().catch(() => {})
      }
    }

    // The server holds exactly one milking per tested cow, with the litres typed last
    const knex = knexFor(file, { readonly: true })
    const rows = await knex('milk_records as mr')
      .join('animals as a', 'a.id', 'mr.animal_id')
      .select('mr.id', 'a.tag_number', 'mr.litres')
      .finally(() => knex.destroy())
    const added = rows.filter((r) => !before.has(r.id))
    for (const [tag, litres] of expected) {
      const mine = added.filter((r) => r.tag_number === tag)
      check(
        `server: ${tag} has exactly one new milking, ${litres} L`,
        mine.length === 1 && Number(mine[0].litres) === litres,
        mine.map((r) => `${r.litres} L`).join(', ') || 'none'
      )
    }
    check(
      'server: no other milkings were added',
      added.length === expected.length,
      `${added.length} added`
    )
  } finally {
    await browser?.close().catch(() => {})
    server?.kill()
    await new Promise((r) => setTimeout(r, 500))
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// The Docker test (scripts/prod-e2e.js) runs these scenarios against the production stack
module.exports = {
  check,
  results,
  expected,
  SCENARIOS,
  session,
  newLink,
  saveMilk,
  cardOf,
  litresOf,
  idb,
  drained,
  timed,
  openFresh,
  waitUntil,
  indicator,
  QUEUE_EMPTY_MAX_MS,
}

if (require.main === module) {
  run()
    .catch((err) => {
      check('script ran', false, err.message)
    })
    .finally(() => {
      const failed = results.filter((r) => !r.ok)
      console.log('\nWeak-signal check')
      console.table(
        results.map((r) => ({ check: r.name, result: r.ok ? 'PASS' : 'FAIL', detail: r.detail }))
      )
      process.exitCode = failed.length ? 1 : 0
    })
}
