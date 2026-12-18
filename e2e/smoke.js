// Gate F: the main screens through the production stack on a good connection. Each shows
// its seeded data (not just a page); one milking is saved and found in MariaDB.
const fs = require('fs')
const { check, waitUntil, saveMilk, cardOf, drained } = require('../scripts/weak-signal-check.cjs')
const { SCREENS } = require('./screens')
const { newPhone, loginAdmin, loginWorker, collector, screenshot } = require('./browser')
const { phoneDate, phoneSession, avoidBoundary } = require('./clock')

const WORKER_COW = { tag: 'C051', litres: 13.5 }

// Screens without a number to compare: they show the user or the admin tools
const EXTRA = [
  {
    name: 'Analytics',
    url: '/analytics',
    shown: async (page, seed) =>
      (await page.locator('.kpi-card').count()) >= 4 &&
      (await page.locator('.kpi-compare', { hasText: String(seed.inMilk) }).count()) >= 1,
  },
  {
    name: 'Settings',
    url: '/settings',
    shown: async (page) => (await page.locator('.settings-item').count()) >= 5,
  },
  {
    name: 'Profile',
    url: '/profile',
    shown: async (page) =>
      (await page.locator('.profile-name').first().innerText()).trim() === 'E2E Admin',
  },
]

async function adminScreens({ browser, base, seed, shotDir }) {
  const watch = collector(base)
  const phone = await newPhone(browser, watch)
  const { page } = phone
  try {
    await loginAdmin(phone, base, seed.admin)
    check(
      'smoke: admin password login lands on the app',
      !page.url().includes('/login'),
      page.url()
    )
    const screens = [...SCREENS.map((s) => ({ ...s, url: s.url(seed) })), ...EXTRA]
    for (const screen of screens) {
      await page.goto(`${base}${screen.url}`)
      const ok = await waitUntil(() => screen.shown(page, seed).catch(() => false), 20_000, 100)
      check(`smoke: ${screen.name} shows its seeded data`, ok)
      await screenshot(page, shotDir, screen.name.toLowerCase().replace(/\W+/g, '-'))
    }
  } finally {
    check(
      'smoke (admin): no page errors, console errors, CSP violations or foreign requests',
      watch.problems.length === 0,
      watch.problems.join(' | ')
    )
    await phone.context.close()
  }
}

async function workerMilking({ browser, base, db, seed, shotDir }) {
  // A session change between the save and the check would fail it for no reason
  await avoidBoundary(2 * 60_000, 'smoke: the worker milking')
  const watch = collector(base, 'worker')
  const phone = await newPhone(browser, watch)
  const { page } = phone
  try {
    await loginWorker(phone, base, seed.worker)
    check('smoke: worker PIN login lands on the app', !page.url().includes('/login'), page.url())
    await page.goto(`${base}/`)
    const greeted = await waitUntil(
      () =>
        page
          .locator('.greeting-text strong')
          .innerText()
          .then((t) => t.trim() === 'Sipho')
          .catch(() => false),
      15_000,
      100
    )
    check('smoke: the dashboard greets the worker', greeted)
    check(
      'smoke: no analytics for the worker',
      (await page.locator('a[href="/analytics"]').count()) === 0
    )
    await page.goto(`${base}/milk`)
    const listed = await waitUntil(
      async () => (await page.locator('.milk-entry-card').count()) === seed.inMilk,
      20_000,
      100
    )
    check('smoke: the worker sees every cow in milk', listed)
    await saveMilk(cardOf(page, WORKER_COW.tag), WORKER_COW.litres)
    await screenshot(page, shotDir, 'worker-milk-saved')
    check('smoke: the milking is sent', await drained(page, 30_000))
    const rows = await db.rows(
      `select mr.litres, mr.session, mr.recording_date, mr.recorded_by from milk_records mr
       join animals a on a.id = mr.animal_id where a.tag_number = ? and mr.recording_date = ?`,
      [WORKER_COW.tag, phoneDate()]
    )
    check('smoke: MariaDB holds exactly one such milking', rows.length === 1, `${rows.length} rows`)
    const [row] = rows
    check(
      'smoke: with the right litres, session and recorder',
      row &&
        Number(row.litres) === WORKER_COW.litres &&
        row.session === phoneSession() &&
        row.recorded_by === seed.workerId,
      JSON.stringify(row)
    )
  } finally {
    check(
      'smoke (worker): no page errors, console errors, CSP violations or foreign requests',
      watch.problems.length === 0,
      watch.problems.join(' | ')
    )
    await phone.context.close()
  }
}

async function smoke(ctx) {
  fs.mkdirSync(ctx.shotDir, { recursive: true })
  console.log('\n── smoke')
  await adminScreens(ctx)
  await workerMilking(ctx)
}

module.exports = { smoke }
