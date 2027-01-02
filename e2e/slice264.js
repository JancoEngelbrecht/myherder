// Slice 26.4: the device says it is ready to work without signal only when the app and the
// farm's data are both saved on it, once per worker per farm, never on a form; the sync
// panel tells the truth before and after; after "ready" the app opens and works offline.
const { check, saveMilk, cardOf, drained, waitUntil } = require('../scripts/weak-signal-check.cjs')
const { SCREENS } = require('./screens')
const { newPhone, loginAdmin, loginWorker, collector, screenshot } = require('./browser')
const { startProfile } = require('./profiles')
const { phoneDate, avoidBoundary } = require('./clock')
const { mustApi } = require('./http')
const { login } = require('./seed')

const MESSAGE = /This device is ready|Hierdie toestel is reg/
const OFFLINE_COW = { tag: 'C088', litres: 12.5 }
const FARM2 = { code: 'E2E2', name: 'E2E Farm Two', tags: ['F001', 'F002', 'F003', 'F004', 'F005'] }

/**
 * Notes every "ready" message the moment it appears, with what was on the device then:
 * the app (a controlling service worker) and the open farm's finished download. Kept in
 * sessionStorage, so the count survives reloads of the same tab.
 */
function countMessages(context) {
  return context.addInitScript((pattern) => {
    const KEY = '__readyMessages'
    const re = new RegExp(pattern)
    const read = () => JSON.parse(sessionStorage.getItem(KEY) || '[]')
    async function farmPulled() {
      const name = `myherder_db_${localStorage.getItem('farm_id')}`
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(name)
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })
      try {
        return await new Promise((resolve) => {
          const req = db.transaction('syncMeta').objectStore('syncMeta').get('lastPullTimestamp')
          req.onsuccess = () => resolve(!!req.result?.value)
          req.onerror = () => resolve(false)
        })
      } finally {
        db.close()
      }
    }
    async function note() {
      const list = read()
      const i = list.length
      list.push({
        at: Date.now(),
        path: location.pathname,
        banner: !!document.querySelector('.banner-update'),
        app: !!navigator.serviceWorker?.controller,
        pulled: null,
      })
      sessionStorage.setItem(KEY, JSON.stringify(list))
      const pulled = await farmPulled().catch(() => false)
      const now = read()
      now[i].pulled = pulled
      sessionStorage.setItem(KEY, JSON.stringify(now))
    }
    new MutationObserver((changes) => {
      for (const change of changes) {
        for (const node of change.addedNodes) {
          if (node.nodeType === 1 && node.classList.contains('toast') && re.test(node.textContent))
            note()
        }
      }
    }).observe(document, { childList: true, subtree: true })
  }, MESSAGE.source)
}

const messages = (page) =>
  page.evaluate(() => JSON.parse(sessionStorage.getItem('__readyMessages') || '[]'))

/** The SyncPanel's "work without signal" line; `shot` = { dir, name }: a screenshot of the open panel. */
async function panelLine(page, shot) {
  await page.locator('.sync-indicator').first().click()
  const line = page.locator('[data-test="offline-ready"]')
  const text = (await line.innerText({ timeout: 5000 })).replace(/\s+/g, ' ').trim()
  if (shot) {
    await page.waitForTimeout(600) // the panel slides up
    await screenshot(page, shot.dir, shot.name)
  }
  await page.locator('.sync-panel .btn-close').click()
  await page
    .locator('.sync-panel')
    .waitFor({ state: 'detached', timeout: 5000 })
    .catch(() => {})
  return text
}
const saysReady = (line) => /Ready$/.test(line)
// Phase 36.1: not ready names each missing part on its own line (en.json sync.offlinePart*)
const APP_PART =
  /The app isn't saved on this device yet|Saving the app on this device|Saving the app on this device failed|This browser can't save the app/
const FARM_PART = /The farm's data hasn't finished downloading/
const saysNotYet = (line) => !saysReady(line) && (APP_PART.test(line) || FARM_PART.test(line))
/** Not ready, and only the farm data is missing (the app is saved). */
const onlyFarmMissing = (line) => saysNotYet(line) && FARM_PART.test(line) && !APP_PART.test(line)
/** Not ready, and only the app is missing (the farm data is on the device). */
const onlyAppMissing = (line) => saysNotYet(line) && APP_PART.test(line) && !FARM_PART.test(line)

/** Holds sync pulls (the first `max`, or all) until released. */
async function holdPulls(context, max = Infinity) {
  const gate = { held: [], seen: 0, on: true }
  await context.route(/\/api\/sync\/pull/, (route) => {
    if (gate.on && gate.seen++ < max) gate.held.push(route)
    else route.fallback().catch(() => {})
  })
  gate.release = () => {
    gate.on = false
    for (const route of gate.held.splice(0)) route.fallback().catch(() => {})
  }
  return gate
}

/** A table (count, or all rows) of one farm's database on the device. */
function farmRows(page, farmId, store, key) {
  return page.evaluate(
    async ({ name, store, key }) => {
      if (!(await indexedDB.databases()).some((d) => d.name === name)) return null
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(name)
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })
      try {
        return await new Promise((resolve, reject) => {
          const os = db.transaction(store).objectStore(store)
          const req = key ? os.get(key) : os.getAll()
          req.onsuccess = () => resolve(req.result ?? null)
          req.onerror = () => reject(req.error)
        })
      } finally {
        db.close()
      }
    },
    { name: `myherder_db_${farmId}`, store, key }
  )
}
const pulled = async (page, farmId) =>
  !!(await farmRows(page, farmId, 'syncMeta', 'lastPullTimestamp').catch(() => null))?.value

async function logout(page, base) {
  await page.goto(`${base}/profile`)
  await page.locator('.logout-item').click()
  await page.locator('.dialog .btn-danger').click()
  await page.waitForURL((u) => u.pathname.startsWith('/login'), { timeout: 20_000 })
}

// ── Scenarios ────────────────────────────────────────────────────

/** A new device: app saved first, data held back; then works offline after "ready". */
async function fresh({ browser, base, db, seed, shotDir }) {
  const watch = collector(base)
  const phone = await newPhone(browser, watch)
  const { context } = phone
  let page = phone.page
  try {
    await countMessages(context)
    const gate = await holdPulls(context)
    await loginAdmin(phone, base, seed.admin, { waitForSync: false })
    await page.waitForFunction(() => navigator.serviceWorker.controller, null, { timeout: 30_000 })
    await page.waitForTimeout(4000)
    check('fresh: app saved, farm data not yet: no message', (await messages(page)).length === 0)
    const before = await panelLine(page)
    check('fresh: SyncPanel says only the farm data is missing', onlyFarmMissing(before), before)

    gate.release()
    check(
      'fresh: the message shows when the data is saved',
      await waitUntil(async () => (await messages(page)).length >= 1, 60_000)
    )
    await page.waitForTimeout(500)
    const [first, ...more] = await messages(page)
    check('fresh: exactly once', more.length === 0, `${more.length + 1} messages`)
    check(
      'fresh: only when the app and the farm data were both on the device',
      first?.app === true && first?.pulled === true,
      JSON.stringify(first)
    )
    await screenshot(page, shotDir, 'ready-message')
    const after = await panelLine(page)
    check('fresh: SyncPanel says ready', saysReady(after), after)

    await page.goto(`${base}/animals`)
    await page.goto(`${base}/`)
    await page.reload()
    await page.waitForTimeout(4000)
    check(
      'fresh: not again on the next screens or after a reload',
      (await messages(page)).length === 1
    )

    await page.close()
    page = await context.newPage()
    watch.attach(context, page)
    await page.goto(`${base}/`)
    await page.locator('.greeting-text strong').waitFor({ timeout: 20_000 })
    await page.waitForTimeout(4000)
    check('fresh: no message on the second visit', (await messages(page)).length === 0)

    // No signal at all, app closed and opened again: everything still opens
    watch.bad = true
    await context.setOffline(true)
    await page.close()
    page = await context.newPage()
    watch.attach(context, page)
    for (const screen of SCREENS) {
      await page.goto(`${base}${screen.url(seed)}`)
      const ok = await waitUntil(() => screen.shown(page, seed).catch(() => false), 20_000, 100)
      check(`fresh, no signal after "ready": ${screen.name} opens with its data`, ok)
    }
    await page.goto(`${base}/milk`)
    await saveMilk(cardOf(page, OFFLINE_COW.tag), OFFLINE_COW.litres)
    await context.setOffline(false)
    check('fresh: the milking saved without signal is sent', await drained(page, 120_000))
    const rows = await db.rows(
      `select mr.litres from milk_records mr join animals a on a.id = mr.animal_id
       where a.tag_number = ? and mr.recording_date = ?`,
      [OFFLINE_COW.tag, phoneDate()]
    )
    check(
      'fresh: it is in MariaDB once, with the right litres',
      rows.length === 1 && Number(rows[0].litres) === OFFLINE_COW.litres,
      JSON.stringify(rows)
    )
  } finally {
    check(
      'fresh: no page errors, console errors, error answers or foreign requests',
      watch.problems.length === 0,
      watch.problems.join(' | ')
    )
    await context.close()
  }
}

/** The data first, one app file held back: still not ready. */
async function appLast({ browser, base, seed, shotDir }) {
  const watch = collector(base, 'worker')
  const phone = await newPhone(browser, watch)
  const { page, context } = phone
  try {
    await countMessages(context)
    // A file only the service worker asks for (the page loads it on the analytics
    // screen): the analytics bundle (vite.config.js screenBundle)
    let held = null
    // Phase 36.1: then the file fails every try until the panel has said "failed"
    let failing = false
    await context.route(/\/assets\/analytics-[^/]*\.js/, (route) => {
      if (!held) held = route
      else if (failing) route.abort('connectionfailed').catch(() => {})
      else route.fallback().catch(() => {})
    })
    await loginWorker(phone, base, seed.worker, { waitForSync: false })
    check(
      'app last: the farm data is saved first',
      await waitUntil(() => pulled(page, seed.farmId), 60_000)
    )
    check('app last: one app file is held back', !!held)
    await page.waitForTimeout(4000)
    const app = await page.evaluate(
      async () => !!(await navigator.serviceWorker.getRegistration())?.active
    )
    check('app last: the app is not saved yet', !app)
    check('app last: no message', (await messages(page)).length === 0)
    const before = await panelLine(page)
    check('app last: SyncPanel says only the app is missing', onlyAppMissing(before), before)

    // Phase 36.1 (Kirslee, 2026-12-30): the save breaks off. The install gives up on the
    // file after its tries, the panel says it failed and why; keepSavingApp's retries keep
    // failing until the file gets through again
    watch.allowFailed.push(/^\/assets\/analytics-[^/]*\.js$/)
    failing = true
    await held?.abort('connectionfailed').catch(() => {})
    // Review 36.1: the panel stays closed while the install runs (a quiet device: no
    // screen change, no panel). Wait until the browser dropped the failed registration,
    // asking the browser only (that runs none of the app's checks), then open it once.
    const dropped = await waitUntil(
      () => page.evaluate(async () => !(await navigator.serviceWorker.getRegistration())),
      60_000,
      250
    )
    check('app last: the browser dropped the failed save', dropped)
    const failedLine = await panelLine(page, { dir: shotDir, name: 'panel-save-failed' })
    check(
      'app last: a save that broke off while nobody looked: SyncPanel says it failed, with the reason',
      /Saving the app on this device failed.*\(install\)/.test(failedLine),
      failedLine
    )
    failing = false
    check(
      'app last: the message once a retry saved the app',
      await waitUntil(async () => (await messages(page)).length === 1, 120_000)
    )
    const after = await panelLine(page)
    check('app last: then SyncPanel says ready', saysReady(after), after)
    const [first] = await messages(page)
    check('app last: with both on the device', first?.app && first?.pulled, JSON.stringify(first))
  } finally {
    check(
      'app last: no page errors, console errors, error answers or foreign requests',
      watch.problems.length === 0,
      watch.problems.join(' | ')
    )
    await context.close()
  }
}

/**
 * The slow profile (2 s latency, 20 kbit/s): no message before the download really
 * finished, however long that takes; once it has (on slow, or after the signal is back), one.
 */
async function slow({ browser, base, seed }) {
  const watch = collector(base, 'worker')
  watch.bad = true
  const phone = await newPhone(browser, watch)
  const { page, context } = phone
  let profile
  try {
    await countMessages(context)
    await page.goto(`${base}/login`)
    await page.waitForFunction(() => navigator.serviceWorker.controller, null, { timeout: 60_000 })
    profile = await startProfile(phone, 'slow', {})
    await loginWorker(phone, base, seed.worker, { waitForSync: false })
    const started = Date.now()
    await waitUntil(async () => (await messages(page)).length > 0, 4 * 60_000, 2000)
    const onSlow = await messages(page)
    const finishedOnSlow = await pulled(page, seed.farmId)
    console.log(
      `  slow: download ${finishedOnSlow ? 'finished' : 'not finished'} after ${Math.round((Date.now() - started) / 1000)} s`
    )
    check(
      'slow: the download finishes on the slow link (the small farm)',
      finishedOnSlow,
      'not finished'
    )
    check(
      'slow: no message before the app and the data were both saved',
      onSlow.every((m) => m.app && m.pulled),
      JSON.stringify(onSlow)
    )
    if (!finishedOnSlow) {
      const line = await panelLine(page)
      check(
        'slow: SyncPanel says the farm data is missing while the download is unfinished',
        saysNotYet(line) && FARM_PART.test(line),
        line
      )
    }
    await profile.stop()
    profile = null
    check(
      'slow: the message once the data is really saved',
      await waitUntil(async () => (await messages(page)).length === 1, 4 * 60_000, 2000)
    )
    const all = await messages(page)
    check('slow: exactly once', all.length === 1, `${all.length} messages`)
    check('slow: with both on the device', all[0]?.app && all[0]?.pulled, JSON.stringify(all[0]))
  } finally {
    await profile?.stop().catch(() => {})
    check(
      'slow: no page errors, console errors, error answers or foreign requests',
      watch.problems.length === 0,
      watch.problems.join(' | ')
    )
    await context.close()
  }
}

/** Straight to the milk screen: nothing there; after leaving it, once. Then a shared device. */
async function milkFirst({ browser, base, seed }) {
  const watch = collector(base, 'worker')
  const phone = await newPhone(browser, watch)
  const { page, context } = phone
  try {
    await countMessages(context)
    const gate = await holdPulls(context)
    await loginWorker(phone, base, seed.milker, { waitForSync: false })
    // Before the first download this worker has no cows to show yet: the screen just opens
    await page.goto(`${base}/milk`)
    await page.waitForTimeout(2000)
    gate.release()
    await waitUntil(() => pulled(page, seed.farmId), 60_000)
    check(
      'milk first: the cows appear on the milk screen once the data is here',
      await waitUntil(async () => (await page.locator('.milk-entry-card').count()) > 0, 30_000)
    )
    await page.waitForTimeout(6000)
    check('milk first: no message on the milk screen', (await messages(page)).length === 0)
    await page.locator('.bottom-nav a[href="/"]').first().click()
    check(
      'milk first: the message after leaving it',
      await waitUntil(async () => (await messages(page)).length === 1, 15_000)
    )
    const [first] = await messages(page)
    check('milk first: shown on the dashboard', first?.path === '/', first?.path)

    // A shared device: another worker gets it once too, the first one not again
    await logout(page, base)
    await loginWorker(phone, base, seed.worker)
    check(
      'shared device: the second worker gets the message once',
      await waitUntil(async () => (await messages(page)).length === 2, 30_000)
    )
    await logout(page, base)
    await loginWorker(phone, base, seed.milker)
    await page.waitForTimeout(6000)
    check(
      'shared device: the first worker does not get it again',
      (await messages(page)).length === 2
    )
    const line = await panelLine(page)
    check('shared device: SyncPanel says ready', saysReady(line), line)
  } finally {
    check(
      'milk first: no page errors, console errors, error answers or foreign requests',
      watch.problems.length === 0,
      watch.problems.join(' | ')
    )
    await context.close()
  }
}

/** A second farm in a group with the first, the same admin username, a few animals. */
async function secondFarm(base, seed) {
  const created = await mustApi(base, '/api/farms', {
    method: 'POST',
    token: seed.superToken,
    body: {
      name: FARM2.name,
      code: FARM2.code,
      admin_username: seed.admin.username,
      admin_password: seed.admin.password,
      admin_full_name: 'E2E Admin',
    },
  })
  const farmId = created.json.farm.id
  await mustApi(base, '/api/farm-groups', {
    method: 'POST',
    token: seed.superToken,
    body: { name: 'E2E group', farm_ids: [seed.farmId, farmId] },
  })
  const token = await login(base, { ...seed.admin, farm: FARM2.code })
  await mustApi(base, '/api/animals/batch', {
    method: 'POST',
    token,
    body: {
      defaults: { sex: 'female', status: 'active', life_phase_override: 'cow' },
      tags: FARM2.tags,
    },
  })
  return farmId
}

/** Switching farms, also while a download of the first farm is still running. */
async function farmSwitch({ browser, base, seed }) {
  const farm2 = await secondFarm(base, seed)
  const watch = collector(base)
  const phone = await newPhone(browser, watch)
  const { page, context } = phone
  try {
    await countMessages(context)
    await loginAdmin(phone, base, seed.admin)
    await waitUntil(async () => (await messages(page)).length === 1, 30_000)
    check('switch: the first farm’s message', (await messages(page)).length === 1)

    // A download of the first farm hangs; the farm is switched meanwhile
    watch.bad = true // the held download is cancelled by the switch
    const gate = await holdPulls(context, 1)
    await page.locator('.sync-indicator').first().click()
    await page.locator('.sync-panel .panel-actions .btn-primary').click()
    await waitUntil(async () => gate.held.length === 1, 15_000)
    await page.locator('.sync-panel .btn-close').click()
    await page.locator('.farm-switcher').click()
    await page.locator('.farm-option', { hasText: FARM2.name }).click()
    check(
      'switch: the second farm downloads its data at once',
      await waitUntil(() => pulled(page, farm2), 30_000)
    )
    gate.release()
    await page.waitForTimeout(3000)
    const tags = ((await farmRows(page, farm2, 'animals')) || []).map((a) => a.tag_number).sort()
    check(
      'switch: the second farm holds only its own animals',
      tags.join() === FARM2.tags.join(),
      tags.slice(0, 8).join()
    )
    const firstTags = ((await farmRows(page, seed.farmId, 'animals')) || []).map(
      (a) => a.tag_number
    )
    check(
      'switch: the first farm has none of the second farm’s animals',
      firstTags.length > 0 && !firstTags.some((t) => FARM2.tags.includes(t)),
      `${firstTags.length} animals`
    )
    check(
      'switch: the second farm’s message, once',
      await waitUntil(async () => (await messages(page)).length === 2, 15_000)
    )
    const line = await panelLine(page)
    check('switch: SyncPanel says ready for the second farm', saysReady(line), line)

    await page.locator('.farm-switcher').click()
    await page.locator('.farm-option', { hasText: 'E2E Farm' }).first().click()
    await page.waitForTimeout(6000)
    check('switch: back on the first farm, no message again', (await messages(page)).length === 2)
  } finally {
    check(
      'switch: no page errors, console errors, error answers or foreign requests',
      watch.problems.length === 0,
      watch.problems.join(' | ')
    )
    await context.close()
  }
}

async function slice264(ctx) {
  require('fs').mkdirSync(ctx.shotDir, { recursive: true })
  for (const [name, scenario] of Object.entries({ fresh, appLast, slow, milkFirst, farmSwitch })) {
    console.log(`\n── ${name}`)
    await avoidBoundary(10 * 60_000, name)
    try {
      await scenario(ctx)
    } catch (err) {
      check(`${name}: ran to the end`, false, err.message.split('\n')[0])
    }
  }
}

module.exports = { slice264, countMessages, messages }
