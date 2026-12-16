// Migration 044: breeding push alerts (Phase 20D)
//   push_subscriptions       one row per phone (browser) a user turned alerts on for
//   breeding_alert_settings  the farm's alert rules (admin), one row per farm
//   breeding_alert_mutes     per-animal, per-alert-type "stop phone alerts" (synced entity)
//   push_deliveries          one row per phone per alert sent: sent/failed, shown receipt
//
// Idempotent: each table is skipped when it already exists.

exports.up = async function (knex) {
  if (!(await knex.schema.hasTable('push_subscriptions'))) {
    await knex.schema.createTable('push_subscriptions', (table) => {
      table.string('id', 36).primary()
      table.string('user_id', 36).notNullable().references('id').inTable('users')
      table.string('farm_id', 36).notNullable().references('id').inTable('farms')
      table.text('endpoint').notNullable()
      // sha256 of the endpoint: MySQL cannot put a UNIQUE index on a TEXT column
      table.string('endpoint_hash', 64).notNullable()
      table.string('p256dh', 255).notNullable()
      table.string('auth', 255).notNullable()
      table.string('created_at', 30).notNullable()
      table.string('last_seen_at', 30).nullable()
      table.unique(['user_id', 'endpoint_hash'], 'uq_push_subscriptions_user_endpoint')
      table.index(['farm_id'], 'idx_push_subscriptions_farm')
      table.index(['endpoint_hash'], 'idx_push_subscriptions_endpoint')
    })
  }

  if (!(await knex.schema.hasTable('breeding_alert_settings'))) {
    await knex.schema.createTable('breeding_alert_settings', (table) => {
      table.string('farm_id', 36).primary().references('id').inTable('farms')
      table.boolean('enabled').notNullable().defaultTo(true)
      table.text('types').notNullable()
      table.text('send_times').notNullable()
      table.text('send_days').notNullable()
      // Set only when the send times or days really change (a time added after it passed
      // today starts tomorrow); other edits leave it alone
      table.string('send_times_changed_at', 30).nullable()
      table.string('updated_at', 30).notNullable()
    })
  }

  if (!(await knex.schema.hasTable('breeding_alert_mutes'))) {
    await knex.schema.createTable('breeding_alert_mutes', (table) => {
      table.string('id', 36).primary()
      table.string('farm_id', 36).notNullable().references('id').inTable('farms')
      table.string('animal_id', 36).notNullable().references('id').inTable('animals')
      table.string('event_type', 30).notNullable()
      table.string('muted_by', 36).nullable()
      table.string('created_at', 30).notNullable()
      table.string('updated_at', 30).notNullable()
      table.unique(['animal_id', 'event_type'], 'uq_breeding_alert_mutes_animal_type')
      table.index(['farm_id', 'updated_at'], 'idx_breeding_alert_mutes_farm_updated')
    })
  }

  if (!(await knex.schema.hasTable('push_deliveries'))) {
    await knex.schema.createTable('push_deliveries', (table) => {
      table.string('id', 36).primary()
      table.string('farm_id', 36).notNullable().references('id').inTable('farms')
      // farmId:date:HH:MM:type — one alert at one send time
      table.string('scope_key', 120).notNullable()
      table
        .string('subscription_id', 36)
        .notNullable()
        .references('id')
        .inTable('push_subscriptions')
        .onDelete('CASCADE')
      table.string('status', 10).notNullable()
      table.integer('attempts').notNullable().defaultTo(0)
      table.string('created_at', 30).notNullable()
      table.string('sent_at', 30).nullable()
      table.string('shown_at', 30).nullable()
      table.unique(['scope_key', 'subscription_id'], 'uq_push_deliveries_scope_subscription')
      table.index(['created_at'], 'idx_push_deliveries_created')
    })
  }
}

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists('push_deliveries')
  await knex.schema.dropTableIfExists('breeding_alert_mutes')
  await knex.schema.dropTableIfExists('breeding_alert_settings')
  await knex.schema.dropTableIfExists('push_subscriptions')
}
