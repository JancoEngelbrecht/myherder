interface StatusCount {
  status: string
  count: number
}

const LEFT_FARM = new Set(['sold', 'dead'])

/** Animals still on the farm, from the `by_status` rows of `/analytics/herd-summary`. */
export function liveHerdCount(byStatus: StatusCount[] | null | undefined): number {
  return (byStatus || [])
    .filter((r) => !LEFT_FARM.has(r.status))
    .reduce((sum, r) => sum + Number(r.count), 0)
}
