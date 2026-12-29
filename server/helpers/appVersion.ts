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

module.exports = { currentAppVersion, versionStatus, VERSION_FILE }
