/**
 * The milk sessions, in the order of the day. The client copy is
 * `client/src/utils/milkSession.ts` (clientParity test keeps them the same).
 * A new session also needs a migration: the column only accepts known values.
 */
const MILK_SESSIONS = ['morning', 'late_morning', 'afternoon', 'evening']

/** SQL that sorts by time of day (the stored values sort differently per database). */
function sessionOrderSql(column: string): string {
  const whens = MILK_SESSIONS.map((s, i) => `WHEN '${s}' THEN ${i + 1}`).join(' ')
  return `CASE ${column} ${whens} ELSE ${MILK_SESSIONS.length + 1} END`
}

/** How a report prints a session: `late_morning` → `late morning`. */
function sessionLabel(session: string): string {
  return session.replace('_', ' ')
}

module.exports = { MILK_SESSIONS, sessionOrderSql, sessionLabel }
