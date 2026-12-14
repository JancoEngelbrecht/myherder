// Migration 042: index on milk_records.animal_id.
//
// The FK milk_records.animal_id → animals.id has no index that starts with
// animal_id (the unique key starts with farm_id). On MySQL/MariaDB that makes
// every hard delete of an animal fail with error 1451, even with no milk rows
// pointing at it — so the farm hard delete (DELETE /api/farms/:id) fails for
// any farm with animals — and per-animal milk queries scan the whole table.
//
// Idempotent: creates the index only when no index already starts with animal_id.

const INDEX = 'idx_milk_records_animal_id'

async function hasLeadingAnimalIndex(knex) {
  const client = knex.client.config.client
  if (client === 'better-sqlite3' || client === 'sqlite3') {
    const indexes = await knex.raw(`PRAGMA index_list('milk_records')`)
    for (const { name } of indexes) {
      const columns = await knex.raw(`PRAGMA index_info('${name}')`)
      const first = columns.find((c) => c.seqno === 0)
      if (first?.name === 'animal_id') return true
    }
    return false
  }
  const [rows] = await knex.raw(
    `SELECT 1 FROM information_schema.statistics
      WHERE table_schema = DATABASE() AND table_name = 'milk_records'
        AND column_name = 'animal_id' AND seq_in_index = 1
      LIMIT 1`
  )
  return rows.length > 0
}

exports.up = async function (knex) {
  if (await hasLeadingAnimalIndex(knex)) return
  await knex.schema.alterTable('milk_records', (table) => {
    table.index(['animal_id'], INDEX)
  })
}

exports.down = async function (knex) {
  // Drop only the index this migration created (by name)
  const client = knex.client.config.client
  if (client === 'better-sqlite3' || client === 'sqlite3') {
    await knex.raw(`DROP INDEX IF EXISTS ${INDEX}`)
    return
  }
  const [rows] = await knex.raw(
    `SELECT 1 FROM information_schema.statistics
      WHERE table_schema = DATABASE() AND table_name = 'milk_records' AND index_name = ?
      LIMIT 1`,
    [INDEX]
  )
  if (rows.length) {
    await knex.schema.alterTable('milk_records', (table) => {
      table.dropIndex(['animal_id'], INDEX)
    })
  }
}
