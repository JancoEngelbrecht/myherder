// Phase 37 S8: opt-in cheap-phone conditions for the production-stack e2e test.
// E2E_PHONE=cheap makes every browser context a touch phone (mobile mode, touch, a common
// Android screen density) and slows its CPU 4x, as on a cheap Android phone, so timers
// like the 8 s write timeout and the 2-min weak hold meet real-phone speed. Unset = the
// desktop-Chromium-at-phone-size run as before. Its own file because both e2e/browser.js
// and scripts/weak-signal-check.cjs use it, and browser.js already requires the latter.
const CHEAP = process.env.E2E_PHONE === 'cheap'
const CPU_SLOWDOWN = 4
const throttled = new WeakSet()
let proven = false

/** Extra browser.newContext() options: none unless E2E_PHONE=cheap. */
const contextOptions = () =>
  CHEAP ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2.625 } : {}

async function throttle(context, page) {
  if (throttled.has(page)) return
  throttled.add(page)
  const cdp = await context.newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_SLOWDOWN })
}

/**
 * Slows the CPU of <page> and of every page the context opens later (reloads keep it;
 * pages opened by the test or the app both count). Awaits the first page so it starts
 * slow. No-op unless E2E_PHONE=cheap.
 */
async function applyCheapPhone(context, page) {
  if (!CHEAP) return
  context.on('page', (p) => throttle(context, p).catch(() => {}))
  await throttle(context, page)
  // Proof the browser really is a touch phone (the app sees what a phone's browser shows)
  const touchPoints = await page.evaluate(() => navigator.maxTouchPoints)
  if (!(touchPoints > 0)) throw new Error('E2E_PHONE=cheap but the browser reports no touch')
  if (!proven) console.log(`Cheap-phone check: navigator.maxTouchPoints = ${touchPoints}`)
  proven = true
}

if (CHEAP) console.log(`Cheap-phone mode: touch, mobile, CPU ${CPU_SLOWDOWN}x slower`)

module.exports = { contextOptions, applyCheapPhone }
