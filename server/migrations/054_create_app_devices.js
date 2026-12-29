// Migration 054 (Phase 35): one row per (farm, user, device) that syncs, so admins can see
// which devices each user works on and which app version each runs.
//   app_version  null = a build from before Phase 35 (sends no version header)
//   *_seen_at    ISO strings, like push_subscriptions
// Not a farm record: written by services/appDevices.ts, not a write service.
// Idempotent: skipped when the table already exists.

exports.up = async function (knex) {
  if (await knex.schema.hasTable('app_devices')) return
  await knex.schema.createTable('app_devices', (table) => {
    table.string('id', 36).primary()
    table.string('farm_id', 36).notNullable().references('id').inTable('farms')
    table.string('user_id', 36).notNullable().references('id').inTable('users')
    table.string('device_id', 64).notNullable()
    table.string('app_version', 40).nullable()
    table.string('platform', 40).nullable()
    table.string('browser', 40).nullable()
    table.boolean('installed').notNullable().defaultTo(false)
    table.string('user_agent', 255).nullable()
    table.string('first_seen_at', 30).notNullable()
    table.string('last_seen_at', 30).notNullable()
    table.unique(['farm_id', 'user_id', 'device_id'], 'uq_app_devices_farm_user_device')
    table.index(['farm_id', 'last_seen_at'], 'idx_app_devices_farm_seen')
  })
}

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists('app_devices')
}
