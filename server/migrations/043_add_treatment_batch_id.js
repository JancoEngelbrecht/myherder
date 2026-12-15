// Migration 043: treatments.batch_id — groups the treatments saved together by
// "treat a group" so the whole batch can be shown and undone. NULL for every
// single treatment (existing rows keep behaving exactly as before).
//
// Plain nullable column, no foreign key: a batch is only a shared label.
// Idempotent: skips whatever already exists.

const INDEX = 'idx_treatments_farm_batch'

exports.up = async function (knex) {
  if (!(await knex.schema.hasColumn('treatments', 'batch_id'))) {
    await knex.schema.alterTable('treatments', (table) => {
      table.string('batch_id', 36).nullable()
    })
  }
  await knex.schema.alterTable('treatments', (table) => {
    table.index(['farm_id', 'batch_id'], INDEX)
  })
}

exports.down = async function (knex) {
  await knex.schema.alterTable('treatments', (table) => {
    table.dropIndex(['farm_id', 'batch_id'], INDEX)
  })
  await knex.schema.alterTable('treatments', (table) => {
    table.dropColumn('batch_id')
  })
}
