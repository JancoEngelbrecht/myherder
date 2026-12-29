// ── Device label from the user agent ─────────────────────────────
// A short "what is this device" for admins: platform ("Android 14", "iPhone",
// "Windows") and browser ("Chrome 131", "Safari"). Home-made on purpose: a few
// regexes cover the farms' devices, no dependency needed. Unknown parts are null.

interface DeviceLabel {
  platform: string | null
  browser: string | null
}

function major(ua: string, re: RegExp): string {
  const m = ua.match(re)
  return m ? ` ${m[1]}` : ''
}

function platformOf(ua: string): string | null {
  if (/Android/i.test(ua)) return `Android${major(ua, /Android (\d+)/i)}`
  if (/iPhone|iPod/i.test(ua)) return 'iPhone'
  if (/iPad/i.test(ua)) return 'iPad'
  if (/Windows/i.test(ua)) return 'Windows'
  if (/CrOS/.test(ua)) return 'ChromeOS'
  if (/Macintosh|Mac OS X/i.test(ua)) return 'Mac'
  if (/Linux/i.test(ua)) return 'Linux'
  return null
}

// Order matters: Samsung, Edge and Opera also say "Chrome"; Chrome also says "Safari"
function browserOf(ua: string): string | null {
  if (/SamsungBrowser\//.test(ua)) return `Samsung Internet${major(ua, /SamsungBrowser\/(\d+)/)}`
  if (/Edg(e|A|iOS)?\//.test(ua)) return `Edge${major(ua, /Edg(?:e|A|iOS)?\/(\d+)/)}`
  if (/OPR\//.test(ua)) return `Opera${major(ua, /OPR\/(\d+)/)}`
  if (/Firefox\/|FxiOS\//.test(ua)) return `Firefox${major(ua, /(?:Firefox|FxiOS)\/(\d+)/)}`
  if (/Chrome\/|CriOS\//.test(ua)) return `Chrome${major(ua, /(?:Chrome|CriOS)\/(\d+)/)}`
  if (/Safari\//.test(ua)) return `Safari${major(ua, /Version\/(\d+)/)}`
  return null
}

function parseUserAgent(ua: unknown): DeviceLabel {
  if (typeof ua !== 'string' || !ua.trim()) return { platform: null, browser: null }
  return { platform: platformOf(ua), browser: browserOf(ua) }
}

module.exports = { parseUserAgent }
