// Small JSON calls against the app (seeding and checks); the browser has its own.
async function api(base, pathname, { method = 'GET', body, token } = {}) {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  })
  const json = await res.json().catch(() => null)
  return { status: res.status, json, headers: res.headers }
}

async function mustApi(base, pathname, opts) {
  const res = await api(base, pathname, opts)
  if (res.status >= 300) {
    throw new Error(
      `${opts?.method || 'GET'} ${pathname} -> ${res.status} ${JSON.stringify(res.json)}`
    )
  }
  return res
}

module.exports = { api, mustApi }
