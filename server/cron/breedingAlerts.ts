// @ts-nocheck
// Breeding alert sender: sends the phone alerts that are due right now.
// cPanel cron, every 15 minutes (not in-process node-cron: LiteSpeed idles the app).
// Production runs the compiled file; NODE_ENV=production is REQUIRED, otherwise
// the script falls back to the development (SQLite) config:
//   */15 * * * * source /home/myherder/nodevenv/repositories/myherder/24/bin/activate && cd /home/myherder/repositories/myherder && NODE_ENV=production node dist/cron/breedingAlerts.js >> /home/myherder/logs/breeding-alerts.log 2>&1
// Dev: npx tsx server/cron/breedingAlerts.ts
// Dry run (prints what would go out, sends nothing): append `--dry-run`
// Test clock: `--now=<ISO time>` is honoured only when ALLOW_FAKE_NOW=1 (the Docker
// end-to-end test); production ignores it.
//
// Creates its own Knex instance so db.destroy() does not touch the app's singleton.
require('dotenv').config()
const knexLib = require('knex')
const knexConfig = require('../../knexfile')
const { runBreedingAlerts } = require('../services/breedingAlertSender')
const { isPushConfigured } = require('../helpers/pushNotification')

function fakeNow(argv) {
  const arg = argv.find((a) => a.startsWith('--now='))
  if (!arg) return null
  if (process.env.ALLOW_FAKE_NOW !== '1') {
    console.log('[alerts] --now ignored (ALLOW_FAKE_NOW is not set)')
    return null
  }
  const when = new Date(arg.slice('--now='.length))
  if (Number.isNaN(when.getTime())) throw new Error(`Invalid --now value: ${arg}`)
  return when
}

/** A farm that failed (already logged) makes the run exit non-zero for cron mail. */
function failOnErrors(summary) {
  if (summary.errors > 0) {
    console.error(`[alerts] ${summary.errors} farm(s) failed, see above`)
    process.exitCode = 1
  }
}

async function main() {
  const dryRun = process.argv.includes('--dry-run')
  // Missing keys is a set-up error: fail loudly so the cron mail / log shows it
  if (!dryRun && !isPushConfigured()) {
    throw new Error('VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT must be set')
  }
  const env = process.env.NODE_ENV || 'development'
  const db = knexLib(knexConfig[env])
  console.log(`[alerts] env=${env} client=${knexConfig[env].client} at ${new Date().toISOString()}`)
  try {
    const summary = await runBreedingAlerts(db, {
      now: fakeNow(process.argv) || new Date(),
      dryRun,
      log: (msg) => console.log(msg),
    })
    failOnErrors(summary)
  } finally {
    await db.destroy()
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[alerts] FAILED:', err.message || err)
    process.exitCode = 1
  })
}

module.exports = { failOnErrors }
