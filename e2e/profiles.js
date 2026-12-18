// The five network profiles. Interception is on the browser context (not the page): only
// that also sees the requests the service worker makes.
const PROFILES = ['good', 'offline', 'hanging', 'slow', 'flapping']

/** Small seeded random generator: a flapping run can be repeated with its seed. */
function seeded(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Puts the phone ({ context, page, link }) on a profile. `stop()` gives the signal back
 * (held requests die, as on a real phone).
 */
async function startProfile({ context, page, link }, name, { seed, onSwitch, firstHang }) {
  const timers = new Set()
  let cdp = null
  let stopped = false
  const stop = async () => {
    stopped = true
    for (const t of timers) clearTimeout(t)
    timers.clear()
    await context.setOffline(false)
    if (cdp) {
      await cdp
        .send('Network.emulateNetworkConditions', {
          offline: false,
          latency: 0,
          downloadThroughput: -1,
          uploadThroughput: -1,
        })
        .catch(() => {})
    }
    link.restore()
  }

  if (name === 'good') {
    link.restore()
  } else if (name === 'offline') {
    await context.setOffline(true)
  } else if (name === 'hanging') {
    link.mode = 'hang'
  } else if (name === 'slow') {
    cdp = await context.newCDPSession(page)
    await cdp.send('Network.enable')
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 2000,
      downloadThroughput: (20 * 1000) / 8,
      uploadThroughput: (20 * 1000) / 8,
    })
  } else if (name === 'flapping') {
    // Good and hanging take turns every 5-20 s (`firstHang`: starts hanging, so the first save is held)
    const random = seeded(seed)
    const flip = (good) => {
      if (stopped) return
      if (good) link.restore()
      else link.mode = 'hang'
      onSwitch?.(good)
      const delay = 5000 + Math.floor(random() * 15000)
      const t = setTimeout(() => {
        timers.delete(t)
        flip(!good)
      }, delay)
      timers.add(t)
    }
    flip(firstHang ? false : random() < 0.5)
  } else {
    throw new Error(`Unknown profile: ${name}`)
  }
  return { stop }
}

module.exports = { PROFILES, startProfile }
