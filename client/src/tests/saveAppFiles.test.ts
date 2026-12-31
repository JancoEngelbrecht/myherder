// @vitest-environment node
// The worker code runs without a page: plain Node gives the real fetch Response/Blob (jsdom's Blob breaks new Response(blob) on Node 24).
import { describe, it, expect, vi } from 'vitest'
import { saveAppFiles, type AppFile } from '../sw/saveAppFiles'

// ── Fakes ───────────────────────────────────────────────────────────
function fakeCache(initial: string[] = []) {
  const store = new Map<string, Response>(initial.map((k) => [k, new Response('old')]))
  const cache = {
    match: vi.fn(async (key: string) => store.get(key)),
    put: vi.fn(async (key: string, res: Response) => {
      store.set(key, res)
    }),
  }
  return { store, cache: cache as unknown as Cache, put: cache.put }
}

const ok = (type = 'application/javascript') =>
  new Response('x', { status: 200, headers: { 'content-type': type } })

function files(n: number): AppFile[] {
  return Array.from({ length: n }, (_, i) => ({
    url: `https://farm.test/assets/f${i}.js`,
    key: `https://farm.test/assets/f${i}.js`,
  }))
}

const noWait = { sleep: () => Promise.resolve() }

describe('saveAppFiles', () => {
  it('saves every file under its key', async () => {
    const { store, cache } = fakeCache()
    const fetchFn = vi.fn(async () => ok())
    const result = await saveAppFiles(files(5), cache, fetchFn as typeof fetch, noWait)
    expect(result).toEqual({ fetched: 5, alreadySaved: 0 })
    expect([...store.keys()]).toHaveLength(5)
  })

  it('fetches only the files an earlier attempt did not save', async () => {
    const list = files(4)
    const { cache } = fakeCache([list[0].key, list[2].key])
    const fetchFn = vi.fn(async (_url: string) => ok())
    const result = await saveAppFiles(list, cache, fetchFn as unknown as typeof fetch, noWait)
    expect(result).toEqual({ fetched: 2, alreadySaved: 2 })
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([list[1].url, list[3].url])
  })

  it('downloads several files at once, never more than the limit', async () => {
    let inFlight = 0
    let most = 0
    const fetchFn = vi.fn(async () => {
      inFlight++
      most = Math.max(most, inFlight)
      await new Promise((r) => setTimeout(r, 5))
      inFlight--
      return ok()
    })
    await saveAppFiles(files(20), fakeCache().cache, fetchFn as typeof fetch, {
      ...noWait,
      concurrency: 6,
    })
    expect(most).toBe(6)
    expect(fetchFn).toHaveBeenCalledTimes(20)
  })

  it('tries a failed file again and carries on', async () => {
    let calls = 0
    const fetchFn = vi.fn(async () => {
      calls++
      if (calls === 1) throw new TypeError('Failed to fetch')
      return ok()
    })
    const { store, cache } = fakeCache()
    await saveAppFiles(files(1), cache, fetchFn as typeof fetch, noWait)
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(store.size).toBe(1)
  })

  it('fails after the last try but keeps every other file it saved', async () => {
    const list = files(5)
    const fetchFn = vi.fn(async (url: string) => {
      if (url === list[1].url) throw new TypeError('Failed to fetch')
      return ok()
    })
    const { store, cache } = fakeCache()
    await expect(
      saveAppFiles(list, cache, fetchFn as unknown as typeof fetch, { ...noWait, tries: 3 })
    ).rejects.toThrow('Failed to fetch')
    expect(fetchFn.mock.calls.filter(([url]) => url === list[1].url)).toHaveLength(3)
    expect([...store.keys()].sort()).toEqual(
      [list[0], list[2], list[3], list[4]].map((f) => f.key).sort()
    )
  })

  it('never stores the start page the server sends for a missing script', async () => {
    const { store, cache } = fakeCache()
    const fetchFn = vi.fn(async () => ok('text/html; charset=UTF-8'))
    await expect(saveAppFiles(files(1), cache, fetchFn as typeof fetch, noWait)).rejects.toThrow(
      'bad response'
    )
    expect(store.size).toBe(0)
  })

  it('stores index.html (a page) and refuses a non-200 answer', async () => {
    const page = {
      url: 'https://farm.test/index.html',
      key: 'https://farm.test/index.html?__WB_REVISION__=1',
    }
    const { store, cache } = fakeCache()
    await saveAppFiles([page], cache, (async () => ok('text/html')) as typeof fetch, noWait)
    expect(store.has(page.key)).toBe(true)

    const other = fakeCache()
    await expect(
      saveAppFiles(
        files(1),
        other.cache,
        (async () => new Response('', { status: 503 })) as typeof fetch,
        noWait
      )
    ).rejects.toThrow('bad response 503')
  })

  it('skips the HTTP cache only for files with a revision', async () => {
    const page = {
      url: 'https://farm.test/index.html',
      key: 'https://farm.test/index.html?__WB_REVISION__=1',
    }
    const fetchFn = vi.fn(async (url: string, _init?: Parameters<typeof fetch>[1]) =>
      ok(url.endsWith('.html') ? 'text/html' : 'application/javascript')
    )
    await saveAppFiles(
      [page, ...files(1)],
      fakeCache().cache,
      fetchFn as unknown as typeof fetch,
      noWait
    )
    const modes = Object.fromEntries(fetchFn.mock.calls.map(([url, init]) => [url, init?.cache]))
    expect(modes[page.url]).toBe('reload')
    expect(modes['https://farm.test/assets/f0.js']).toBe('default')
  })

  it('gives up on a download that hangs', async () => {
    vi.useFakeTimers()
    try {
      const fetchFn = vi.fn(
        (_url: string, init?: Parameters<typeof fetch>[1]) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError'))
            )
          })
      )
      const saving = saveAppFiles(files(1), fakeCache().cache, fetchFn as unknown as typeof fetch, {
        ...noWait,
        tries: 1,
        fileTimeoutMs: 1000,
      })
      const outcome = expect(saving).rejects.toThrow('no answer in 1000 ms')
      await vi.advanceTimersByTimeAsync(1000)
      await outcome
    } finally {
      vi.useRealTimers()
    }
  })
  it('gives up on a download that stalls halfway through the file', async () => {
    vi.useFakeTimers()
    try {
      // Headers arrive, then the body never finishes
      const stalled = () =>
        new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array([1])) }), {
          status: 200,
          headers: { 'content-type': 'application/javascript' },
        })
      const cache = {
        match: async () => undefined,
        put: async (_key: string, res: Response) => {
          await res.text() // a real Cache reads the whole body
        },
      } as unknown as Cache
      const saving = saveAppFiles(files(1), cache, (async () => stalled()) as typeof fetch, {
        ...noWait,
        tries: 1,
        fileTimeoutMs: 1000,
      })
      const outcome = expect(saving).rejects.toThrow('no answer in 1000 ms')
      await vi.advanceTimersByTimeAsync(1000)
      await outcome
    } finally {
      vi.useRealTimers()
    }
  })

  it('stores a copy of a redirected answer, not the redirected one', async () => {
    const page = {
      url: 'https://farm.test/index.html',
      key: 'https://farm.test/index.html?__WB_REVISION__=1',
    }
    const redirected = ok('text/html')
    Object.defineProperty(redirected, 'redirected', { value: true })
    const { store, cache } = fakeCache()
    await saveAppFiles([page], cache, (async () => redirected) as typeof fetch, noWait)
    const saved = store.get(page.key)!
    expect(saved).not.toBe(redirected)
    expect(saved.redirected).toBe(false)
    expect(saved.status).toBe(200)
    expect(await saved.text()).toBe('x')
  })
})
