#!/usr/bin/env node
// Weak-signal check (Phase 26): the app on a connection that is "up" but where
// nothing gets through. Every /api request is made to hang (never answered),
// which is what a dropping shed signal or Wi-Fi without internet looks like to
// the browser (navigator.onLine stays true). Truly offline is the easy case.
//
//   npm run test:weak-signal            (build first: npm --prefix client run build)
//
// What it does:
//   1. builds a throw-away database in a temp folder: all migrations + the seeds
//      (farm DEFAULT, admin/admin123), or a migrated copy of WEAK_SIGNAL_DB
//   2. starts the real server on it, on a free port, serving client/dist
//   3. logs in (admin/admin123 on DEFAULT, or WEAK_SIGNAL_USER/_PASSWORD/_FARM),
//      waits for the service worker and the first sync
//   4. on the milk screen makes /api hang and saves milk for two cows
//   5. answers /api again and waits for the queue to reach the server
// Prints a pass/fail table and exits 1 when a check fails.
// WEAK_SIGNAL_SHOT_DIR=<dir> keeps a screenshot of the screen where it failed.
//
// Needs Playwright's Chromium (root devDependency): npx playwright install chromium

const { spawn } = require('child_process')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const USER = process.env.WEAK_SIGNAL_USER || 'admin'
const PASSWORD = process.env.WEAK_SIGNAL_PASSWORD || 'admin123'
const FARM = process.env.WEAK_SIGNAL_FARM || 'DEFAULT'

const DEBOUNCE_MS = 1500 // milk screen waits this long after typing before saving
const FIRST_SAVE_MAX_MS = 8000 + 2000 // write timeout + margin
const QUICK_SAVE_MAX_MS = 1000
const QUEUE_EMPTY_MAX_MS = 150_000 // 2.5 min after /api answers again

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

async function prepareDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weak-signal-'))
  const file = path.join(dir, 'weak-signal.sqlite3')
  const source = process.env.WEAK_SIGNAL_DB && path.resolve(process.env.WEAK_SIGNAL_DB)
  if (source) fs.copyFileSync(source, file)
  const knex = require(path.join(ROOT, 'node_modules/knex'))({
    client: 'better-sqlite3',
    connection: { filename: file },
    useNullAsDefault: true,
    migrations: { directory: path.join(ROOT, 'server/migrations') },
    seeds: { directory: path.join(ROOT, 'server/seeds') },
  })
  try {
    await knex.migrate.latest()
    if (!source) {
      await knex.seed.run({ specific: '001_initial_data.js' })
      await knex.seed.run({ specific: '002_medications.js' })
    }
    // The milk screen lists only cows in milk (a female becomes a cow at her first
    // calving): make sure the farm has a few, whatever the data holds
    const farm = await knex('farms').where({ code: FARM }).first()
    if (!farm) throw new Error(`No farm ${FARM} in the test database`)
    const ids = await knex('animals')
      .where({ farm_id: farm.id, sex: 'female', status: 'active' })
      .whereNull('deleted_at')
      .limit(3)
      .pluck('id')
    await knex('animals').whereIn('id', ids).update({ life_phase_override: 'cow' })
  } finally {
    await knex.destroy()
  }
  return { dir, file }
}

/** The real server as ONE process (tsx as a loader, not its CLI) so kill() stops it. */
async function startServer(dbPath, base, port) {
  const server = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: ROOT,
    env: { ...process.env, NODE_ENV: 'development', PORT: String(port), DB_PATH: dbPath },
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

/** Read one syncMeta value from the app's IndexedDB (farm-scoped name). */
function readSyncMeta(page, key) {
  return page.evaluate(async (metaKey) => {
    const names = (await indexedDB.databases()).map((d) => d.name)
    const name = names.find((n) => n && n.startsWith('myherder_db_'))
    if (!name) return null
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(name)
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    try {
      return await new Promise((resolve) => {
        const req = db.transaction('syncMeta').objectStore('syncMeta').get(metaKey)
        req.onsuccess = () => resolve(req.result?.value ?? null)
        req.onerror = () => resolve(null)
      })
    } finally {
      db.close()
    }
  }, key)
}

/** Type litres into one milk card; ms from typing until it shows saved, minus the debounce. */
async function saveMilk(page, card, litres) {
  const input = card.locator('.litres-input')
  await input.fill('')
  const started = Date.now()
  await input.fill(String(litres))
  await card.locator('.sync-badge.status-saved').waitFor({ timeout: 30_000 })
  return Math.max(0, Date.now() - started - DEBOUNCE_MS)
}

async function run() {
  if (!fs.existsSync(path.join(ROOT, 'client/dist/index.html'))) {
    throw new Error('client/dist is missing: run `npm --prefix client run build` first')
  }
  const { chromium } = require(path.join(ROOT, 'node_modules/playwright'))
  const { dir, file } = await prepareDb()
  const port = Number(process.env.WEAK_SIGNAL_PORT) || (await freePort())
  const BASE = `http://localhost:${port}`
  const server = await startServer(file, BASE, port)
  const browser = await chromium.launch()
  let page
  try {
    const context = await browser.newContext({ viewport: { width: 420, height: 860 } })
    page = await context.newPage()
    page.on('pageerror', (e) => console.log('  page error:', e.message))

    // Hang switch: while on, /api requests are held and never answered (the
    // context route also sees requests that pass through the service worker)
    let hang = false
    const held = []
    await context.route(/\/api\//, (route) => {
      if (hang) held.push(route)
      else route.continue().catch(() => {})
    })

    // ── Log in, let the service worker install and the first sync finish ──
    await page.goto(`${BASE}/login`)
    await page.fill('.farm-code-input', FARM)
    await page.fill('.login-form input[autocomplete="username"]', USER)
    await page.fill('.login-form input[type="password"]', PASSWORD)
    await page.click('.login-form button[type="submit"]')
    await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20_000 })
    await page.waitForFunction(() => navigator.serviceWorker.controller, null, { timeout: 30_000 })
    const synced = Date.now() + 60_000
    while (!(await readSyncMeta(page, 'lastPullTimestamp')) && Date.now() < synced) {
      await page.waitForTimeout(500)
    }
    check(
      'logged in, service worker active, first sync done',
      !!(await readSyncMeta(page, 'lastPullTimestamp'))
    )

    await page.goto(`${BASE}/milk`)
    const cards = page.locator('.milk-entry-card:has(.litres-input:not([disabled]))')
    await cards.first().waitFor({ timeout: 30_000 })
    const cowCount = await cards.count()
    check('milk screen lists cows (online)', cowCount >= 2, `${cowCount} cows`)
    const tag = async (i) => (await cards.nth(i).locator('.tag-number').innerText()).trim()
    const tags = [await tag(0), await tag(1)]

    // ── Signal drops: /api hangs ──
    hang = true
    const firstMs = await saveMilk(page, cards.nth(0), 11.5)
    check(
      'first save after the signal drops is kept on the phone within the write timeout',
      firstMs <= FIRST_SAVE_MAX_MS,
      `${firstMs} ms after the ${DEBOUNCE_MS} ms debounce; was 15000 ms`
    )

    const weak = page.locator('.sync-indicator.weak')
    await weak.waitFor({ timeout: 20_000 }).catch(() => {})
    check(
      'header shows weak signal',
      await weak.count(),
      (await page.locator('.sync-indicator').getAttribute('title')) || ''
    )

    const quickMs = await saveMilk(page, cards.nth(1), 12.5)
    check(
      'next save shows saved-on-phone in < 1 s',
      quickMs < QUICK_SAVE_MAX_MS,
      `${quickMs} ms after the ${DEBOUNCE_MS} ms debounce`
    )

    const badge = page.locator('.sync-indicator .badge')
    check('both saves wait in the queue', (await badge.innerText()).trim() === '2')

    // ── Signal back: answer /api again ──
    hang = false
    for (const route of held.splice(0)) route.continue().catch(() => {})
    const released = Date.now()
    const emptied = await page
      .locator('.sync-indicator.synced')
      .waitFor({ timeout: QUEUE_EMPTY_MAX_MS + 15_000 })
      .then(() => Date.now() - released)
      .catch(() => null)
    check(
      'queue reaches the server within 2.5 min of the signal coming back',
      emptied !== null && emptied <= QUEUE_EMPTY_MAX_MS,
      emptied === null ? 'not emptied' : `${Math.round(emptied / 1000)} s`
    )

    // The two milkings are in the server's database, with the litres typed
    const knex = require(path.join(ROOT, 'node_modules/knex'))({
      client: 'better-sqlite3',
      connection: { filename: file, readonly: true },
      useNullAsDefault: true,
    })
    const rows = await knex('milk_records as mr')
      .join('animals as a', 'a.id', 'mr.animal_id')
      .whereIn('a.tag_number', tags)
      .select('a.tag_number', 'mr.litres', 'mr.recording_date')
      .orderBy('mr.created_at', 'desc')
      .finally(() => knex.destroy())
    const litresOf = (t) => rows.find((r) => r.tag_number === t)?.litres
    check(
      'server holds both milkings',
      Number(litresOf(tags[0])) === 11.5 && Number(litresOf(tags[1])) === 12.5,
      `${tags[0]}: ${litresOf(tags[0])} L, ${tags[1]}: ${litresOf(tags[1])} L`
    )
  } catch (err) {
    // WEAK_SIGNAL_SHOT_DIR=<dir>: keep a screenshot of where it stopped
    if (page && process.env.WEAK_SIGNAL_SHOT_DIR) {
      const shot = path.join(process.env.WEAK_SIGNAL_SHOT_DIR, 'weak-signal-failure.png')
      await page.screenshot({ path: shot }).catch(() => {})
      console.log(`  screenshot: ${shot}`)
    }
    throw err
  } finally {
    await browser.close()
    server.kill()
    await new Promise((r) => setTimeout(r, 500))
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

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
