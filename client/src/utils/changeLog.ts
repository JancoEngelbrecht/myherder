/**
 * What this phone saved, created or removed while a screen's request was out. The answer
 * is older than these, so it must not put them back. Same idea as the herd's
 * touch/removed logs in stores/animals.ts, for stores that need only the ids.
 */
export function createChangeLog() {
  let tick = 0
  const touchedAt = new Map<string, number>()
  const removedAt = new Map<string, number>()
  const since = (log: Map<string, number>, start: number) =>
    new Set([...log].filter(([, at]) => at > start).map(([id]) => id))

  return {
    /** Saved or created on this phone. */
    touch: (id: string) => void touchedAt.set(id, ++tick),
    /** Deleted on this phone. */
    remove: (id: string) => void removedAt.set(id, ++tick),
    /** A delete that was refused: the record is back. */
    restore: (id: string) => void removedAt.delete(id),
    /** Take before a read; the returned functions give the ids changed since then. */
    mark() {
      const start = tick
      return {
        touched: () => since(touchedAt, start),
        removed: () => since(removedAt, start),
      }
    },
  }
}
