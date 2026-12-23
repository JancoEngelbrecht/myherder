// Migration 052 (Phase 29, part B): milk_taken_out — milk taken out of the usable milk of
// one milking session (bigger calves, household use, spilled or spoiled, other), not tied to
// a cow. Several rows per session are normal. Synced entity `milkTakenOut`.
// Column types match milk_records. Idempotent: skipped when the table already exists.

exports.up = async function (knex) {
  if (await knex.schema.hasTable('milk_taken_out')) return
  await knex.schema.createTable('milk_taken_out', (table) => {
    table.string('id', 36).primary()
    table.string('farm_id', 36).notNullable().references('id').inTable('farms')
    table.date('recording_date').notNullable()
    // Not an enum (unlike milk_records): the write service checks it against MILK_SESSIONS
    table.string('session', 20).notNullable()
    table.decimal('litres', 7, 2).notNullable()
    table.string('reason', 20).notNullable()
    table.string('note', 255).nullable()
    table.string('recorded_by', 36).notNullable().references('id').inTable('users')
    table.timestamp('created_at').defaultTo(knex.fn.now())
    table.timestamp('updated_at').defaultTo(knex.fn.now())
    table.index(['farm_id', 'recording_date'], 'idx_milk_taken_out_farm_date')
    table.index(['farm_id', 'updated_at'], 'idx_milk_taken_out_farm_updated')
  })
}

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists('milk_taken_out')
}
