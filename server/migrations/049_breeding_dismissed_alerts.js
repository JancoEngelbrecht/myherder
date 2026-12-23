// Migration 049: breeding_events.dismissed_alerts — which alerts of an event were
// dismissed, as a JSON array of 'heat' | 'preg_check' | 'calving' | 'dry_off'
// (Phase 25). Dismissing one alert (e.g. the heat) leaves the event's other alerts.
// NULL on every existing row. `dismissed_at` keeps its old meaning: set = all of
// the event's alerts hidden (old rows and old app versions).
//
// Runs after 050 on production (049 was reserved earlier); the two touch different
// tables. Idempotent: skipped when the column already exists.

exports.up = async function (knex) {
  if (!(await knex.schema.hasColumn('breeding_events', 'dismissed_alerts'))) {
    await knex.schema.alterTable('breeding_events', (table) => {
      table.text('dismissed_alerts').nullable()
    })
  }
}

exports.down = async function (knex) {
  if (await knex.schema.hasColumn('breeding_events', 'dismissed_alerts')) {
    await knex.schema.alterTable('breeding_events', (table) => {
      table.dropColumn('dismissed_alerts')
    })
  }
}
