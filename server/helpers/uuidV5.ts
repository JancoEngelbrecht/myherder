// ── Name-based UUID (RFC 4122 version 5) ─────────────────────────
// Same result as `v5(name, namespace)` of the uuid package, which the phone uses
// (server/tests/clientParity.test.ts checks they agree). Written out here because
// uuid is ESM-only and the server builds to CommonJS.
import { createHash } from 'crypto'

function uuidV5(name: string, namespace: string): string {
  const hash = createHash('sha1')
    .update(Buffer.from(namespace.replace(/-/g, ''), 'hex'))
    .update(name)
    .digest()
  hash[6] = (hash[6] & 0x0f) | 0x50
  hash[8] = (hash[8] & 0x3f) | 0x80
  const hex = hash.subarray(0, 16).toString('hex')
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-')
}

module.exports = { uuidV5 }
