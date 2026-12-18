// A phone in the test: Chromium at phone size on the phone's clock, a service worker, the
// problem collector and logins. The network (profiles) is in profiles.js.
const path = require('path')
const { newLink, waitUntil, idb } = require('../scripts/weak-signal-check.cjs')
const { ZONE } = require('./clock')

const VIEWPORT = { width: 412, height: 915 }
// What a failing request looks like in the console; allowed on a bad network only
const NETWORK_NOISE = /net::ERR|Failed to load resource|Network Error|timeout|aborted|cancel/i

// App bugs found by this harness and not fixed here (26.T changes no app code). Each one is
// let through by name and counted, and every run prints the count; when the app is fixed the
// entry goes. Nothing else is let through on a good network.
const KNOWN_APP_BUGS = [
  {
    id: 'worker-403-animals',
    pattern: /status of 403.*\/api\/animals/,
    text: 'A worker without can_manage_animals gets 403 on GET /api/animals when a screen loads the herd (the milk screen does), although sync pull gives every user the animals (readPermission null in server/services/writes/animals.ts)',
  },
]
const knownHits = {}

/**
 * Watches one browser context. Fails the run on: page errors, CSP violations, a request to
 * another host, console errors. On a bad network profile failed /api requests (and the
 * console lines they cause) are allowed; on `good` nothing is.
 */
function collector(base) {
  const host = new URL(base).host
  const state = { bad: false, problems: [] }
  const add = (kind, text) => state.problems.push(`${kind}: ${String(text).slice(0, 240)}`)
  state.attach = (context, page) => {
    page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (e) => {
        console.error(`[csp-violation] ${e.violatedDirective} ${e.blockedURI}`)
      })
    })
    page.on('pageerror', (e) => add('page error', e.message))
    page.on('console', (m) => {
      if (m.type() !== 'error') return
      const text = m.text()
      if (/csp-violation|Content Security Policy/i.test(text)) return add('CSP', text)
      const full = `${text} (${m.location().url})`
      const known = KNOWN_APP_BUGS.find((b) => b.pattern.test(full))
      if (known) {
        knownHits[known.id] = (knownHits[known.id] || 0) + 1
        return
      }
      if (state.bad && NETWORK_NOISE.test(text)) return
      add('console error', full)
    })
    context.on('request', (r) => {
      const url = new URL(r.url())
      if (!/^https?:$/.test(url.protocol)) return
      if (url.host !== host) add('request to another host', r.url())
    })
    context.on('requestfailed', (r) => {
      const { pathname } = new URL(r.url())
      const reason = r.failure()?.errorText ?? ''
      // The test leaves a page as soon as its screen has shown, which cancels what still loads
      if (reason === 'net::ERR_ABORTED') return
      if (state.bad && pathname.startsWith('/api/')) return
      add('request failed', `${r.method()} ${r.url()} ${reason}`)
    })
  }
  return state
}

/** The options `session()` of weak-signal-check takes: admin or worker login on the phone. */
const phoneOptions = (login, watch) => ({
  user: login.username,
  password: login.password,
  farm: login.farm,
  viewport: VIEWPORT,
  timezoneId: ZONE,
  attach: watch.attach,
})

/** A new phone with the network wrapper, not logged in yet. */
async function newPhone(browser, watch) {
  const context = await browser.newContext({ viewport: VIEWPORT, timezoneId: ZONE })
  const page = await context.newPage()
  watch.attach(context, page)
  const link = await newLink(context)
  return { context, page, link }
}

async function afterLogin(page, base) {
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20_000 })
  await page.waitForFunction(() => navigator.serviceWorker.controller, null, { timeout: 30_000 })
  const synced = await waitUntil(
    async () => !!(await idb(page, 'syncMeta', 'lastPullTimestamp')),
    60_000
  )
  if (!synced) throw new Error(`First sync of ${base} did not finish`)
}

async function loginAdmin({ page }, base, { username, password, farm }) {
  await page.goto(`${base}/login`)
  await page.fill('.farm-code-input', farm)
  await page.fill('.login-form input[autocomplete="username"]', username)
  await page.fill('.login-form input[type="password"]', password)
  await page.click('.login-form button[type="submit"]')
  await afterLogin(page, base)
}

async function loginWorker({ page }, base, { username, pin, farm }) {
  await page.goto(`${base}/login`)
  await page.fill('.farm-code-input', farm)
  await page.locator('.login-tab').nth(1).click()
  await page.fill('.login-form input[autocomplete="username"]', username)
  for (const digit of pin) await page.click(`.pin-key:text-is("${digit}")`)
  await page.click('.login-form button[type="submit"]')
  await afterLogin(page, base)
}

const screenshot = (page, dir, name) => page.screenshot({ path: path.join(dir, `${name}.png`) })

module.exports = {
  KNOWN_APP_BUGS,
  knownHits,
  collector,
  phoneOptions,
  newPhone,
  loginAdmin,
  loginWorker,
  screenshot,
}
