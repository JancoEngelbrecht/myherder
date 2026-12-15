const DATE_OPTIONS: Intl.DateTimeFormatOptions = { day: '2-digit', month: 'short', year: 'numeric' }
const TIME_OPTIONS: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit' }

/** Day first ("14 Dec 2026") whatever the phone's locale — en-US would give "Dec 14, 2026". */
function dayFirstDate(date: Date): string {
  const parts = new Intl.DateTimeFormat(undefined, DATE_OPTIONS).formatToParts(date)
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value
  return `${part('day')} ${part('month')} ${part('year')}`
}

function toDate(d): Date | null {
  if (!d) return null
  const date = new Date(d)
  return isNaN(date.getTime()) ? null : date
}

export function formatDate(d) {
  const date = toDate(d)
  return date ? dayFirstDate(date) : '—'
}

export function formatDateTime(d) {
  const date = toDate(d)
  if (!date) return '—'
  return `${dayFirstDate(date)}, ${date.toLocaleTimeString(undefined, TIME_OPTIONS)}`
}

/**
 * A stored timestamp → the local 'YYYY-MM-DDTHH:mm' a date+time field edits.
 * (toISOString().slice(0, 16) would give UTC: +2h shift on every edit in SA.)
 */
export function toLocalDateTimeInput(value: string | Date | null | undefined): string {
  const date = toDate(value)
  if (!date) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

// ── dd/mm/yyyy input helpers (DateInput) ─────────────────────────

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})/
const DISPLAY_DATE = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/

function isoIfReal(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1) return null
  // Day 0 of the next month = last day of this month (handles leap years)
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
  if (day > daysInMonth) return null
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/** ISO 'YYYY-MM-DD' (or a full ISO timestamp) → 'DD/MM/YYYY'; '' when empty or not a date. */
export function toDisplayDate(iso: string | null | undefined): string {
  const match = ISO_DATE.exec(iso || '')
  if (!match) return ''
  const [, year, month, day] = match
  return isoIfReal(Number(year), Number(month), Number(day)) ? `${day}/${month}/${year}` : ''
}

/**
 * 'DD/MM/YYYY' (also d/m/yyyy, '-' or '.' separators, or ISO 'YYYY-MM-DD') → ISO 'YYYY-MM-DD'.
 * Returns null for incomplete text or a date that doesn't exist (31/02/2026).
 */
export function parseDisplayDate(text: string | null | undefined): string | null {
  const value = (text || '').trim()
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (iso) return isoIfReal(Number(iso[1]), Number(iso[2]), Number(iso[3]))
  const match = DISPLAY_DATE.exec(value)
  if (!match) return null
  return isoIfReal(Number(match[3]), Number(match[2]), Number(match[1]))
}

/**
 * Formats what the user typed as dd/mm/yyyy: slashes are inserted once the
 * next part starts, so backspacing over one never gets stuck. A separator typed
 * after a single digit pads it ("1/" → "01/") unless `pad` is false (deletions).
 */
export function maskDisplayDate(raw: string, { pad = true } = {}): string {
  const segments = ['', '', '']
  const sizes = [2, 2, 4]
  let i = 0
  for (const char of raw) {
    if (/\d/.test(char)) {
      if (segments[i].length === sizes[i]) {
        if (i === 2) break
        i++
      }
      segments[i] += char
    } else if (/[/.\-\s]/.test(char) && i < 2 && segments[i].length > 0) {
      if (pad) segments[i] = segments[i].padStart(2, '0')
      i++
    }
  }
  return segments.slice(0, i + 1).join('/')
}
