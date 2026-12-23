// Migration 051 (Phase 29 Part A, plans/usable-milk.md):
// - milk_records.milk_use: what happened to a milking's milk. NULL normal, 'used' (calved
//   recently, the worker chose Use), 'calf' (went to the calf), 'withdrawal' (medicine).
//   The write service keeps milk_discarded = true exactly for 'calf' and 'withdrawal'.
//   Backfill: every discarded milking was a medicine withdrawal until now.
// - animals.last_calving_date: farm-local day of the animal's latest calving or lambing,
//   a real column so every device gets it with the animals (a milk-only worker pulls no
//   breeding events). Kept by the breeding write service. Backfill with the farm's date;
//   updated_at is bumped only for births in the last 14 days, so devices pull those (the
//   5-day calf milk window) and no other device's unsent animal edit turns into a conflict.
// Idempotent: each column is added only when missing; the backfill writes only differences.

const { fillMilkUseAndLastCalving } = require('./lib/milkDerivedColumns')

exports.up = async function (knex) {
  if (!(await knex.schema.hasColumn('milk_records', 'milk_use'))) {
    await knex.schema.alterTable('milk_records', (table) => {
      table.string('milk_use', 20).nullable()
    })
  }
  if (!(await knex.schema.hasColumn('animals', 'last_calving_date'))) {
    await knex.schema.alterTable('animals', (table) => {
      table.date('last_calving_date').nullable()
    })
  }
  await fillMilkUseAndLastCalving(knex, { bumpDays: 14 })
}

exports.down = async function (knex) {
  if (await knex.schema.hasColumn('animals', 'last_calving_date')) {
    await knex.schema.alterTable('animals', (table) => {
      table.dropColumn('last_calving_date')
    })
  }
  if (await knex.schema.hasColumn('milk_records', 'milk_use')) {
    await knex.schema.alterTable('milk_records', (table) => {
      table.dropColumn('milk_use')
    })
  }
}
