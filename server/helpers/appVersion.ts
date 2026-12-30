// ── The newest app version ───────────────────────────────────────
// The client build writes client/dist/version.json ({ "version": "2026-12-29.1442-0bd765df" }).
// A deploy replaces client/dist, so the file is re-read when its mtime changes: no
// restart needed. No file (dev, tests) = unknown (null).
const fs = require('fs')
const path = require('path')

const VERSION_FILE = path.join(__dirname, '../../client/dist/version.json')

let cached: { file: string; mtimeMs: number; version: string | null } | null = null

// APP_VERSION_FILE: tests point it at their own file (client/dist is committed)
function currentAppVersion(
  file: string = process.env.APP_VERSION_FILE || VERSION_FILE
): string | null {
  try {
    const { mtimeMs } = fs.statSync(file)
    if (cached?.file === file && cached.mtimeMs === mtimeMs) return cached.version
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    const version = typeof parsed?.version === 'string' && parsed.version ? parsed.version : null
    cached = { file, mtimeMs, version }
    return version
  } catch {
    return null
  }
}

type VersionStatus = 'current' | 'behind' | 'old' | 'unknown'

/**
 * null version = a build from before version tracking ("old"). Any version other than
 * the newest is "behind", also a newer-looking one: after a rollback no device is "ahead".
 */
function versionStatus(version: string | null | undefined, current: string | null): VersionStatus {
  if (!version) return 'old'
  if (!current) return 'unknown'
  return version === current ? 'current' : 'behind'
}

// ── Minimum version (Phase 35 slice 4) ───────────────────────────
// MIN_APP_VERSION (env, e.g. 2026-12-29.1442): sync refuses builds older than it.
// Unset = off. Builds are stamped YYYY-MM-DD.HHmm-<sha>; only the time part compares.

/** A build stamp: 2026-12-29.1442, then the end or -<sha> (the minimum may leave it out). */
const STAMP_RE = /^\d{4}-\d{2}-\d{2}\.\d{4}$/
const STAMP_LENGTH = 15

function stampOf(version: string | null | undefined): string | null {
  if (typeof version !== 'string' || version.length > 40) return null
  const stamp = version.slice(0, STAMP_LENGTH)
  const rest = version.slice(STAMP_LENGTH)
  if (!STAMP_RE.test(stamp) || (rest !== '' && !rest.startsWith('-'))) return null
  return stamp
}

let warned: string | null = null
function warnOnce(min: string, reason: string) {
  const key = `${min}|${reason}`
  if (warned === key) return
  warned = key
  console.warn(`[app-version] MIN_APP_VERSION=${min} ignored: ${reason}`)
}

/**
 * The minimum build sync accepts, or null when the check is off. Never higher than the
 * live build: a typo, or a rollback after setting it, must not refuse every device.
 */
function minAppVersion(): string | null {
  const raw = (process.env.MIN_APP_VERSION || '').trim()
  if (!raw) return null
  const min = stampOf(raw)
  if (!min) {
    warnOnce(raw, 'not a build stamp like 2026-12-29.1442')
    return null
  }
  const live = stampOf(currentAppVersion())
  if (!live) {
    warnOnce(raw, 'the live build version is unknown')
    return null
  }
  if (min > live) {
    warnOnce(raw, `higher than the live build ${live}`)
    return null
  }
  return min
}

/** A missing or malformed version counts as too old. */
function isTooOld(version: string | null | undefined, min: string): boolean {
  const stamp = stampOf(version)
  return !stamp || stamp < min.slice(0, STAMP_LENGTH)
}

module.exports = { currentAppVersion, versionStatus, minAppVersion, isTooOld, VERSION_FILE }
