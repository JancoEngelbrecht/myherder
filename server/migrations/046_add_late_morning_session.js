// Migration 046: milk_records.session also accepts 'late_morning' (09:00-11:59), for
// farms that milk three times a day before evening (04:00, 10:00, 15:00).
//
// MySQL: the value goes at the END of the enum, so existing rows are not rewritten;
// queries sort sessions with sessionOrderSql(), never by the column itself.
// SQLite: a CHECK can't be altered, so the table is rebuilt from its own definition
// with only the CHECK changed (columns, unique key and indexes stay as they are).

const OLD = ['morning', 'afternoon', 'evening']
const NEW = [...OLD, 'late_morning']

const quoted = (sessions) => sessions.map((s) => `'${s}'`).join(', ')

async function setSessions(knex, sessions) {
  if (knex.client.config.client !== 'better-sqlite3') {
    await knex.raw(
      `ALTER TABLE milk_records MODIFY COLUMN session ENUM(${quoted(sessions)}) NOT NULL`
    )
    return
  }

  const [{ sql }] = await knex('sqlite_master')
    .where({ type: 'table', name: 'milk_records' })
    .select('sql')
  const indexes = await knex('sqlite_master')
    .where({ type: 'index', tbl_name: 'milk_records' })
    .whereNotNull('sql')
    .pluck('sql')

  const rebuilt = sql
    .replace(/^CREATE TABLE\s+["`]?milk_records["`]?/i, 'CREATE TABLE milk_records_new')
    .replace(/(["`]?session["`]?\s+IN\s*)\([^)]*\)/i, `$1(${quoted(sessions)})`)
  if (!rebuilt.startsWith('CREATE TABLE milk_records_new') || !rebuilt.includes(quoted(sessions))) {
    throw new Error('Migration 046: unexpected milk_records definition, nothing changed')
  }

  await knex.raw('PRAGMA foreign_keys = OFF')
  await knex.raw('BEGIN')
  try {
    await knex.raw(rebuilt)
    // Same definition, so the same columns in the same order
    await knex.raw('INSERT INTO milk_records_new SELECT * FROM milk_records')
    await knex.raw('DROP TABLE milk_records')
    await knex.raw('ALTER TABLE milk_records_new RENAME TO milk_records')
    for (const index of indexes) await knex.raw(index)
    await knex.raw('COMMIT')
  } catch (err) {
    await knex.raw('ROLLBACK')
    throw err
  } finally {
    await knex.raw('PRAGMA foreign_keys = ON')
  }
}

exports.up = (knex) => setSessions(knex, NEW)

exports.down = async function (knex) {
  // Without the value MySQL would blank these rows' session: never lose a milking
  const row = await knex('milk_records').where('session', 'late_morning').first('id')
  if (row) throw new Error('Migration 046: late_morning milk records exist, cannot roll back')
  await setSessions(knex, OLD)
}

// PRAGMA foreign_keys has no effect inside a transaction
exports.config = { transaction: false }
