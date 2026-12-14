/**
 * Same slug rule as the server's toCode() (server/helpers/constants.ts) — used
 * only to show offline-created breed/issue types before the server assigns the
 * real code. server/tests/clientParity.test.ts keeps the two identical.
 */
export function toCode(name: string): string {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 50)
}
