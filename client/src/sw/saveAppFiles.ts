/**
 * Saves the app's files on the device (the service worker's install step).
 *
 * Replaces Workbox's own precache install, which fetched every file one at a time
 * and started from the first file on each attempt. On a weak signal (Kirslee,
 * 2026-12-30) an attempt broke off partway, and the next one started over, so the
 * app never got saved. Here:
 * - a file already in the cache under its key is never fetched again, so an
 *   attempt that breaks off still keeps what it saved, and the next one only
 *   fetches what is missing;
 * - several files download at once;
 * - a failed file is tried again a few times before the attempt gives up, and the
 *   other files carry on meanwhile.
 *
 * Plain functions with the cache and fetch passed in, so it runs in a unit test.
 */

export interface AppFile {
  /** Absolute URL to fetch. */
  url: string
  /** Absolute cache key (Workbox's: the URL plus `__WB_REVISION__` when the file has a revision). */
  key: string
}

export interface SaveOptions {
  /** Files downloading at the same time. */
  concurrency?: number
  /** Tries per file before the attempt fails. */
  tries?: number
  /** Wait before try n+1 (ms), by try number (1-based). */
  retryDelayMs?: (tryNumber: number) => number
  /** A single file download is abandoned after this long (a hung request must not stall the install). */
  fileTimeoutMs?: number
  sleep?: (ms: number) => Promise<void>
}

export interface SaveResult {
  fetched: number
  alreadySaved: number
}

const DEFAULTS = {
  concurrency: 6,
  tries: 3,
  retryDelayMs: (tryNumber: number) => tryNumber * 1000,
  fileTimeoutMs: 60_000,
  sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
}

/** The server answers any unknown path with index.html (200): never store that as a script. */
function isWrongFile(url: string, response: Response): boolean {
  const type = response.headers.get('content-type') || ''
  const path = new URL(url).pathname
  return type.includes('text/html') && !path.endsWith('.html') && !path.endsWith('/')
}

async function fetchOne(
  file: AppFile,
  fetchFn: typeof fetch,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchFn(file.url, {
      credentials: 'same-origin',
      // A file with a revision (index.html, sw-custom.js, icons) has a fixed URL, so
      // skip the HTTP cache; hashed files may come from it (Workbox does the same)
      cache: file.key !== file.url ? 'reload' : 'default',
      signal: controller.signal,
    })
    if (response.status !== 200 || isWrongFile(file.url, response)) {
      throw new Error(`bad response ${response.status} for ${file.url}`)
    }
    return response
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Fetches every file not yet in `cache` and stores it under its key. Resolves once
 * all are saved; rejects (after the other files finished) if any file could not be
 * saved, so the install fails and is tried again later, keeping what was saved.
 */
export async function saveAppFiles(
  files: AppFile[],
  cache: Cache,
  fetchFn: typeof fetch,
  options: SaveOptions = {}
): Promise<SaveResult> {
  const { concurrency, tries, retryDelayMs, fileTimeoutMs, sleep } = { ...DEFAULTS, ...options }

  const missing: AppFile[] = []
  for (const file of files) {
    if (!(await cache.match(file.key))) missing.push(file)
  }

  let next = 0
  let fetched = 0
  let firstError: unknown = null
  async function worker() {
    while (next < missing.length) {
      const file = missing[next++]
      for (let tryNumber = 1; ; tryNumber++) {
        try {
          const response = await fetchOne(file, fetchFn, fileTimeoutMs)
          await cache.put(file.key, response)
          fetched++
          break
        } catch (err) {
          if (tryNumber >= tries) {
            firstError ??= err
            break
          }
          await sleep(retryDelayMs(tryNumber))
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, missing.length) }, worker))
  if (firstError) throw firstError
  return { fetched, alreadySaved: files.length - missing.length }
}
