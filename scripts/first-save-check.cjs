#!/usr/bin/env node
// First-save check (Kirslee, 2026-12-30): a device that has never saved the app
// must end up working without signal, on a connection that keeps dropping, without
// the farmer reopening the app. Serves client/dist the way production does (same
// cache headers, index.html for any unknown path) from a small local server that
// can break connections, and opens the login page in a fresh Chromium.
//
//   npm run test:first-save               all scenarios (~3 min)
//   npm run test:first-save -- dropping   only the ones named
//   (build first: npm --prefix client run build)
//
// Scenarios (each in a fresh browser profile):
//   clean     good connection: the app is saved; prints how many files and how long
//   dropping  a third of the app-file downloads break off (connection reset): the app
//             is still saved, with the page left open and never reloaded
//   resume    the signal goes after a few files and the attempt fails; once it is
//             back, the retry finishes the save and fetches only the missing files
// After each one: offline, a reload still shows the app.
// Only the service worker's own downloads (Sec-Fetch-Dest: empty) are broken, and
// every file waits FIRST_SAVE_DELAY_MS (default 250) first, like a round trip on a
// real connection. FIRST_SAVE_DIST=<dir> runs against another build (e.g. the old one).
// Exits 1 when a check fails. Needs Playwright's Chromium: npx playwright install chromium

const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const { chromium } = require('@playwright/test')

const DIST = path.resolve(
  process.env.FIRST_SAVE_DIST || path.join(__dirname, '..', 'client', 'dist')
)
const DELAY_MS = Number(process.env.FIRST_SAVE_DELAY_MS ?? 250)
const SAVED_MAX_MS = 150_000 // retry every 30 s + per-file retries: generous on purpose

const results = []
function check(name, ok, detail) {
  results.push({ name, ok: !!ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
}

const TYPES = {
  '.html': 'text/html; charset=UTF-8',
  '.js': 'application/javascript; charset=UTF-8',
  '.css': 'text/css; charset=UTF-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ico': 'image/x-icon',
}

/**
 * The app's files, served like server/app.ts does. `state.fault(path, fromSaveStep)`
 * may break a request ('reset'); `fromSaveStep` = a fetch() of an app file by the
 * service worker (Sec-Fetch-Dest: empty), not the page loading its own scripts.
 */
function startServer(files) {
  const state = { fault: () => null, served: [] }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    if (url.pathname.startsWith('/api/')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      return res.end('{"error":"Not found"}')
    }
    const fromSaveStep = req.headers['sec-fetch-dest'] === 'empty' && files.includes(url.pathname)
    setTimeout(() => {
      if (state.fault(url.pathname, fromSaveStep) === 'reset') return req.socket.destroy()
      let file = path.join(DIST, decodeURIComponent(url.pathname))
      if (!file.startsWith(DIST)) return req.socket.destroy()
      const isFile = fs.existsSync(file) && fs.statSync(file).isFile()
      if (!isFile) file = path.join(DIST, 'index.html') // SPA fallback, as in production
      const immutable = isFile && url.pathname.startsWith('/assets/')
      state.served.push({ path: url.pathname, fromSaveStep })
      res.writeHead(200, {
        'content-type': TYPES[path.extname(file)] || 'application/octet-stream',
        'cache-control': immutable
          ? 'public, max-age=31536000, immutable'
          : 'no-cache, no-store, must-revalidate',
      })
      fs.createReadStream(file).pipe(res)
    }, DELAY_MS)
  })
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, state, base: `http://localhost:${server.address().port}` })
    )
  )
}

const savedByWorker = (state) => state.served.filter((r) => r.fromSaveStep).map((r) => r.path)

/** The app files the service worker precaches (from the built sw.js). */
function precacheList() {
  const sw = fs.readFileSync(path.join(DIST, 'sw.js'), 'utf8')
  return [...sw.matchAll(/"?url"?:"([^"]+)"/g)].map((m) => `/${m[1]}`)
}

async function swState(page) {
  return page.evaluate(async () => {
    const r = await navigator.serviceWorker.getRegistration()
    if (!r) return 'none'
    if (r.active) return 'active'
    return r.installing ? 'installing' : r.waiting ? 'waiting' : 'empty'
  })
}

async function waitSaved(page, ms) {
  const started = Date.now()
  while (Date.now() - started < ms) {
    if ((await swState(page)) === 'active') return Date.now() - started
    await page.waitForTimeout(500)
  }
  return null
}

async function offlineReload(context, page, label) {
  await context.setOffline(true)
  try {
    await page.reload({ waitUntil: 'load', timeout: 15_000 })
    const shown = await page.locator('#app *').count()
    check(`${label}: offline reload shows the app`, shown > 0, `${shown} elements`)
  } catch (e) {
    check(`${label}: offline reload shows the app`, false, e.message.split('\n')[0])
  } finally {
    await context.setOffline(false)
  }
}

async function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'first-save-'))
  const context = await chromium.launchPersistentContext(dir, { headless: true })
  const page = context.pages()[0] || (await context.newPage())
  return {
    context,
    page,
    close: async () => {
      await context.close()
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function clean({ base, state, files }) {
  const s = await fresh()
  try {
    state.served = []
    await s.page.goto(`${base}/login`, { waitUntil: 'load' })
    const ms = await waitSaved(s.page, SAVED_MAX_MS)
    check(
      'clean: app saved',
      ms !== null,
      `${files.length} files, ${savedByWorker(state).length} downloaded by the save step, ${ms === null ? '-' : (ms / 1000).toFixed(1)} s`
    )
    await offlineReload(s.context, s.page, 'clean')
  } finally {
    await s.close()
  }
}

async function dropping({ base, state }) {
  const s = await fresh()
  let n = 0
  let broken = 0
  // Every third download by the save step breaks off
  state.fault = (_p, fromSaveStep) => (fromSaveStep && ++n % 3 === 0 ? (broken++, 'reset') : null)
  try {
    await s.page.goto(`${base}/login`, { waitUntil: 'load' })
    const ms = await waitSaved(s.page, SAVED_MAX_MS)
    check(
      'dropping: app saved without reopening',
      ms !== null,
      ms === null
        ? `still ${await swState(s.page)}`
        : `${(ms / 1000).toFixed(1)} s, ${broken} downloads broke off`
    )
    state.fault = () => null
    await offlineReload(s.context, s.page, 'dropping')
  } finally {
    state.fault = () => null
    await s.close()
  }
}

async function resume({ base, state, files }) {
  const s = await fresh()
  const KEEP = 6
  let allowed = KEEP
  // The save step gets KEEP files through, then the signal is gone
  state.served = []
  state.fault = (_p, fromSaveStep) => (fromSaveStep && allowed-- <= 0 ? 'reset' : null)
  try {
    await s.page.goto(`${base}/login`, { waitUntil: 'load' })
    // The first attempt starts, breaks off (its retries too), and the registration goes
    let sawAttempt = false
    let st = 'none'
    const started = Date.now()
    while (Date.now() - started < 60_000) {
      st = await swState(s.page)
      if (st === 'installing') sawAttempt = true
      if (sawAttempt && (st === 'none' || st === 'empty')) break
      await s.page.waitForTimeout(250)
    }
    const firstTry = savedByWorker(state)
    check(
      'resume: first attempt broke off',
      sawAttempt && st !== 'active',
      `${firstTry.length} files saved, then ${st}`
    )

    state.served = []
    state.fault = () => null // signal back; the page stays open, nobody reloads
    const ms = await waitSaved(s.page, SAVED_MAX_MS)
    const refetched = savedByWorker(state)
    check(
      'resume: retry saved the app without reopening',
      ms !== null,
      ms === null ? `still ${await swState(s.page)}` : `${(ms / 1000).toFixed(1)} s`
    )
    const again = refetched.filter((p) => firstTry.includes(p))
    check(
      'resume: retry fetched only the missing files',
      again.length === 0 && refetched.length > 0,
      `${refetched.length} fetched, ${firstTry.length} kept from the first attempt, ${again.length} fetched twice${again.length ? `: ${again.join(' ')}` : ''}`
    )
    await offlineReload(s.context, s.page, 'resume')
  } finally {
    state.fault = () => null
    await s.close()
  }
}

const SCENARIOS = { clean, dropping, resume }

async function run() {
  if (!fs.existsSync(path.join(DIST, 'sw.js')))
    throw new Error('Build the client first: npm --prefix client run build')
  const pick = process.argv.slice(2)
  const unknown = pick.filter((p) => !SCENARIOS[p])
  if (unknown.length) throw new Error(`Unknown scenario: ${unknown.join(', ')}`)
  const files = precacheList()
  const { server, state, base } = await startServer(files)
  try {
    for (const [name, scenario] of Object.entries(SCENARIOS)) {
      if (pick.length && !pick.includes(name)) continue
      console.log(`\n── ${name}`)
      try {
        await scenario({ base, state, files })
      } catch (e) {
        check(`${name}: ran`, false, e.message.split('\n')[0])
      }
    }
  } finally {
    server.close()
  }
  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  process.exit(failed.length ? 1 : 0)
}

run().catch((e) => {
  console.error(e)
  process.exit(1)
})
