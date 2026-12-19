// Migration 050: the sync pull now sends every medicine of a treatment. Phones only fetch
// rows that changed, so treatments with more than one medicine get a new updated_at: each
// phone then picks up just those on its next sync (no full download). Nothing else changes.
//
// (047-049 are reserved by plans/usable-milk.md and plans/dismiss-upcoming-alerts.md.)

const CHUNK = 500

exports.up = async function (knex) {
  const ids = await knex('treatment_medications')
    .groupBy('treatment_id')
    .havingRaw('COUNT(*) > 1')
    .pluck('treatment_id')
  const now = new Date().toISOString()
  for (let i = 0; i < ids.length; i += CHUNK) {
    await knex('treatments')
      .whereIn('id', ids.slice(i, i + CHUNK))
      .update({ updated_at: now })
  }
}

// A newer updated_at does no harm: nothing to undo
exports.down = async function () {}
