// A phone in the test: Chromium at phone size on the phone's clock, a service worker, the
// problem collector and logins. The network (profiles) is in profiles.js.
const path = require('path')
const { newLink, waitUntil, idb } = require('../scripts/weak-signal-check.cjs')
const { ZONE } = require('./clock')
const { contextOptions, applyCheapPhone } = require('./cheapPhone')

const VIEWPORT = { width: 412, height: 915 }
// A request that got no answer shows in the console like this; allowed on a bad network only
const NO_ANSWER = /net::ERR|Network Error|timeout/i
// An HTTP error answer: the response listener judges these (it also sees the service worker)
const ANSWER_LINE = /Failed to load resource: the server responded with a status/

// App bugs found by this harness and not fixed here (26.T changes no app code). Each one is
// let through by name, narrowly: { id, role, method, pathname, status, text }, and counted;
// every run prints the count, and when the app is fixed the entry goes. None at the moment.
const KNOWN_APP_BUGS = []
const knownHits = {}

/**
 * Watches one browser context. Fails the run on: page errors, CSP violations, a request to
 * another host, console errors, and any HTTP 4xx/5xx answer from the app on every profile
 * (the response listener also sees what the service worker asks). On a bad network profile
 * only requests that got no answer (net::ERR_*) on /api, and the console lines they cause,
 * are allowed. A scenario that makes an error answer on purpose lists it in `allowStatus`,
 * a request it makes fail on purpose in `allowFailed`.
 * `role` is who is logged in (a known bug names the role it is let through for).
 */
function collector(base, role = 'admin') {
  const host = new URL(base).host
  // allowFailed: path patterns of requests a scenario makes fail on purpose (route.abort)
  const state = { bad: false, role, leaving: false, allowStatus: [], allowFailed: [], problems: [] }
  // When each request started and when the test last left a page: a request cut off by
  // leaving may report its failure well after the 500 ms below on a busy machine
  const startedAt = new WeakMap()
  let leftAt = 0
  const add = (kind, text) => state.problems.push(`${kind}: ${String(text).slice(0, 240)}`)
  state.attach = (context, page) => {
    page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (e) => {
        console.error(`[csp-violation] ${e.violatedDirective} ${e.blockedURI}`)
      })
    })
    // Leaving a page cancels what still loads: that is the test's doing, not the app's
    for (const method of ['goto', 'reload']) {
      const original = page[method].bind(page)
      page[method] = async (...args) => {
        leftAt = Date.now()
        state.leaving = true
        try {
          return await original(...args)
        } finally {
          setTimeout(() => (state.leaving = false), 500)
        }
      }
    }
    page.on('pageerror', (e) => add('page error', e.message))
    page.on('console', (m) => {
      if (m.type() !== 'error') return
      const text = m.text()
      if (/csp-violation|Content Security Policy/i.test(text)) return add('CSP', text)
      if (ANSWER_LINE.test(text)) return // judged by the response listener
      if (state.bad && NO_ANSWER.test(text)) return
      add('console error', `${text} (${m.location().url})`)
    })
    context.on('request', (r) => {
      startedAt.set(r, Date.now())
      const url = new URL(r.url())
      if (!/^https?:$/.test(url.protocol)) return
      if (url.host !== host) add('request to another host', r.url())
    })
    context.on('requestfailed', (r) => {
      const { pathname } = new URL(r.url())
      const reason = r.failure()?.errorText ?? ''
      if (reason === 'net::ERR_ABORTED' && state.leaving) return
      if (reason === 'net::ERR_ABORTED' && (startedAt.get(r) ?? Infinity) <= leftAt) return
      // Includes ERR_ABORTED: the app's own timeouts (8 s writes, 15 s reads) cancel a request
      // that gets no answer, which is right on a bad network. On a good one it fails the run.
      if (state.bad && pathname.startsWith('/api/') && reason.startsWith('net::ERR_')) return
      if (state.allowFailed.some((re) => re.test(pathname))) return
      add('request failed', `${r.method()} ${r.url()} ${reason}`)
    })
    context.on('response', (r) => {
      const status = r.status()
      const url = new URL(r.url())
      if (status < 400 || url.host !== host) return
      const known = KNOWN_APP_BUGS.find(
        (b) =>
          b.role === state.role &&
          b.method === r.request().method() &&
          b.pathname === url.pathname &&
          b.status === status
      )
      if (known) {
        knownHits[known.id] = (knownHits[known.id] || 0) + 1
        return
      }
      if (state.allowStatus.includes(status) && url.pathname.startsWith('/api/')) return
      add('error answer', `${status} ${r.request().method()} ${r.url()}`)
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
  const context = await browser.newContext({
    viewport: VIEWPORT,
    timezoneId: ZONE,
    ...contextOptions(),
  })
  const page = await context.newPage()
  await applyCheapPhone(context, page)
  watch.attach(context, page)
  const link = await newLink(context)
  return { context, page, link }
}

async function afterLogin(page, base, { waitForSync = true } = {}) {
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20_000 })
  if (!waitForSync) return
  await page.waitForFunction(() => navigator.serviceWorker.controller, null, { timeout: 30_000 })
  const synced = await waitUntil(
    async () => !!(await idb(page, 'syncMeta', 'lastPullTimestamp')),
    60_000
  )
  if (!synced) throw new Error(`First sync of ${base} did not finish`)
}

async function loginAdmin({ page }, base, { username, password, farm }, opts) {
  await page.goto(`${base}/login`)
  await page.fill('.farm-code-input', farm)
  await page.fill('.login-form input[autocomplete="username"]', username)
  await page.fill('.login-form input[type="password"]', password)
  await page.click('.login-form button[type="submit"]')
  await afterLogin(page, base, opts)
}

async function loginWorker({ page }, base, { username, pin, farm }, opts) {
  await page.goto(`${base}/login`)
  await page.fill('.farm-code-input', farm)
  await page.locator('.login-tab').nth(1).click()
  await page.fill('.login-form input[autocomplete="username"]', username)
  for (const digit of pin) await page.click(`.pin-key:text-is("${digit}")`)
  await page.click('.login-form button[type="submit"]')
  await afterLogin(page, base, opts)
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
