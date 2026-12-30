// ── Which devices each user syncs from (Phase 35) ────────────────
// The sync routes call recordDevice() on every push and pull. One row per
// (farm, user, device): app version, a short device label, installed or browser
// tab, first and last seen. Not a farm record (like sync_log): no write service.
//
// Rules:
// - device id: X-Device-Id header, else the request's own deviceId (push body,
//   pull query), else legacy-<hash of user + user agent> (old app pulls send none).
// - app_version is only written when X-App-Version is sent. A request without it (an
//   old build, or the service worker's background push) never blanks a stored version.
// - installed only changes when X-App-Installed is sent.
// - Throttle: no write when the row already has this version and was seen < 5 min ago.
// - Never throws: a failed write must never break a sync.
const db = require('../config/database')
import { randomUUID, createHash } from 'crypto'
const { parseUserAgent } = require('../helpers/deviceLabel')
const { currentAppVersion, versionStatus } = require('../helpers/appVersion')

const THROTTLE_MS = 5 * 60 * 1000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const VERSION_RE = /^[\w.-]{1,40}$/
const LEGACY_PREFIX = 'legacy-'

function header(req: any, name: string): string | undefined {
  const value = typeof req.get === 'function' ? req.get(name) : req.headers?.[name]
  return typeof value === 'string' ? value : undefined
}

/** The X-Device-Id header, when it is a uuid. */
function headerDeviceId(req: any): string | null {
  const value = header(req, 'x-device-id')
  return value && UUID_RE.test(value) ? value.toLowerCase() : null
}

function legacyDeviceId(userId: string, userAgent: string): string {
  const hash = createHash('sha256').update(`${userId}\n${userAgent}`).digest('hex')
  return `${LEGACY_PREFIX}${hash.slice(0, 16)}`
}

/** true / false from X-App-Installed, undefined when not sent. */
function installedFlag(req: any): boolean | undefined {
  const value = header(req, 'x-app-installed')
  if (value === '1') return true
  if (value === '0') return false
  return undefined
}

async function recordDevice(req: any, ownDeviceId?: string | null): Promise<void> {
  try {
    const farmId = req.farmId
    const userId = req.user?.id
    if (!farmId || !userId) return

    const userAgent = String(header(req, 'user-agent') ?? '').slice(0, 255)
    const fallbackId =
      typeof ownDeviceId === 'string' && UUID_RE.test(ownDeviceId) ? ownDeviceId : null
    const deviceId = headerDeviceId(req) ?? fallbackId ?? legacyDeviceId(userId, userAgent)
    const rawVersion = header(req, 'x-app-version')
    const version = rawVersion && VERSION_RE.test(rawVersion) ? rawVersion : undefined
    const installed = installedFlag(req)
    const now = new Date()

    const key = { farm_id: farmId, user_id: userId, device_id: deviceId }
    const row = await db('app_devices').where(key).first('app_version', 'installed', 'last_seen_at')
    if (row) {
      const fresh = now.getTime() - new Date(row.last_seen_at).getTime() < THROTTLE_MS
      const sameVersion = version === undefined || row.app_version === version
      const sameInstalled = installed === undefined || Boolean(row.installed) === installed
      if (fresh && sameVersion && sameInstalled) return
    }

    const { platform, browser } = parseUserAgent(userAgent)
    const nowIso = now.toISOString()
    const merge: string[] = ['platform', 'browser', 'user_agent', 'last_seen_at']
    if (version !== undefined) merge.push('app_version')
    if (installed !== undefined) merge.push('installed')
    await db('app_devices')
      .insert({
        id: randomUUID(),
        ...key,
        app_version: version ?? null,
        platform,
        browser,
        installed: installed ?? false,
        user_agent: userAgent || null,
        first_seen_at: nowIso,
        last_seen_at: nowIso,
      })
      .onConflict(['farm_id', 'user_id', 'device_id'])
      .merge(merge)
  } catch (err: any) {
    console.error('[appDevices] recordDevice failed:', err?.message)
  }
}

// ── Reading ──────────────────────────────────────────────────────

const LIST_CAP = 500

/** behind | old, or stale = either of them (the super-admin "devices behind" card). */
type StatusFilter = 'behind' | 'old' | 'stale'

interface ListOptions {
  farmId?: string | null
  status?: StatusFilter
  withNames?: boolean
}

/**
 * Devices newest first, at most LIST_CAP, with their status against the newest build.
 * Users that are deleted are left out. A legacy row (an old app, no device id) is
 * hidden once the same user has a tracked device seen later: most likely the same
 * device. Both rules and the status filter run in SQL, before the cap: devices that
 * are behind are usually the ones seen longest ago, the first a cap would cut.
 */
async function listDevices({ farmId, status, withNames = false }: ListOptions = {}) {
  const current = currentAppVersion()
  const legacyLike = `${LEGACY_PREFIX}%`

  const query = db('app_devices as d')
    .join('users as u', 'u.id', 'd.user_id')
    .whereNull('u.deleted_at')
    .where((q) => {
      q.where('d.device_id', 'not like', legacyLike).orWhereNotExists(function () {
        this.select(db.raw('1'))
          .from('app_devices as t')
          .whereRaw('t.farm_id = d.farm_id')
          .whereRaw('t.user_id = d.user_id')
          .where('t.device_id', 'not like', legacyLike)
          .whereRaw('t.last_seen_at > d.last_seen_at')
      })
    })
    .select(
      'd.farm_id',
      'd.user_id',
      'd.device_id',
      'd.platform',
      'd.browser',
      'd.installed',
      'd.app_version',
      'd.first_seen_at',
      'd.last_seen_at'
    )
    .orderBy('d.last_seen_at', 'desc')
    .limit(LIST_CAP)
  if (farmId) query.where('d.farm_id', farmId)
  if (status) {
    // Same rules as versionStatus(): no version = old; another version = behind
    // (only when the newest build is known)
    const old = status === 'old' || status === 'stale'
    const behind = (status === 'behind' || status === 'stale') && current !== null
    query.where((q) => {
      if (old) q.orWhereNull('d.app_version')
      if (behind)
        q.orWhere((b) => b.whereNotNull('d.app_version').whereNot('d.app_version', current))
      if (!old && !behind) q.whereRaw('1 = 0')
    })
  }
  if (withNames) {
    query.join('farms as f', 'f.id', 'd.farm_id').select('f.name as farm_name', 'u.username')
  }

  const devices = (await query).map((row) => ({
    ...row,
    installed: Boolean(row.installed),
    status: versionStatus(row.app_version, current),
  }))

  return { current_version: current, devices }
}

module.exports = { recordDevice, headerDeviceId, listDevices, LEGACY_PREFIX, THROTTLE_MS }
