// plans/phase-26-reports/26.T-baseline.md, written from the measured numbers only.
const fs = require('fs')
const { execFileSync } = require('child_process')
const { SCREENS } = require('./screens')
const { CAP_MS } = require('./baseline')

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const show = (ms) =>
  ms === undefined
    ? '-'
    : ms === null
      ? `never (> ${CAP_MS / 1000} s)`
      : ms < 1000
        ? `${ms} ms`
        : `${(ms / 1000).toFixed(1)} s`

const secs = (ms) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`)

/** One line per screen: where it is slower than a second, or never shows. */
function sayings(results, columns) {
  const lines = []
  for (const screen of SCREENS) {
    const row = results[screen.name]
    const slow = columns.filter((c) => row[c] === null || row[c] >= 1000)
    const times = columns.filter((c) => row[c] !== null && row[c] !== undefined).map((c) => row[c])
    if (!slow.length) {
      lines.push(
        `- **${screen.name}**: under a second on every profile (slowest ${secs(Math.max(...times))}).`
      )
      continue
    }
    const parts = slow.map((c) => `${c}: ${row[c] === null ? 'never' : secs(row[c])}`)
    lines.push(`- **${screen.name}**: slower than a second on ${parts.join('; ')}.`)
  }
  return lines
}

function baselineMarkdown({ results, columns, seed, flapSeed, date, dist }) {
  const dirty = git(
    'status',
    '--porcelain',
    '--untracked-files=no',
    '--',
    'client',
    'server',
    'e2e',
    'scripts'
  )
    ? ' (plus uncommitted changes in the files of this test harness)'
    : ''
  const head = `| Screen | ${columns.join(' | ')} | Limit |\n|---|${columns.map(() => '---').join('|')}|---|`
  const rows = SCREENS.map(
    (s) =>
      `| ${s.name} | ${columns.map((c) => show(results[s.name][c])).join(' | ')} | ${s.limit ? `< ${s.limit} ms` : 'measured only'} |`
  )
  const how = SCREENS.map((s) => `- **${s.name}**: ${s.how}.`)
  return `# 26.T baseline: how fast each screen shows the phone's data

Measured by \`npm run test:prod-e2e\` (baseline step). Only numbers from that run are in this file.

- Date: ${date}
- Commit: ${git('rev-parse', 'HEAD')}${dirty}
- Client build: ${dist ? `ready build from \`${dist}\`` : 'built fresh from the source of that commit'}
- Flapping seed of the random flapping used by the data-truth step: ${flapSeed} (repeat with \`--seed ${flapSeed}\`); the baseline's own flapping column has no randomness
- Stack: the compiled server with \`NODE_ENV=production\`, MariaDB 11.4, Node 24, in Docker; Chromium at 412 x 915 on Africa/Johannesburg time, service worker on
- Data: ${seed.herdTotal} animals (${seed.inMilk} in milk), ${seed.milkRows} milk records over 30 days, ${seed.openIssues} open health issues, ${seed.withdrawalCount} cow on milk withdrawal
- Logged in as the farm admin

## In plain words

The phone keeps a copy of the farm's data inside the browser. A screen that is "phone-first" shows that copy at once and only afterwards asks the server for anything newer. A screen that is not phone-first waits for the server, and when there is no signal it waits until the request gives up (15 seconds), or never shows its numbers at all.

Each time below is measured from the moment the page starts opening until the screen shows its data, as a farmer would meet it: the app has just started and still thinks the signal is good. "Never" means the data had not appeared after ${CAP_MS / 1000} seconds. The column "hanging, weak already known" opens the same screens again after the app has already noticed the bad signal.

The five network profiles:

- **good**: nothing is in the way.
- **offline**: the phone has no network at all.
- **hanging**: the phone says it is online, but nothing from the server ever comes back (a signal that has dropped in a shed).
- **slow**: every answer takes 2 seconds and the line carries 20 kbit/s.
- **flapping**: good and hanging take turns. To make this repeatable, each screen is opened twice: once right after the signal dropped (the app still thinks it is good), once right after it came back (the app has noticed the drop and still thinks the signal is weak). The column shows the worse of the two (the console log of the run has both).

## Times

${head}
${rows.join('\n')}

Milk recording and the herd list must show in under 1 second on every profile (they are phone-first since 26.2): the run fails otherwise. The other screens are only listed; slice 26.3 turns their limit on.

## What the numbers say

(Generated from the table above.)

${sayings(results, columns).join('\n')}

## When is a screen "shown"?

${how.join('\n')}

A spinner, an empty list or a counter that still reads 0 does not count as shown.
`
}

function writeBaseline(file, data) {
  fs.writeFileSync(file, baselineMarkdown(data))
  console.log(`Baseline written: ${file}`)
}

module.exports = { writeBaseline }
