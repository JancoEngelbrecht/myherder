#!/usr/bin/env node
// Phase 31: the whole production-stack end-to-end test as parallel groups. Same checks as
// `npm run test:prod-e2e` (no argument), but each group has its own Docker project (own
// containers, database and port: E2E_PROJECT), so the slow-link waits overlap.
//
//   npm run test:prod-e2e:parallel -- --dist client/dist [--update-from origin/main]
//   node scripts/prod-e2e-parallel.js --list   the groups as JSON [{ name, args, env }]
//                                                (the nightly CI run gives each its own machine)
//
// Waits for every group, prints each group's failures and exits 1 if any group failed.
// Needs Docker with ~1 GB free per group (7 groups) and a PC that stays awake.
const { spawn } = require('child_process')
const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const LOGS = path.join(ROOT, 'plans', 'phase-26-reports', 'parallel-logs')
const args = process.argv.slice(2)
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null)
const dist = flag('--dist')
const updateFrom = flag('--update-from')

const PROFILES = ['good', 'offline', 'hanging', 'slow', 'flapping'].flatMap((p) => ['--profile', p])
// What `test:prod-e2e` without arguments runs, split so the long slow-link waits overlap
const GROUPS = {
  core: {
    args: [
      '--smoke',
      '--data-truth',
      '--slice',
      '25',
      '--slice',
      '27',
      '--slice',
      '28',
      '--slice',
      '29',
    ],
  },
  s261: { args: ['--slice', '26.1', '--slice', '26.2', '--slice', '26.3'] },
  s264: { args: ['--slice', '26.4'] },
  s31a: { args: ['--slice', '31'], env: { SLICE31_ONLY: 'bigSlow,bigSlowSave' } },
  s31b: { args: ['--slice', '31'], env: { SLICE31_ONLY: 'bigStall' } },
  baseline: { args: PROFILES },
}
if (updateFrom) GROUPS.update = { args: ['--update-from', updateFrom] }
// Phase 37 S8: the same checks on a cheap phone (touch, 4x slower CPU). Nightly CI only
// (--list): there each group has its own machine. Locally they would share the CPU with the
// other groups, which says nothing about a phone; run one by hand with E2E_PHONE=cheap.
// Names in lowercase: they become Docker project names (E2E_PROJECT), which refuse capitals.
const CHEAP = { E2E_PHONE: 'cheap' }
const NIGHTLY_ONLY = {
  cheapcore: { args: ['--smoke', '--data-truth'], env: CHEAP },
  cheapmilk: { args: ['--slice', '29'], env: CHEAP },
}

function run(name, group) {
  return new Promise((resolve) => {
    const log = fs.createWriteStream(path.join(LOGS, `${name}.log`))
    const cliArgs = ['scripts/prod-e2e.js', ...group.args, '--shots', `parallel-${name}`]
    if (dist) cliArgs.push('--dist', dist)
    const child = spawn(process.execPath, cliArgs, {
      cwd: ROOT,
      env: { ...process.env, ...group.env, E2E_PROJECT: `mh-prod-e2e-p-${name}` },
    })
    child.stdout.pipe(log)
    child.stderr.pipe(log)
    child.on('error', () => resolve({ name, code: 1 }))
    child.on('close', (code) => resolve({ name, code }))
  })
}

async function main() {
  fs.mkdirSync(LOGS, { recursive: true })
  console.log(`Starting ${Object.keys(GROUPS).length} groups: ${Object.keys(GROUPS).join(', ')}`)
  const started = Date.now()
  const done = await Promise.all(
    Object.entries(GROUPS).map(async ([name, group]) => {
      const res = await run(name, group)
      console.log(
        `  ${name}: exit ${res.code} after ${Math.round((Date.now() - started) / 60000)} min`
      )
      return res
    })
  )
  let failed = 0
  for (const { name, code } of done) {
    const text = fs.readFileSync(path.join(LOGS, `${name}.log`), 'utf8')
    const lines = text.split('\n')
    const summary = lines.filter((l) => /checks passed/.test(l)).pop() || '(no summary)'
    console.log(`\n== ${name}: ${summary}`)
    for (const l of lines.filter((l) => /^FAIL|E2E aborted|KNOWN APP BUG/.test(l))) console.log(l)
    if (code !== 0) failed++
  }
  console.log(failed ? `\n${failed} group(s) failed` : '\nAll groups passed')
  process.exit(failed ? 1 : 0)
}

if (args.includes('--list')) {
  const list = Object.entries({ ...GROUPS, ...NIGHTLY_ONLY }).map(([name, g]) => ({
    name,
    args: g.args,
    env: g.env || {},
  }))
  console.log(JSON.stringify(list))
} else {
  main()
}
