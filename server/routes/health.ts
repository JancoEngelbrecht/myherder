const express = require('express')
const fs = require('fs')
const path = require('path')
const { rateLimit } = require('express-rate-limit')
const db = require('../config/database')

// GET /api/health — public. Used by the deploy's smoke test to prove the NEW server build
// is running (commit) and the database answers. Not the phones' weak-signal probe: that is
// /api/sync/health, which must stay free of database work (a slow database would look like
// bad signal on every device). Answers nothing else on purpose: no versions, counts or paths.

const router = express.Router()

const healthLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  message: { error: 'Too many health checks, please try again later' },
})

const DB_TIMEOUT_MS = 3000

// The server commit, written by the deploy (deploy.yml). The repo root from both
// server/routes (dev) and dist/routes (production). Read once: a deploy restarts the server.
function readCommit(file = path.join(__dirname, '../../build-info.json')) {
  try {
    const { commit } = JSON.parse(fs.readFileSync(file, 'utf8'))
    return typeof commit === 'string' && commit ? commit : 'unknown'
  } catch {
    return 'unknown'
  }
}
const commit = readCommit()

// One small query. An object so tests can replace it (the MySQL knex instance is read-only)
const probe = {
  database: () => db.raw('SELECT 1').timeout(DB_TIMEOUT_MS, { cancel: false }),
}

router.get('/', healthLimiter, async (_req, res) => {
  try {
    await probe.database()
    res.json({ ok: true, db: true, commit })
  } catch {
    res.status(503).json({ ok: false, db: false })
  }
})

module.exports = router
module.exports.readCommit = readCommit
module.exports.probe = probe
