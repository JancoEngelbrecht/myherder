// @ts-nocheck
const express = require('express')
const db = require('../../config/database')
const {
  round2,
  defaultRange,
  ageYearsExpr,
  onFarm,
  herdTimeline,
  monthsBetween,
  nextMonthStart,
} = require('./helpers')

const router = express.Router()

// GET /api/analytics/age-distribution
router.get('/age-distribution', async (req, res, next) => {
  try {
    const ageExpr = ageYearsExpr('dob')
    const BRACKET_SQL = `CASE
      WHEN dob IS NULL THEN 'Unknown'
      WHEN ${ageExpr} < 1 THEN '0-1yr'
      WHEN ${ageExpr} < 2 THEN '1-2yr'
      WHEN ${ageExpr} < 5 THEN '2-5yr'
      WHEN ${ageExpr} < 8 THEN '5-8yr'
      ELSE '8+yr'
    END`

    // The herd on the farm today: sold, dead and outside bulls left out
    const rows = await onFarm(db('animals').where('farm_id', req.farmId))
      .select(
        db.raw(`${BRACKET_SQL} as bracket`),
        db.raw('COUNT(*) as count'),
        db.raw("SUM(CASE WHEN sex = 'male' THEN 1 ELSE 0 END) as males"),
        db.raw("SUM(CASE WHEN sex = 'female' THEN 1 ELSE 0 END) as females")
      )
      .groupByRaw(BRACKET_SQL)

    // Merge SQL results into ordered bracket list (ensures all brackets present)
    const ORDER = ['0-1yr', '1-2yr', '2-5yr', '5-8yr', '8+yr', 'Unknown']
    const rowMap = {}
    for (const r of rows) rowMap[r.bracket] = r

    let totalMales = 0
    let totalFemales = 0
    const brackets = ORDER.map((label) => {
      const r = rowMap[label]
      const m = Number(r?.males) || 0
      const f = Number(r?.females) || 0
      totalMales += m
      totalFemales += f
      return { label, count: Number(r?.count) || 0, males: m, females: f }
    })

    const total = brackets.reduce((sum, b) => sum + b.count, 0)

    res.json({ brackets, total, males: totalMales, females: totalFemales })
  } catch (err) {
    next(err)
  }
})

// GET /api/analytics/breed-composition
router.get('/breed-composition', async (req, res, next) => {
  try {
    const rows = await onFarm(db('animals').where('animals.farm_id', req.farmId))
      .leftJoin('breed_types', 'animals.breed_type_id', 'breed_types.id')
      .select(
        db.raw("COALESCE(breed_types.name, 'Unassigned') as name"),
        'breed_types.code as code'
      )
      .count('animals.id as count')
      .groupBy('animals.breed_type_id')
      .orderBy('count', 'desc')

    const breeds = rows.map((r) => ({
      name: r.name,
      code: r.code || null,
      count: Number(r.count),
    }))

    const total = breeds.reduce((sum, b) => sum + b.count, 0)

    res.json({ breeds, total })
  } catch (err) {
    next(err)
  }
})

// GET /api/analytics/mortality-rate
// Per month: animals that left (sold/dead) as % of the animals on the farm at some point that month
router.get('/mortality-rate', async (req, res, next) => {
  try {
    const { start, endTs } = defaultRange(req.query.from, req.query.to)
    const timeline = await herdTimeline(req.farmId)

    const byMonth = {}
    for (const a of timeline) {
      if (!a.left || a.left < start || a.left > endTs) continue
      const month = a.left.slice(0, 7)
      byMonth[month] ??= { sold: 0, dead: 0 }
      byMonth[month][a.status]++
    }

    const months = Object.keys(byMonth)
      .sort()
      .map((month) => {
        const monthStart = `${month}-01`
        const next = nextMonthStart(month)
        const present = timeline.filter(
          (a) => a.added < next && (!a.left || a.left >= monthStart)
        ).length
        const { sold, dead } = byMonth[month]
        return {
          month,
          sold,
          dead,
          rate_pct: present > 0 ? round2(((sold + dead) / present) * 100) : 0,
        }
      })

    const total_lost = months.reduce((sum, m) => sum + m.sold + m.dead, 0)
    const avg_rate_pct =
      months.length > 0 ? round2(months.reduce((sum, m) => sum + m.rate_pct, 0) / months.length) : 0

    res.json({ months, total_lost, avg_rate_pct })
  } catch (err) {
    next(err)
  }
})

// GET /api/analytics/herd-turnover
// Additions = animals entered in the app that month; removals = animals that left (sold/dead)
router.get('/herd-turnover', async (req, res, next) => {
  try {
    const { start, endTs } = defaultRange(req.query.from, req.query.to)
    const timeline = await herdTimeline(req.farmId)

    const monthMap = {}
    const bump = (date, key) => {
      if (!date || date < start || date > endTs) return
      const month = date.slice(0, 7)
      monthMap[month] ??= { additions: 0, removals: 0 }
      monthMap[month][key]++
    }
    for (const a of timeline) {
      bump(a.added, 'additions')
      bump(a.left, 'removals')
    }

    const months = Object.entries(monthMap)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, data]) => ({
        month,
        additions: data.additions,
        removals: data.removals,
        net: data.additions - data.removals,
      }))

    const total_additions = months.reduce((sum, m) => sum + m.additions, 0)
    const total_removals = months.reduce((sum, m) => sum + m.removals, 0)

    res.json({ months, total_additions, total_removals })
  } catch (err) {
    next(err)
  }
})

// GET /api/analytics/herd-size-trend
// Animals on the farm at the end of each month: entered by then and not sold/dead by then
router.get('/herd-size-trend', async (req, res, next) => {
  try {
    const { start, end } = defaultRange(req.query.from, req.query.to)
    const timeline = await herdTimeline(req.farmId)

    const months = monthsBetween(start, end).map((month) => {
      const next = nextMonthStart(month)
      const total = timeline.filter((a) => a.added < next && (!a.left || a.left >= next)).length
      return { month, total }
    })

    res.json({ months })
  } catch (err) {
    next(err)
  }
})

module.exports = router
