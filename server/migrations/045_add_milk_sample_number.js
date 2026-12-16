// Migration 045: milk_records.sample_number — the lab bottle number ("monster nommer")
// for one cow's milking on a milk recording (test) day. Free text, max 20 chars,
// NULL when no sample was taken (every existing row).
//
// No index: it is only searched together with farm/date filters, like notes.
// Idempotent: skipped when the column already exists.

exports.up = async function (knex) {
  if (!(await knex.schema.hasColumn('milk_records', 'sample_number'))) {
    await knex.schema.alterTable('milk_records', (table) => {
      table.string('sample_number', 20).nullable()
    })
  }
}

exports.down = async function (knex) {
  if (await knex.schema.hasColumn('milk_records', 'sample_number')) {
    await knex.schema.alterTable('milk_records', (table) => {
      table.dropColumn('sample_number')
    })
  }
}
