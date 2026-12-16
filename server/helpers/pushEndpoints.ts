// ── Which push endpoints we are willing to call ──────────────────
// A phone registers a URL and the server later POSTs to it. Without a check,
// anyone with can_log_breeding could point it at an internal address (SSRF).
// Browsers only ever hand out endpoints on their vendor's push service, so only
// those hosts are accepted. PUSH_ENDPOINT_HOSTS_EXTRA (comma-separated host names)
// adds hosts for tests (the Docker end-to-end fake push service); never set it in
// production.

/** Exact host names. */
const PUSH_SERVICE_HOSTS: readonly string[] = [
  'fcm.googleapis.com', // Chrome, Edge, Android browsers
  'web.push.apple.com', // Safari
]

/** Any sub-domain of these (dot included). */
const PUSH_SERVICE_SUFFIXES: readonly string[] = [
  '.push.services.mozilla.com', // Firefox, including updates.push.services.mozilla.com
  '.notify.windows.com', // Edge on Windows (WNS)
  '.push.apple.com', // Safari
]

function extraHosts(): string[] {
  return (process.env.PUSH_ENDPOINT_HOSTS_EXTRA || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
}

function isAllowedPushEndpoint(endpoint: string): boolean {
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.username || url.password) return false
  const host = url.hostname.toLowerCase()
  if (extraHosts().includes(host)) return true
  if (url.port && url.port !== '443') return false
  return PUSH_SERVICE_HOSTS.includes(host) || PUSH_SERVICE_SUFFIXES.some((s) => host.endsWith(s))
}

module.exports = { PUSH_SERVICE_HOSTS, PUSH_SERVICE_SUFFIXES, isAllowedPushEndpoint }
