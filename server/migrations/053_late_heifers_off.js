// Migration 053 (Phase 34): "Heifers ready to breed" became "late heifers" (18+ months,
// not confirmed pregnant), off until an admin switches it on. Farms that already saved
// their alert settings have heifer_ready stored as on: switch it off there.
// Farms without a row run on the defaults (off). Safe to run twice.

exports.up = async function (knex) {
  if (!(await knex.schema.hasTable('breeding_alert_settings'))) return
  const rows = await knex('breeding_alert_settings').select('farm_id', 'types')
  for (const row of rows) {
    let types
    try {
      types = JSON.parse(row.types)
    } catch {
      continue
    }
    if (!types || typeof types !== 'object' || !types.heifer_ready) continue
    if (types.heifer_ready.enabled === false) continue
    types.heifer_ready = { ...types.heifer_ready, enabled: false }
    await knex('breeding_alert_settings')
      .where({ farm_id: row.farm_id })
      .update({ types: JSON.stringify(types) })
  }
}

// Nothing to undo: an admin can switch it back on in alert settings
exports.down = async function () {}
