// ── JSON column codec ─────────────────────────────────────────────
//
// SQLite stores JSON as TEXT and MySQL drivers may return either strings or
// parsed values. API responses (REST and sync pull) always expose parsed values;
// writes always store JSON text. Inputs may arrive in either form (phones can
// hold rows cached from older pulls), so decode() is applied before validation.

type Row = Record<string, any>

export function decodeJson<T extends Row | null | undefined>(
  row: T,
  columns: readonly string[],
  fallback: Record<string, unknown> = {}
): T {
  if (!row) return row
  for (const col of columns) {
    const value = row[col]
    if (typeof value !== 'string') continue
    try {
      ;(row as Row)[col] = JSON.parse(value)
    } catch {
      ;(row as Row)[col] = col in fallback ? fallback[col] : null
    }
  }
  return row
}

export function encodeJson(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value
  return JSON.stringify(value)
}

module.exports = { decodeJson, encodeJson }
