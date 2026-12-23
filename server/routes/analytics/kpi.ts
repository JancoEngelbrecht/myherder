const express = require('express')
const db = require('../../config/database')
const { round2 } = require('./helpers')
const { inMilkSql, lifePhaseSql } = require('../../helpers/inMilk')
const { milkSums, takenOut } = require('../../helpers/usableMilk')
const { getDueByType, ALERT_TYPES } = require('../../services/breedingDueService')
const { getSettings } = require('../../services/breedingAlertSettings')
const { farmClock } = require('../../helpers/farmTime')

/**
 * Animals of the farm (not deleted, not outside bulls), joined the way
 * lifePhaseSql()/inMilkSql() need. Sold and dead are still in: callers filter.
 */
function animalsWithPhase(farmId: string) {
  return db('animals as c')
    .leftJoin('breed_types as bt', 'c.breed_type_id', 'bt.id')
    .leftJoin('species as sp', 'c.species_id', 'sp.id')
    .where('c.farm_id', farmId)
    .whereNull('c.deleted_at')
    .where('c.is_external', false)
}

/** Breeding actions due: everything the Breeding page lists today (same rules, same windows). */
async function countBreedingDue(farmId: string): Promise<number> {
  const settings = await getSettings(db, farmId)
  const daysAhead = Object.fromEntries(
    ALERT_TYPES.map((type: string) => [type, settings.types[type].days_ahead])
  )
  const due = await getDueByType(db, farmId, { today: farmClock().date, daysAhead })
  return Object.values(due).reduce((sum: number, items: any) => sum + items.length, 0) as number
}

const router = express.Router()

// GET /api/analytics/daily-kpis
router.get('/daily-kpis', async (req, res, next) => {
  try {
    // The farm's own date (the server runs on UTC, the farm 2 hours ahead)
    const today = farmClock().date
    const sevenAgoStr = new Date(Date.parse(`${today}T00:00:00Z`) - 7 * 86400000)
      .toISOString()
      .slice(0, 10)

    const farmId = req.farmId
    const [milkToday, milk7d, cowsToday, expected, healthOpen, breedingDue, outToday, out7d] =
      await Promise.all([
        db('milk_records')
          .where('farm_id', farmId)
          .where('recording_date', today)
          // Usable milk (Phase 29): withdrawal and calf milk are not production
          .select(db.raw(`${milkSums().usable} as total`))
          .first(),
        db('milk_records')
          .where('farm_id', farmId)
          .where('recording_date', '>=', sevenAgoStr)
          .where('recording_date', '<', today)
          .select(db.raw(`${milkSums().usable} as total`))
          .first(),
        db('milk_records')
          .where('farm_id', farmId)
          .where('recording_date', today)
          .countDistinct('animal_id as count')
          .first(),
        // Expected at milking: every animal in milk (calved cows / ewes, not dry)
        animalsWithPhase(farmId).whereRaw(inMilkSql()).count('* as count').first(),
        db('health_issues')
          .where('farm_id', farmId)
          .whereIn('status', ['open', 'treating'])
          .count('* as count')
          .first(),
        countBreedingDue(farmId),
        // Milk taken out (part B) leaves the usable milk too
        takenOut(db, farmId).where('recording_date', today).sum('litres as total').first(),
        takenOut(db, farmId)
          .where('recording_date', '>=', sevenAgoStr)
          .where('recording_date', '<', today)
          .sum('litres as total')
          .first(),
      ])

    const usable = (milk, out) => (Number(milk?.total) || 0) - (Number(out?.total) || 0)
    const litres_today = round2(usable(milkToday, outToday))
    const litres_7day_avg = round2(usable(milk7d, out7d) / 7)
    const cows_milked_today = Number(cowsToday?.count) || 0
    const cows_expected = Number(expected?.count) || 0
    const active_health_issues = Number(healthOpen?.count) || 0
    const breeding_actions_due = breedingDue

    res.json({
      litres_today,
      litres_7day_avg,
      cows_milked_today,
      cows_expected,
      active_health_issues,
      breeding_actions_due,
    })
  } catch (err) {
    next(err)
  }
})

// GET /api/analytics/herd-summary
router.get('/herd-summary', async (req, res, next) => {
  try {
    const farmId = req.farmId
    // Run aggregation and status breakdown in parallel
    const [[summary], statusRows] = await Promise.all([
      animalsWithPhase(farmId).select(
        db.raw('COUNT(*) as total'),
        // Males/females on the farm today (sold and dead left out)
        db.raw(
          "SUM(CASE WHEN c.sex = 'male' AND c.status NOT IN ('sold', 'dead') THEN 1 ELSE 0 END) as males"
        ),
        db.raw(
          "SUM(CASE WHEN c.sex = 'female' AND c.status NOT IN ('sold', 'dead') THEN 1 ELSE 0 END) as females"
        ),
        db.raw(
          "SUM(CASE WHEN c.sex = 'female' AND c.status = 'dry' THEN 1 ELSE 0 END) as dry_count"
        ),
        db.raw(`SUM(CASE WHEN ${inMilkSql()} THEN 1 ELSE 0 END) as milking_count`),
        // Replacements: live uncalved females past calf age (age-based or set by hand)
        db.raw(
          `SUM(CASE WHEN c.sex = 'female' AND c.status NOT IN ('sold', 'dead') AND (${lifePhaseSql()}) = 'heifer' THEN 1 ELSE 0 END) as heifer_count`
        )
      ),
      db('animals')
        .where('farm_id', farmId)
        .whereNull('deleted_at')
        .where('is_external', false)
        .select('status')
        .count('* as count')
        .groupBy('status'),
    ])

    const total = Number(summary.total) || 0
    const males = Number(summary.males) || 0
    const females = Number(summary.females) || 0
    const dry_count = Number(summary.dry_count) || 0
    const milking_count = Number(summary.milking_count) || 0
    const heifer_count = Number(summary.heifer_count) || 0

    const by_status = statusRows.map((r) => ({ status: r.status, count: Number(r.count) }))

    const replacement_rate = milking_count > 0 ? round2((heifer_count / milking_count) * 100) : 0

    res.json({
      total,
      by_status,
      milking_count,
      dry_count,
      heifer_count,
      males,
      females,
      replacement_rate,
    })
  } catch (err) {
    next(err)
  }
})

module.exports = router
