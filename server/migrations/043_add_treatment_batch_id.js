// Migration 043: treatments.batch_id — groups the treatments saved together by
// "treat a group" so the whole batch can be shown and undone. NULL for every
// single treatment (existing rows keep behaving exactly as before).
//
// Plain nullable column, no foreign key: a batch is only a shared label.
// Also indexes sync_tombstones by entity, so a create can cheaply refuse an id
// that was deleted (an undone batch must not come back from a queued create).
//
// Idempotent: each step is skipped when it already exists.

const BATCH_INDEX = 'idx_treatments_farm_batch'
const TOMBSTONE_INDEX = 'idx_sync_tombstones_farm_entity'

async function hasIndex(knex, tableName, indexName) {
  const client = knex.client.config.client
  if (client === 'better-sqlite3' || client === 'sqlite3') {
    const rows = await knex.raw(`PRAGMA index_list('${tableName}')`)
    return rows.some((r) => r.name === indexName)
  }
  const [rows] = await knex.raw(
    `SELECT 1 FROM information_schema.statistics
      WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?
      LIMIT 1`,
    [tableName, indexName]
  )
  return rows.length > 0
}

exports.up = async function (knex) {
  if (!(await knex.schema.hasColumn('treatments', 'batch_id'))) {
    await knex.schema.alterTable('treatments', (table) => {
      table.string('batch_id', 36).nullable()
    })
  }
  if (!(await hasIndex(knex, 'treatments', BATCH_INDEX))) {
    await knex.schema.alterTable('treatments', (table) => {
      table.index(['farm_id', 'batch_id'], BATCH_INDEX)
    })
  }
  if (!(await hasIndex(knex, 'sync_tombstones', TOMBSTONE_INDEX))) {
    await knex.schema.alterTable('sync_tombstones', (table) => {
      table.index(['farm_id', 'entity_id'], TOMBSTONE_INDEX)
    })
  }
}

exports.down = async function (knex) {
  if (await hasIndex(knex, 'sync_tombstones', TOMBSTONE_INDEX)) {
    await knex.schema.alterTable('sync_tombstones', (table) => {
      table.dropIndex(['farm_id', 'entity_id'], TOMBSTONE_INDEX)
    })
  }
  if (await hasIndex(knex, 'treatments', BATCH_INDEX)) {
    await knex.schema.alterTable('treatments', (table) => {
      table.dropIndex(['farm_id', 'batch_id'], BATCH_INDEX)
    })
  }
  if (await knex.schema.hasColumn('treatments', 'batch_id')) {
    await knex.schema.alterTable('treatments', (table) => {
      table.dropColumn('batch_id')
    })
  }
}
