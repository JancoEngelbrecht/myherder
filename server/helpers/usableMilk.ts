// ── Usable milk (Phase 29, plans/usable-milk.md) ─────────────────
// The one place that says which litres count as what. Two totals, always labelled:
//   given  = every litre recorded per cow (how good a cow is: producers, per cow per day,
//            herd-list yield filter)
//   usable = given − withdrawal − calf (milk screen, KPIs, monthly trend, revenue,
//            production report)
// The milk records write service keeps milk_discarded = true exactly for milk_use
// 'withdrawal' and 'calf', so usable is "not discarded". A discarded row without a
// use (data written around the write service) counts as withdrawal, so
// withdrawal + calf = discarded always.

/** SQL sums over milk_records; `alias` is the table alias ('mr' → mr.litres). */
function milkSums(alias = '') {
  const col = (name: string) => (alias ? `${alias}.${name}` : name)
  const litres = col('litres')
  const discarded = `${col('milk_discarded')} = 1`
  // COALESCE: a NULL use must not make the comparison NULL (CASE would skip the row)
  const use = `COALESCE(${col('milk_use')}, '')`
  return {
    given: `SUM(${litres})`,
    usable: `SUM(CASE WHEN ${discarded} THEN 0 ELSE ${litres} END)`,
    discarded: `SUM(CASE WHEN ${discarded} THEN ${litres} ELSE 0 END)`,
    calf: `SUM(CASE WHEN ${discarded} AND ${use} = 'calf' THEN ${litres} ELSE 0 END)`,
    withdrawal: `SUM(CASE WHEN ${discarded} AND ${use} <> 'calf' THEN ${litres} ELSE 0 END)`,
  }
}

/** Where-clause for usable milkings only (knex builder). */
function whereUsable(query: any, alias = '') {
  return query.where(alias ? `${alias}.milk_discarded` : 'milk_discarded', false)
}

module.exports = { milkSums, whereUsable }
