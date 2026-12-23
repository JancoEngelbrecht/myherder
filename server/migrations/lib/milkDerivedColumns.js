// ── Derived milk columns (Phase 29, plans/usable-milk.md) ────────────
// Fills milk_records.milk_use and animals.last_calving_date from the data, for rows
// written without the write services: migration 051's backfill, and the seeds and demo
// scripts that insert milk and calvings directly. Plain JS in server/migrations/lib on
// purpose: production ships server/migrations as source (not server/helpers) and runs
// them without TypeScript; knex skips this folder. Migration 051 depends on it: keep
// its behaviour.
//
// - A discarded milking without a use was a medicine withdrawal.
// - last_calving_date = farm day (South African time, as server/helpers/farmTime.ts) of the
//   latest calving or lambing; written only where it differs. `bumpDays`: births in the
//   last N farm days also get a new updated_at, so devices pull them; null = never.

const BIRTH_TYPES = ['calving', 'lambing']
const CHUNK = 500

const farmDayFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Johannesburg',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})
const farmDay = (at) => farmDayFormat.format(at)
const addDays = (date, days) => {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10)
}
const toDate = (v) => (v instanceof Date ? v : new Date(String(v)))

async function fillMilkUseAndLastCalving(knex, { bumpDays = null } = {}) {
  await knex('milk_records')
    .where('milk_discarded', true)
    .whereNull('milk_use')
    .update({ milk_use: 'withdrawal' })

  const births = await knex('breeding_events')
    .whereIn('event_type', BIRTH_TYPES)
    .select('animal_id', 'farm_id', 'event_date')
  const latest = new Map()
  for (const b of births) {
    const at = toDate(b.event_date)
    if (Number.isNaN(at.getTime())) continue
    const day = farmDay(at)
    const prev = latest.get(b.animal_id)
    if (!prev || day > prev.day) latest.set(b.animal_id, { day, farmId: b.farm_id })
  }

  const bumpFrom = bumpDays == null ? null : addDays(farmDay(new Date()), -bumpDays)
  const now = new Date().toISOString()
  // Grouped by farm and date: a handful of updates, not one per animal
  const groups = new Map()
  for (const [animalId, { day, farmId }] of latest) {
    const key = `${farmId}|${day}`
    if (!groups.has(key)) groups.set(key, { farmId, day, ids: [] })
    groups.get(key).ids.push(animalId)
  }
  for (const { farmId, day, ids } of groups.values()) {
    const update = { last_calving_date: day }
    if (bumpFrom && day >= bumpFrom) update.updated_at = now
    for (let i = 0; i < ids.length; i += CHUNK) {
      await knex('animals')
        .where('farm_id', farmId)
        .whereIn('id', ids.slice(i, i + CHUNK))
        .where((q) => q.whereNull('last_calving_date').orWhereNot('last_calving_date', day))
        .update(update)
    }
  }
}

module.exports = { fillMilkUseAndLastCalving }
