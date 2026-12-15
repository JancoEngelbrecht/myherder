/**
 * Split a total cost over n animals in whole cents; the remainder goes on the first
 * animal (R100 over 3 → 33.34 / 33.33 / 33.33). Mirrors splitCost() in
 * server/services/writes/treatments.ts (server/tests/clientParity.test.ts keeps them identical).
 */
export function splitCost(total: number | null | undefined, n: number): Array<number | null> {
  if (total === null || total === undefined) return Array(n).fill(null)
  const cents = Math.round(total * 100)
  const share = Math.floor(cents / n)
  const remainder = cents - share * n
  return Array.from({ length: n }, (_, i) => (share + (i === 0 ? remainder : 0)) / 100)
}
