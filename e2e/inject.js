// Fault injections: prove the problem collector notices what it must (and only that).
// Each kind makes a fake answer for one request and asks the page to send it; the check
// "no problems" then FAILS (exit 1) when the collector catches it, and passes for the one
// kind that is let through on purpose.
//   bad-404, bad-500   an error answer on a bad network profile
//   admin-403-animals  the known-bug request, but from the admin
//   worker-403-detail  the known-bug status on a sub-path (/api/animals/<id>)
//   worker-403-list    the known bug itself: let through, counted (exit 0)
const { check } = require('../scripts/weak-signal-check.cjs')
const { newPhone, loginAdmin, loginWorker, collector } = require('./browser')
const { dataTruth } = require('./dataTruth')

const KINDS = {
  'bad-404': { role: 'admin', bad: true, status: 404, url: '/api/medications' },
  'bad-500': { role: 'admin', bad: true, status: 500, url: '/api/medications' },
  'admin-403-animals': { role: 'admin', bad: false, status: 403, url: '/api/animals?page=1' },
  'worker-403-detail': { role: 'worker', bad: false, status: 403, url: '/api/animals/some-id' },
  'worker-403-list': { role: 'worker', bad: false, status: 403, url: '/api/animals?page=1' },
}

async function inject(kind, ctx) {
  if (kind === 'no-queue') return dataTruth({ ...ctx, only: 'flapping', profileName: 'good' })
  const spec = KINDS[kind]
  if (!spec)
    throw new Error(`Unknown injection ${kind}: ${[...Object.keys(KINDS), 'no-queue'].join(', ')}`)
  const { browser, base, seed } = ctx
  const watch = collector(base, spec.role)
  const phone = await newPhone(browser, watch)
  try {
    if (spec.role === 'worker') await loginWorker(phone, base, seed.worker)
    else await loginAdmin(phone, base, seed.admin)
    watch.bad = spec.bad
    // Exact address (a glob `*` stops at "/" and would let a sub-path reach the real server)
    await phone.context.route(base + spec.url, (route) =>
      route.fulfill({
        status: spec.status,
        contentType: 'application/json',
        body: '{"error":"injected"}',
      })
    )
    const body = await phone.page.evaluate(async (url) => (await fetch(url)).text(), spec.url)
    if (!body.includes('injected')) throw new Error(`inject ${kind}: the fake answer was not used`)
    await phone.page.waitForTimeout(500)
    check(
      `inject ${kind}: the collector found nothing`,
      watch.problems.length === 0,
      watch.problems.join(' | ')
    )
  } finally {
    await phone.context.close()
  }
}

module.exports = { inject }
