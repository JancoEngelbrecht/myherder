// Slice 31: the first download of a farm as big as ANGORA's, on a slow link.
//
// A new device gets the whole farm in one `GET /api/sync/pull?full=1`. On the live server that
// is 8.4 MB, ~740 KB once compressed; at 20 kbit/s it takes about 5-6 minutes. The app must
// let it finish while bytes keep arriving, and give up only when nothing arrives any more.
//
//  - big-slow:      fresh device, BIG farm, slow profile: the download finishes, "ready" shows
//                   once, the device holds every animal, breeding event and health issue,
//                   and the browser made exactly one pull request;
//  - big-slow-save: the same, and a milking saved while the download runs reaches MariaDB
//                   exactly once, queue empty, no conflicts;
//  - big-stall:     the link dies while the download runs (the connection stays open, 1 byte a
//                   second gets through); the app gives up about 30 s after the last
//                   bytes, shows weak, and finishes the download when the signal is back.
//
// The harness compresses like the live web server (nginx, docker/prod-e2e/nginx.conf). The BIG
// farm is seeded here, not in the base seed: the other slices keep their data and timings.
const fs = require('fs')
const http = require('http')
const net = require('net')
const {
  check,
  idb,
  waitUntil,
  saveMilk,
  cardOf,
  drained,
  indicator,
} = require('../scripts/weak-signal-check.cjs')
const { newPhone, loginAdmin, collector, screenshot } = require('./browser')
const { startProfile } = require('./profiles')
const { countMessages, messages } = require('./slice264')
const { avoidBoundary, phoneDate } = require('./clock')
const { seedBig, login, ANGORA_PULL_BYTES } = require('./seed')

const RUN_MS = 16 * 60_000 // longest a scenario runs (avoidBoundary keeps a milk session change out)
const DOWNLOAD_MAX_MS = 12 * 60_000 // expected ~6 min on slow; the app's own cap is 20 min
const COW = { tag: 'B0005', litres: 12.5 }
const toSec = (ms) => Math.round(ms / 1000)

/** Size of a full pull as it goes over the wire: { bytes, encoding }, read from the raw socket. */
function pullSize(base, token, acceptEncoding) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      `${base}/api/sync/pull?full=1&windowed=1`,
      { headers: { Authorization: `Bearer ${token}`, 'Accept-Encoding': acceptEncoding } },
      (res) => {
        let bytes = 0
        res.on('data', (chunk) => (bytes += chunk.length))
        res.on('end', () =>
          resolve({ bytes, encoding: res.headers['content-encoding'] || 'identity' })
        )
        res.on('error', reject)
      }
    )
    req.on('error', reject)
    req.setTimeout(120_000, () => req.destroy(new Error('pull timed out')))
  })
}

/** The harness must compress like production: a full pull answers gzip. Every run does this check. */
async function compressionCheck(base, seed) {
  const token = await login(base, seed.admin)
  const gz = await pullSize(base, token, 'gzip')
  check(
    'harness: a full pull comes back gzip-compressed (like the live web server)',
    gz.encoding === 'gzip',
    `${gz.encoding}, ${gz.bytes} bytes`
  )
}

/** Notes every /api/sync/pull request of the page: when it started, its last bytes, how it ended. */
async function watchPulls(page) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  const pulls = []
  const byId = new Map()
  cdp.on('Network.requestWillBeSent', (e) => {
    if (!e.request.url.includes('/api/sync/pull')) return
    const p = { startedAt: Date.now(), lastAt: null, wire: 0, body: 0, endedAt: null, ended: null }
    byId.set(e.requestId, p)
    pulls.push(p)
  })
  cdp.on('Network.dataReceived', (e) => {
    const p = byId.get(e.requestId)
    if (!p) return
    p.lastAt = Date.now()
    p.wire += e.encodedDataLength
    p.body += e.dataLength
  })
  const end = (kind) => (e) => {
    const p = byId.get(e.requestId)
    if (p && !p.endedAt) Object.assign(p, { endedAt: Date.now(), ended: kind })
  }
  cdp.on('Network.loadingFinished', end('finished'))
  cdp.on('Network.loadingFailed', end('failed'))
  return pulls
}

const downloaded = (page) => idb(page, 'syncMeta', 'lastPullTimestamp').then((v) => !!v)

/** What the device holds of the BIG farm, against what MariaDB holds. */
async function deviceHolds(page, big, label) {
  const stores = { animals: 'animals', events: 'breedingEvents', issues: 'healthIssues' }
  for (const [key, store] of Object.entries(stores)) {
    const have = await idb(page, store)
    check(
      `${label}: the device holds all ${big.counts[key]} ${store}`,
      have === big.counts[key],
      `${have}`
    )
  }
}

/**
 * A TCP relay in front of the app that sends the answers at `state.rate` bytes a second and
 * can freeze them (`state.frozen`). The slow profile cannot stall a download that is already
 * running (Chrome throttles per request, and what its socket has buffered keeps arriving), so
 * the stall test slows and stops the data at the source, where nothing is buffered yet.
 */
async function trickleRelay(targetPort) {
  const state = { rate: Infinity, frozen: false, port: 0 }
  const server = net.createServer((client) => {
    const up = net.connect(targetPort, '127.0.0.1')
    let pending = []
    let upDone = false
    const flush = () => {
      if (state.frozen) return
      let budget = state.rate === Infinity ? Infinity : Math.ceil(state.rate / 10)
      while (pending.length && budget > 0) {
        const chunk = pending[0]
        const part = chunk.length > budget ? chunk.subarray(0, budget) : chunk
        client.write(part)
        budget -= part.length
        if (part.length === chunk.length) pending.shift()
        else pending[0] = chunk.subarray(part.length)
      }
      if (!pending.length && upDone) client.end()
    }
    const timer = setInterval(flush, 100)
    client.on('data', (d) => up.write(d))
    up.on('data', (d) => {
      pending.push(d)
      flush()
    })
    up.on('end', () => (upDone = true))
    const close = () => {
      clearInterval(timer)
      pending = []
      client.destroy()
      up.destroy()
    }
    client.on('close', close)
    up.on('close', () => (upDone = true))
    client.on('error', close)
    up.on('error', close)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  state.port = server.address().port
  state.close = () => server.close()
  return state
}

/** Opens the sync panel, takes a picture, closes it; returns its text (for the log). */
async function panelShot(page, dir, name) {
  try {
    await page.locator('.sync-indicator').first().click()
    await page.locator('.sync-panel').waitFor({ timeout: 10_000 })
    await screenshot(page, dir, name)
    const text = (await page.locator('.sync-panel').innerText()).replace(/\s+/g, ' ').trim()
    await page.locator('.sync-panel .btn-close').click()
    return text
  } catch (err) {
    return `(panel not read: ${err.message.split('\n')[0]})`
  }
}

/** Holds the first pull until released, so a screen can load from the server first. */
async function holdPulls(context) {
  const gate = { held: [], on: true }
  await context.route(/\/api\/sync\/pull/, (route) => {
    if (gate.on) gate.held.push(route)
    else route.fallback().catch(() => {})
  })
  gate.release = () => {
    gate.on = false
    for (const route of gate.held.splice(0)) route.fallback().catch(() => {})
  }
  return gate
}

/** A new device with the app already saved (on a good link): the test is about the data. */
async function freshPhone(browser, base, watch) {
  const phone = await newPhone(browser, watch)
  await countMessages(phone.context)
  await phone.page.goto(`${base}/login`)
  await phone.page.waitForFunction(() => navigator.serviceWorker.controller, null, {
    timeout: 60_000,
  })
  return phone
}

const problems = (label, watch) =>
  check(
    `${label}: no page errors, console errors, error answers or foreign requests`,
    watch.problems.length === 0,
    watch.problems.join(' | ')
  )

// ── Scenarios ────────────────────────────────────────────────────

async function bigSlow({ browser, base, shotDir }, big) {
  const watch = collector(base)
  watch.bad = true
  const phone = await freshPhone(browser, base, watch)
  const { page, context } = phone
  let profile
  try {
    const pulls = await watchPulls(page)
    profile = await startProfile(phone, 'slow', {})
    await loginAdmin(phone, base, big.admin, { waitForSync: false })
    const started = Date.now()
    await page.waitForTimeout(20_000)
    const panel = await panelShot(page, shotDir, 'big-slow-downloading')
    console.log(`  big-slow: sync panel while downloading: ${panel}`)
    check(
      'big-slow: the sync panel says the farm’s data is downloading',
      /Downloading the farm.s data\. Keep the app open\./.test(panel),
      panel
    )
    const finished = await waitUntil(() => downloaded(page), DOWNLOAD_MAX_MS, 2000)
    const took = Date.now() - started
    console.log(
      `  big-slow: download ${finished ? 'finished' : 'NOT finished'} after ${toSec(took)} s`
    )
    for (const [i, p] of pulls.entries()) {
      console.log(
        `  big-slow: pull ${i + 1}: ${p.ended ?? 'running'} after ${toSec((p.endedAt ?? Date.now()) - p.startedAt)} s, ${Math.round(p.wire / 1024)} KB on the wire, ${Math.round(p.body / 1024)} KB of body`
      )
    }
    check('big-slow: the download finishes on the slow link', finished, `${toSec(took)} s`)
    check(
      'big-slow: the browser made exactly one pull request (no restart while bytes arrive)',
      pulls.length === 1,
      `${pulls.length} requests`
    )
    if (finished) {
      check(
        'big-slow: the ready message shows',
        await waitUntil(async () => (await messages(page)).length >= 1, 60_000, 1000)
      )
      await page.waitForTimeout(3000)
      const all = await messages(page)
      check('big-slow: exactly once', all.length === 1, `${all.length} messages`)
      check(
        'big-slow: with both on the device',
        all[0]?.app && all[0]?.pulled,
        JSON.stringify(all[0])
      )
      await deviceHolds(page, big, 'big-slow')
    }
  } finally {
    await profile?.stop().catch(() => {})
    problems('big-slow', watch)
    await context.close()
  }
}

async function bigSlowSave({ browser, base, db, shotDir }, big) {
  const watch = collector(base)
  const phone = await freshPhone(browser, base, watch)
  const { page, context } = phone
  let profile
  try {
    // The cows come from the server on a good link first (the pull waits), then the signal
    // gets slow and the download starts; the milking is saved while it runs.
    const gate = await holdPulls(context)
    await loginAdmin(phone, base, big.admin, { waitForSync: false })
    await page.locator('a[href="/milk"]').first().click()
    await cardOf(page, COW.tag).locator('.litres-input').waitFor({ timeout: 60_000 })
    watch.bad = true
    profile = await startProfile(phone, 'slow', {})
    const pulls = await watchPulls(page)
    const started = Date.now()
    gate.release()
    await page.waitForTimeout(15_000)
    await saveMilk(cardOf(page, COW.tag), COW.litres)
    check('big-slow-save: the milking is saved while the download runs', !(await downloaded(page)))
    const finished = await waitUntil(() => downloaded(page), DOWNLOAD_MAX_MS, 2000)
    console.log(
      `  big-slow-save: download ${finished ? 'finished' : 'NOT finished'} after ${Math.round((Date.now() - started) / 1000)} s, ${pulls.length} pull request(s)`
    )
    check('big-slow-save: the download finishes', finished)
    await profile.stop()
    profile = null
    watch.bad = false
    check('big-slow-save: the queue empties once the signal is good', await drained(page, 150_000))
    const rows = await db.rows(
      `select mr.litres from milk_records mr join animals a on a.id = mr.animal_id
       where a.tag_number = ? and a.farm_id = ? and mr.recording_date = ?`,
      [COW.tag, big.farmId, phoneDate()]
    )
    check(
      'big-slow-save: MariaDB holds the milking exactly once, with the right litres',
      rows.length === 1 && Number(rows[0].litres) === COW.litres,
      JSON.stringify(rows)
    )
    check('big-slow-save: no conflicts', (await idb(page, 'syncConflicts')) === 0)
    await screenshot(page, shotDir, 'big-slow-save-done')
  } finally {
    await profile?.stop().catch(() => {})
    problems('big-slow-save', watch)
    await context.close()
  }
}

async function bigStall({ browser, base }, big) {
  const relay = await trickleRelay(Number(new URL(base).port))
  const through = `http://localhost:${relay.port}`
  const watch = collector(through)
  watch.bad = true
  const phone = await freshPhone(browser, through, watch)
  const { page, context } = phone
  try {
    const pulls = await watchPulls(page)
    relay.rate = (20 * 1000) / 8 // 20 kbit/s, like the slow profile
    await loginAdmin(phone, through, big.admin, { waitForSync: false })
    const flowing = await waitUntil(async () => (pulls[0]?.wire ?? 0) > 20_000, 3 * 60_000, 1000)
    check('big-stall: bytes of the download are arriving', flowing, `${pulls[0]?.wire ?? 0} bytes`)
    // The link dies: the connection stays open, nothing more comes
    relay.frozen = true
    const first = pulls[0]
    const ended = await waitUntil(() => !!first?.endedAt, 5 * 60_000, 1000)
    const quiet = ended ? first.endedAt - first.lastAt : null
    console.log(
      `  big-stall: gave up ${quiet === null ? 'never' : toSec(quiet) + ' s'} after the last bytes (${Math.round(first.wire / 1024)} KB had arrived)`
    )
    check(
      'big-stall: the app gives up about 30 s after the last bytes',
      quiet !== null && quiet >= 25_000 && quiet <= 40_000,
      quiet === null ? 'never' : `${toSec(quiet)} s`
    )
    check(
      'big-stall: the header shows weak signal',
      await waitUntil(async () => (await indicator(page)).includes('weak'), 10_000, 500),
      await indicator(page)
    )
    // The signal comes back: the app tries again after its hold and finishes
    relay.frozen = false
    relay.rate = Infinity
    watch.bad = false
    const finished = await waitUntil(() => downloaded(page), 6 * 60_000, 2000)
    console.log(`  big-stall: ${pulls.length} pull request(s) in all`)
    check('big-stall: the download finishes once the signal is good again', finished)
    if (finished) await deviceHolds(page, big, 'big-stall')
  } finally {
    relay.close()
    problems('big-stall', watch)
    await context.close()
  }
}

async function slice31(ctx) {
  fs.mkdirSync(ctx.shotDir, { recursive: true })
  const { base, db, seed } = ctx

  console.log('\n── the BIG farm')
  const big = await seedBig({ base, db, superToken: seed.superToken })
  console.log(`  seeded: ${JSON.stringify(big.counts)}`)
  const token = await login(base, big.admin)
  const raw = await pullSize(base, token, 'identity')
  const gz = await pullSize(base, token, 'gzip')
  console.log(
    `  full pull: ${(raw.bytes / 1e6).toFixed(2)} MB raw, ${Math.round(gz.bytes / 1024)} KB ${gz.encoding} (ANGORA: 8.4 MB raw, 840 KB gzip)`
  )
  check(
    'BIG farm: its full pull is the size of ANGORA’s (8.4 MB ±20%)',
    Math.abs(raw.bytes - ANGORA_PULL_BYTES) <= ANGORA_PULL_BYTES * 0.2,
    `${raw.bytes} bytes`
  )
  check(
    'BIG farm: gzip-compressed on the wire',
    gz.encoding === 'gzip' && gz.bytes < raw.bytes / 4,
    `${gz.encoding}, ${gz.bytes} bytes`
  )

  // SLICE31_ONLY=bigStall runs one scenario (a faster rerun while developing)
  const only = (process.env.SLICE31_ONLY || '').split(',').filter(Boolean)
  for (const [name, scenario] of Object.entries({ bigSlow, bigSlowSave, bigStall })) {
    if (only.length && !only.includes(name)) continue
    console.log(`\n── ${name}`)
    await avoidBoundary(RUN_MS, name)
    try {
      await scenario(ctx, big)
    } catch (err) {
      check(`${name}: ran to the end`, false, err.message.split('\n')[0])
    }
  }
}

module.exports = { slice31, compressionCheck }
