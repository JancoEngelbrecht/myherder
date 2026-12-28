#!/usr/bin/env node
// Phase 26.T: end-to-end test on the production stack in Docker.
//
// MariaDB 11.4 + the compiled server (dist/, NODE_ENV=production) serving the built client,
// real CSP, a seeded farm; Playwright at phone size through five network profiles (good,
// offline, hanging, slow, flapping). Data truth is read from MariaDB.
//
//   npm run test:prod-e2e                  everything: smoke, data truth, slices 26.1-26.4, 25, 27, 28, 29 and 31, baseline
//   npm run test:prod-e2e -- --smoke       gate F: the main screens + one milking checked in MariaDB
//   npm run test:prod-e2e -- --data-truth  gate E: milkings under flapping / offline, read from MariaDB
//   npm run test:prod-e2e -- --inject <kind>  a fault injection that the collector must catch (exit 1), see e2e/inject.js
//   npm run test:prod-e2e -- --slice 26.1  the scenarios of one slice (26.1, 26.2, 26.3, 26.4, 25, 27, 28, 29 or 31), data check in MariaDB
//   npm run test:prod-e2e -- --update-from origin/main   phones on that version, with unsent work, get this one
//   npm run test:prod-e2e -- --profile slow   the baseline for one network profile only
//   --dist <folder>   test a ready client build instead of building from the source
//   --seed <n>        seed of the flapping profile (printed on every run)
//   --write-baseline  write plans/phase-26-reports/26.T-baseline.md
//   --shots <slice>   folder of the screenshots under plans/phase-26-reports/screens/ (default 26.T)
//   --keep            leave the stack up (prints the address); `--down` removes it
//
// Needs Docker and Playwright's Chromium (npx playwright install chromium). The stack,
// its volume, network and images are removed at the end, also when the run fails or is
// stopped with Ctrl+C. PROD_E2E_BREAK=delete-milking is a test hook that proves the data
// check notices a lost milking (it takes one out of MariaDB before the check).
const fs = require('fs')
const net = require('net')
const path = require('path')
const stack = require('../e2e/stack')
const { waitForDb } = require('../e2e/db')
const { seed } = require('../e2e/seed')
const { api } = require('../e2e/http')
const { results } = require('./weak-signal-check.cjs')
const { smoke } = require('../e2e/smoke')
const { dataTruth } = require('../e2e/dataTruth')
const { SLICES, runSlice } = require('../e2e/slices')
const { baseline } = require('../e2e/baseline')
const { inject } = require('../e2e/inject')
const { updateTest } = require('../e2e/update')
const { compressionCheck } = require('../e2e/slice31')
const { PROFILES } = require('../e2e/profiles')
const { writeBaseline } = require('../e2e/report')
const { phoneDate } = require('../e2e/clock')
const { KNOWN_APP_BUGS, knownHits } = require('../e2e/browser')

const ROOT = path.resolve(__dirname, '..')
const REPORTS = path.join(ROOT, 'plans', 'phase-26-reports')

function parseArgs(argv) {
  const opts = { slices: [], profiles: [] }
  const value = () => argv[++i]
  let i = 0
  for (; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--smoke') opts.smoke = true
    else if (arg === '--data-truth') opts.dataTruth = true
    else if (arg === '--inject') opts.inject = value()
    else if (arg === '--update-from') opts.updateFrom = value()
    else if (arg === '--slice') opts.slices.push(value())
    else if (arg === '--profile') opts.profiles.push(value())
    else if (arg === '--dist') opts.dist = path.resolve(value())
    else if (arg === '--seed') opts.seed = Number(value())
    else if (arg === '--shots') opts.shots = value()
    else if (arg === '--keep') opts.keep = true
    else if (arg === '--down') opts.down = true
    else if (arg === '--write-baseline') opts.writeBaseline = true
    else throw new Error(`Unknown option: ${arg}`)
  }
  for (const id of opts.slices)
    if (!SLICES[id]) throw new Error(`Unknown slice ${id}: ${Object.keys(SLICES).join(', ')}`)
  for (const name of opts.profiles)
    if (!PROFILES.includes(name)) throw new Error(`Unknown profile ${name}: ${PROFILES.join(', ')}`)
  if (opts.seed !== undefined && !Number.isInteger(opts.seed))
    throw new Error('--seed needs a whole number')
  opts.flapSeed = opts.seed ?? Math.floor(Math.random() * 1e6)
  const picked =
    opts.updateFrom ||
    opts.smoke ||
    opts.dataTruth ||
    opts.inject ||
    opts.slices.length ||
    opts.profiles.length
  opts.all = !picked
  return opts
}

let tornDown = false
function tearDownOnce() {
  if (tornDown) return
  tornDown = true
  console.log('\nRemoving the stack ...')
  stack.teardown()
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })

async function waitForApp(base) {
  for (let i = 0; i < 60; i++) {
    const res = await api(base, '/api/sync/health').catch(() => null)
    if (res?.status === 200) return
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error('The app did not answer /api/sync/health')
}

async function steps(opts, ctx) {
  if (opts.updateFrom) return updateTest(ctx)
  if (opts.inject) await inject(opts.inject, ctx)
  if (opts.smoke || opts.all) {
    await compressionCheck(ctx.base, ctx.seed)
    await smoke(ctx)
  }
  if (opts.dataTruth || opts.all) await dataTruth(ctx)
  for (const id of opts.all ? Object.keys(SLICES) : opts.slices) await runSlice(id, ctx)
  if (opts.profiles.length || opts.all) {
    const out = await baseline({ ...ctx, profiles: opts.profiles })
    const date = phoneDate()
    const file = path.join(ctx.shotDir, 'baseline.md')
    writeBaseline(opts.writeBaseline ? path.join(REPORTS, '26.T-baseline.md') : file, {
      ...out,
      seed: ctx.seed,
      flapSeed: opts.flapSeed,
      date,
      dist: opts.dist,
    })
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (!stack.dockerAvailable()) {
    console.error('Docker is not available; this test needs it.')
    process.exit(2)
  }
  if (opts.down) {
    tearDownOnce()
    process.exit(0)
  }
  if (stack.mustCompose(['ps', '-aq']).length) {
    console.error('A stack of this test is already there (--keep?): remove it with --down first.')
    process.exit(2)
  }
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      if (!opts.keep) tearDownOnce()
      process.exit(130)
    })
  }

  let aborted = false
  let browser
  let db
  try {
    console.log('Building the server and the client ...')
    if (opts.updateFrom) {
      // The earlier version first, server and client as they were deployed
      const root = stack.sourcesOf(opts.updateFrom)
      stack.prepareBuild({ root, dist: path.join(root, 'client', 'dist') })
      process.env.E2E_APP_PORT = String(await freePort())
    } else {
      stack.prepareBuild({ dist: opts.dist })
    }
    console.log('Building the image, starting MariaDB ...')
    const running = stack.start()
    db = await waitForDb(running.dbPort)
    console.log('Migrating and seeding the super admin (like the deploy) ...')
    running.migrate()
    const appPort = running.startApp()
    const base = `http://localhost:${appPort}`
    await waitForApp(base)
    console.log(`Seeding the farm (${base}) ...`)
    const data = await seed({ base, db })
    console.log(
      `Seeded: ${data.herdTotal} animals, ${data.inMilk} in milk, ${data.milkRows} milk records`
    )
    if (opts.keep) {
      console.log(
        `Stack kept. Open ${base}: farm ${data.admin.farm}, ${data.admin.username} / ${data.admin.password}, worker ${data.worker.username} / PIN ${data.worker.pin}`
      )
    }

    const { chromium } = require(path.join(ROOT, 'node_modules', 'playwright'))
    browser = await chromium.launch()
    const shotDir = path.join(REPORTS, 'screens', opts.shots || '26.T')
    fs.mkdirSync(shotDir, { recursive: true })
    await steps(opts, {
      browser,
      base,
      db,
      seed: data,
      shotDir,
      flapSeed: opts.flapSeed,
      dist: opts.dist,
      waitForApp,
    })
  } catch (err) {
    aborted = true
    console.error('\nE2E aborted:', err.stack || err.message)
    try {
      console.error('\nServer log:\n' + stack.logs())
    } catch {
      // the stack never came up
    }
  } finally {
    await browser?.close().catch(() => {})
    await db?.close().catch(() => {})
    if (!opts.keep) tearDownOnce()
  }

  const failed = results.filter((r) => !r.ok)
  console.log('\nProduction-stack end-to-end test')
  for (const r of failed) console.log(`FAIL  ${r.name}  (${r.detail})`)
  for (const bug of KNOWN_APP_BUGS.filter((b) => knownHits[b.id])) {
    console.log(`KNOWN APP BUG (let through ${knownHits[bug.id]} times): ${bug.text}`)
  }
  console.log(
    `${results.length - failed.length}/${results.length} checks passed${aborted ? ' (run aborted)' : ''}`
  )
  process.exit(aborted || failed.length || !results.length ? 1 : 0)
}

main().catch((err) => {
  console.error(err.message)
  process.exit(2)
})
