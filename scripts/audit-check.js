#!/usr/bin/env node
// Security audit of the packages that ship: the server's production dependencies and the
// client's (bundled into the app on every device). Fails on a high or critical advisory
// unless it is listed in .audit-allowlist.json, and fails on an allowlist entry that has
// expired, so an exception can't be forgotten. Dev dependencies never reach production and
// are not checked here (CI warns about them separately).
//
//   node scripts/audit-check.js        exit 0: nothing to fix; exit 1: see the list
//
// .audit-allowlist.json: [{ "id": "GHSA-xxxx-xxxx-xxxx", "package": "name",
//   "reason": "why it can't be fixed yet", "expires": "YYYY-MM-DD" }]
// `id` is the GHSA id from the advisory URL (npm's numeric ids are not stable).
const { spawnSync } = require('child_process')
const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const ALLOWLIST = path.join(ROOT, '.audit-allowlist.json')
const BLOCKING = new Set(['high', 'critical'])
const GHSA = /\/(GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4})$/i

/** The high/critical advisories of one folder's production dependencies. */
function audit(dir) {
  const res = spawnSync('npm', ['audit', '--omit=dev', '--json'], {
    cwd: path.join(ROOT, dir),
    encoding: 'utf8',
    shell: process.platform === 'win32', // npm is npm.cmd on Windows
    maxBuffer: 64 * 1024 * 1024,
  })
  let report
  try {
    report = JSON.parse(res.stdout)
  } catch {
    throw new Error(`npm audit in ${dir} gave no report:\n${res.stderr || res.stdout}`)
  }
  if (report.error) throw new Error(`npm audit in ${dir} failed: ${JSON.stringify(report.error)}`)
  const found = new Map()
  for (const vuln of Object.values(report.vulnerabilities || {})) {
    for (const via of vuln.via || []) {
      // A string `via` points at another entry, which lists the advisory itself
      if (typeof via !== 'object' || !BLOCKING.has(via.severity)) continue
      const id = GHSA.exec(via.url || '')?.[1]?.toUpperCase() || `npm-${via.source}`
      if (!found.has(id)) {
        found.set(id, { id, package: via.name, severity: via.severity, title: via.title, dir })
      }
    }
  }
  return found
}

function readAllowlist(today) {
  if (!fs.existsSync(ALLOWLIST)) return { entries: [], problems: [] }
  const problems = []
  let entries
  try {
    entries = JSON.parse(fs.readFileSync(ALLOWLIST, 'utf8'))
  } catch (err) {
    return { entries: [], problems: [`.audit-allowlist.json is not valid JSON: ${err.message}`] }
  }
  if (!Array.isArray(entries))
    return { entries: [], problems: ['.audit-allowlist.json must be a list'] }
  for (const e of entries) {
    const label = e?.id || JSON.stringify(e)
    if (!e?.id || !e.package || !e.reason || !/^\d{4}-\d{2}-\d{2}$/.test(e.expires || '')) {
      problems.push(`allowlist entry ${label}: needs id, package, reason and expires (YYYY-MM-DD)`)
    } else if (e.expires < today) {
      problems.push(
        `allowlist entry ${e.id} (${e.package}) expired on ${e.expires}: fix it, or renew it with a reason`
      )
    }
  }
  return { entries, problems }
}

function main() {
  const today = new Date().toISOString().slice(0, 10)
  const { entries, problems } = readAllowlist(today)
  const allowed = new Map(entries.filter((e) => e?.id).map((e) => [String(e.id).toUpperCase(), e]))

  const advisories = new Map([...audit('.'), ...audit('client')])
  const blocking = [...advisories.values()].filter((a) => !allowed.has(a.id))
  const unused = [...allowed.keys()].filter((id) => !advisories.has(id))

  for (const a of blocking) {
    problems.push(
      `${a.severity.toUpperCase()} ${a.id} ${a.package} (${a.dir === '.' ? 'server' : 'client'}): ${a.title}`
    )
  }
  for (const id of unused) console.log(`note: allowlist entry ${id} is no longer needed; remove it`)

  const okCount = advisories.size - blocking.length
  if (problems.length === 0) {
    console.log(
      `audit ok: no high/critical advisory in shipped packages${okCount ? ` (${okCount} allowlisted)` : ''}`
    )
    return 0
  }
  console.error(`audit FAILED (${problems.length}):`)
  for (const p of problems) console.error(`  ${p}`)
  console.error(
    'Fix with a package update, or add a dated entry to .audit-allowlist.json (docs/reference/testing-ci.md).'
  )
  return 1
}

try {
  process.exitCode = main()
} catch (err) {
  console.error(`audit FAILED: ${err.message}`)
  process.exitCode = 1
}
