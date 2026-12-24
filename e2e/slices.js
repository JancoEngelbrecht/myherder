// The weak-signal scenarios of scripts/weak-signal-check.cjs on the production stack,
// per slice, with the data check made in MariaDB.
const { check, expected, results, SCENARIOS, session } = require('../scripts/weak-signal-check.cjs')
const { collector, phoneOptions } = require('./browser')
const { avoidBoundary } = require('./clock')
const { slice263 } = require('./slice263')
const { slice264 } = require('./slice264')
const { slice25 } = require('./slice25')
const { slice27 } = require('./slice27')
const { slice28 } = require('./slice28')
const { slice29 } = require('./slice29')
const { slice31 } = require('./slice31')

const SLICES = {
  26.1: ['main', 'offline', 'reload', 'syncnow', 'late', 'flapping'],
  26.2: ['open', 'merge', 'restart'],
  26.3: slice263, // its own scenarios: more screens and a worker who may only record milk
  26.4: slice264, // when the device says it is ready to work without signal
  25: slice25, // breeding alerts: dismiss one alert, heat day 2, breed change moves dates
  27: slice27, // settings follow through: medicine withdrawal change, permissions
  28: slice28, // edit issues and treatments: milk discarded, issue delete, group offline, conflict
  29: slice29, // usable milk: calf banner, Calf/Use online and offline, totals add up
  31: slice31, // first download of a farm as big as ANGORA's on a slow link, stall, save during it
}
// Longest a scenario runs (flapping waits out the two-minute hold more than once)
const RUN_MS = 10 * 60_000

async function runSlice(id, ctx) {
  const { browser, base, db, seed } = ctx
  console.log(`\n── slice ${id}`)
  if (typeof SLICES[id] === 'function') return SLICES[id](ctx)
  expected.length = 0
  const before = new Set((await db.rows('select id from milk_records')).map((r) => r.id))
  for (const name of SLICES[id]) {
    console.log(`\n── ${name}`)
    await avoidBoundary(RUN_MS, name)
    const watch = collector(base)
    watch.bad = true // these scenarios cut the network on purpose
    // the server being down (a bare 503 page) is what `restart` is about
    if (name === 'restart') watch.allowStatus = [503]
    let s
    try {
      s = await session(browser, base, phoneOptions(seed.admin, watch))
      await SCENARIOS[name](s)
    } catch (err) {
      check(`${name}: ran to the end`, false, err.message.split('\n')[0])
    } finally {
      await s?.context.close().catch(() => {})
    }
    check(
      `${name}: no page errors, CSP violations or foreign requests`,
      watch.problems.length === 0,
      watch.problems.join(' | ')
    )
  }

  // The server holds exactly one milking per tested cow, with the litres typed last
  const rows = await db.rows(
    `select mr.id, a.tag_number, mr.litres from milk_records mr join animals a on a.id = mr.animal_id`
  )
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
  return results
}

module.exports = { SLICES, runSlice }
