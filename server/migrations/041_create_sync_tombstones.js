// Migration 041: sync_tombstones — records hard deletes so every phone removes
// its cached copy on the next incremental pull (/api/sync/pull?since=...).
// Soft-deleted tables (animals) keep using deleted_at; this covers the rest.
// Rows older than the sync retention window are trimmed by cron/retention.js.

exports.up = async function (knex) {
  await knex.schema.createTable('sync_tombstones', (table) => {
    table.string('id', 36).primary()
    table.string('farm_id', 36).notNullable().references('id').inTable('farms')
    table.string('entity_type', 50).notNullable()
    table.string('entity_id', 36).notNullable()
    table.string('deleted_at', 30).notNullable()
    table.index(['farm_id', 'deleted_at'], 'idx_sync_tombstones_farm_deleted')
  })
}

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists('sync_tombstones')
}
