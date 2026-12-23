// @ts-nocheck
const express = require('express')
const db = require('../../config/database')
const { getExpectedCalvings } = require('../../services/breedingDueService')
const { lifePhaseSql } = require('../../helpers/inMilk')
const {
  toStr,
  round2,
  localDate,
  defaultRange,
  monthExpr,
  MS_PER_DAY,
  PREDICTION_MONTHS,
  getIssueTypeDefMap,
  parseIssueCodes,
  batchCountServices,
  onFarm,
} = require('./helpers')

const SERVICE_EVENTS = ['ai_insemination', 'bull_service']
/** Events that end a pregnancy: a service before them is no longer waiting for a check. */
const PREGNANCY_ENDS = ['calving', 'abortion']
/** Too young to breed: left out of the breeding numbers. */
const YOUNG_PHASES = ['calf', 'lamb']

const router = express.Router()

// GET /api/analytics/breeding-overview
router.get('/breeding-overview', async (req, res, next) => {
  try {
    const { start, endTs } = defaultRange(req.query.from, req.query.to)

    const farmId = req.farmId
    // ── Repro status categories (current herd snapshot) ──────────
    // Base population: females on the farm old enough to breed (calves and lambs left out)
    const activeFemales = (
      await onFarm(
        db('animals as c')
          .leftJoin('breed_types as bt', 'c.breed_type_id', 'bt.id')
          .leftJoin('species as sp', 'c.species_id', 'sp.id')
          .where('c.farm_id', farmId),
        'c'
      )
        .where('c.sex', 'female')
        .select('c.id', 'c.status', db.raw(`(${lifePhaseSql()}) as phase`))
    ).filter((c) => !YOUNG_PHASES.includes(c.phase))

    const femaleIds = activeFemales.map((c) => c.id)

    // Derive pregnant count from activeFemales — avoids a redundant query
    const pregnant_count = activeFemales.filter((f) => f.status === 'pregnant').length

    // Pregnant = status pregnant
    const pregnantIds = new Set(
      activeFemales.filter((c) => c.status === 'pregnant').map((c) => c.id)
    )

    // Dry = status dry
    const dryIds = new Set(activeFemales.filter((c) => c.status === 'dry').map((c) => c.id))

    // ── Run independent queries in parallel ─────────────────────
    const today = new Date()
    const sixMonthsLater = new Date()
    sixMonthsLater.setMonth(sixMonthsLater.getMonth() + 6)
    const todayStr = localDate(today)
    const futureStr = localDate(sixMonthsLater)

    const [bredRows, cowsWithEvents, abortionRow, pregPositiveRow, calvingRows, positiveChecks] =
      await Promise.all([
        // Bred awaiting check = served, and since then no preg check and no calving/abortion
        femaleIds.length > 0
          ? db('breeding_events as latest_ins')
              .where('latest_ins.farm_id', farmId)
              .whereIn('latest_ins.animal_id', femaleIds)
              .whereIn('latest_ins.event_type', SERVICE_EVENTS)
              .whereNotExists(function () {
                this.select(db.raw(1))
                  .from('breeding_events as pc')
                  .whereRaw('pc.animal_id = latest_ins.animal_id')
                  .whereIn('pc.event_type', [
                    'preg_check_positive',
                    'preg_check_negative',
                    ...PREGNANCY_ENDS,
                  ])
                  .whereRaw('pc.event_date >= latest_ins.event_date')
              })
              .select('latest_ins.animal_id')
              .groupBy('latest_ins.animal_id')
          : Promise.resolve([]),
        // Females ever served (a heifer with none is "not bred yet")
        femaleIds.length > 0
          ? db('breeding_events')
              .where('farm_id', farmId)
              .whereIn('animal_id', femaleIds)
              .whereIn('event_type', SERVICE_EVENTS)
              .select('animal_id')
              .groupBy('animal_id')
          : Promise.resolve([]),
        // Abortion count in date range
        db('breeding_events')
          .where('farm_id', farmId)
          .where('event_type', 'abortion')
          .whereBetween('event_date', [start, endTs])
          .count('* as count')
          .first(),
        // Distinct cows with positive preg check in date range
        db('breeding_events')
          .where('farm_id', farmId)
          .where('event_type', 'preg_check_positive')
          .whereBetween('event_date', [start, endTs])
          .countDistinct('animal_id as count')
          .first(),
        // Expected calvings per month (next 6 months)
        getExpectedCalvings(db, farmId, { from: todayStr, to: futureStr }),
        // Positive checks for services per conception
        db('breeding_events')
          .where('farm_id', farmId)
          .where('event_type', 'preg_check_positive')
          .whereBetween('event_date', [start, endTs])
          .select('id', 'animal_id', 'event_date'),
      ])

    // ── Derive repro status categories from parallel results ─────
    const bredAwaitingIds = new Set()
    for (const row of bredRows) {
      if (!pregnantIds.has(row.animal_id) && !dryIds.has(row.animal_id)) {
        bredAwaitingIds.add(row.animal_id)
      }
    }

    const heiferNotBredIds = new Set()
    const cowsWithEventsSet = new Set(cowsWithEvents.map((r) => r.animal_id))
    for (const cow of activeFemales) {
      if (
        cow.phase === 'heifer' &&
        !pregnantIds.has(cow.id) &&
        !dryIds.has(cow.id) &&
        !bredAwaitingIds.has(cow.id) &&
        !cowsWithEventsSet.has(cow.id)
      ) {
        heiferNotBredIds.add(cow.id)
      }
    }

    const not_pregnant_count = activeFemales.filter(
      (c) =>
        !pregnantIds.has(c.id) &&
        !dryIds.has(c.id) &&
        !bredAwaitingIds.has(c.id) &&
        !heiferNotBredIds.has(c.id)
    ).length

    const repro_status = {
      pregnant: pregnantIds.size,
      not_pregnant: not_pregnant_count,
      bred_awaiting_check: bredAwaitingIds.size,
      dry: dryIds.size,
      heifer_not_bred: heiferNotBredIds.size,
    }

    const abortion_count = Number(abortionRow?.count) || 0

    const pregPositiveCount = Number(pregPositiveRow?.count) || 0
    const eligibleFemales = activeFemales.length
    const pregnancy_rate =
      eligibleFemales > 0 ? round2((pregPositiveCount / eligibleFemales) * 100) : null

    const calvingMonths = new Map()
    for (const row of calvingRows) {
      const month = toStr(row.expected_calving).slice(0, 7)
      const entry = calvingMonths.get(month) || { month, count: 0, confirmed: 0, unchecked: 0 }
      entry.count++
      entry[row.confirmed ? 'confirmed' : 'unchecked']++
      calvingMonths.set(month, entry)
    }
    const calvings_by_month = [...calvingMonths.values()].sort((a, b) =>
      a.month.localeCompare(b.month)
    )

    const serviceCountMap = await batchCountServices(positiveChecks, farmId)

    let totalServices = 0
    let conceptionCount = 0

    for (const check of positiveChecks) {
      const services = serviceCountMap.get(check.id) || 0
      if (services > 0) {
        totalServices += services
        conceptionCount++
      }
    }

    const avg_services_per_conception =
      conceptionCount > 0 ? round2(totalServices / conceptionCount) : null

    res.json({
      pregnant_count,
      not_pregnant_count,
      repro_status,
      abortion_count,
      pregnancy_rate,
      calvings_by_month,
      avg_services_per_conception,
    })
  } catch (err) {
    next(err)
  }
})

// GET /api/analytics/breeding-activity
router.get('/breeding-activity', async (req, res, next) => {
  try {
    const { start, endTs } = defaultRange(req.query.from, req.query.to)

    // Monthly insemination + conception counts (parallel)
    const [insRows, conRows] = await Promise.all([
      db('breeding_events')
        .where('farm_id', req.farmId)
        .whereIn('event_type', ['ai_insemination', 'bull_service'])
        .whereBetween('event_date', [start, endTs])
        .select(db.raw(`${monthExpr('event_date')} as month`))
        .count('* as count')
        .groupByRaw(monthExpr('event_date'))
        .orderBy('month'),
      db('breeding_events')
        .where('farm_id', req.farmId)
        .where('event_type', 'preg_check_positive')
        .whereBetween('event_date', [start, endTs])
        .select(db.raw(`${monthExpr('event_date')} as month`))
        .count('* as count')
        .groupByRaw(monthExpr('event_date'))
        .orderBy('month'),
    ])

    // Merge into unified months array
    const insMap = {}
    for (const r of insRows) insMap[r.month] = Number(r.count)
    const conMap = {}
    for (const r of conRows) conMap[r.month] = Number(r.count)

    const allMonths = [...new Set([...Object.keys(insMap), ...Object.keys(conMap)])].sort()
    const months = allMonths.map((month) => ({
      month,
      inseminations: insMap[month] || 0,
      conceptions: conMap[month] || 0,
    }))

    res.json({ months })
  } catch (err) {
    next(err)
  }
})

// GET /api/analytics/conception-rate
router.get('/conception-rate', async (req, res, next) => {
  try {
    const { start, endTs } = defaultRange(req.query.from, req.query.to)

    const positiveChecks = await db('breeding_events')
      .where('farm_id', req.farmId)
      .where('event_type', 'preg_check_positive')
      .whereBetween('event_date', [start, endTs])
      .select('id', 'animal_id', 'event_date')

    const serviceCountMap = await batchCountServices(positiveChecks, req.farmId)

    let total_first_services = 0
    let first_service_conceptions = 0
    const monthlyData = {} // { 'YYYY-MM': { total, conceptions } }

    for (const check of positiveChecks) {
      const services = serviceCountMap.get(check.id) || 0
      if (services === 0) continue

      const month = toStr(check.event_date).slice(0, 7)
      if (!monthlyData[month]) monthlyData[month] = { total: 0, conceptions: 0 }

      total_first_services++
      monthlyData[month].total++
      if (services === 1) {
        first_service_conceptions++
        monthlyData[month].conceptions++
      }
    }

    const first_service_rate =
      total_first_services > 0
        ? Math.round((first_service_conceptions / total_first_services) * 1000) / 10
        : null

    const by_month = Object.entries(monthlyData)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, data]) => ({
        month,
        rate: data.total > 0 ? Math.round((data.conceptions / data.total) * 1000) / 10 : 0,
        total: data.total,
        conceptions: data.conceptions,
      }))

    res.json({
      first_service_rate,
      total_first_services,
      first_service_conceptions,
      by_month,
    })
  } catch (err) {
    next(err)
  }
})

// GET /api/analytics/calving-interval
router.get('/calving-interval', async (req, res, next) => {
  try {
    const { start, endTs } = defaultRange(req.query.from, req.query.to)
    // Every calving of the animals that calved in the period: the interval to a calving in
    // the period counts from the one before it, whenever that was
    const rows = await db('breeding_events as be')
      .where('be.farm_id', req.farmId)
      .join('animals as c', 'be.animal_id', 'c.id')
      .whereNull('c.deleted_at')
      .where('be.event_type', 'calving')
      .whereIn(
        'be.animal_id',
        db('breeding_events')
          .where('farm_id', req.farmId)
          .where('event_type', 'calving')
          .whereBetween('event_date', [start, endTs])
          .select('animal_id')
      )
      .where('be.event_date', '<=', endTs)
      .select('be.animal_id', 'be.event_date', 'c.tag_number', 'c.name')
      .orderBy(['be.animal_id', 'be.event_date'])

    // Group calvings by animal
    const byCow = {}
    for (const row of rows) {
      if (!byCow[row.animal_id]) {
        byCow[row.animal_id] = { tag_number: row.tag_number, name: row.name, dates: [] }
      }
      byCow[row.animal_id].dates.push(row.event_date)
    }

    // Per animal: average of the intervals that end in the period (needs a calving before)
    const intervals = []
    for (const [animal_id, animal] of Object.entries(byCow)) {
      const gaps = []
      for (let i = 1; i < animal.dates.length; i++) {
        if (toStr(animal.dates[i]) < start) continue
        const diff = new Date(animal.dates[i]) - new Date(animal.dates[i - 1])
        gaps.push(Math.round(diff / MS_PER_DAY))
      }
      if (gaps.length === 0) continue
      intervals.push({
        cow_id: animal_id,
        tag_number: animal.tag_number,
        name: animal.name,
        interval_days: Math.round(gaps.reduce((sum, d) => sum + d, 0) / gaps.length),
        calving_count: gaps.length + 1,
      })
    }

    const avg_calving_interval_days =
      intervals.length > 0
        ? Math.round(intervals.reduce((sum, r) => sum + r.interval_days, 0) / intervals.length)
        : null

    res.json({
      avg_calving_interval_days,
      cow_count: intervals.length,
      intervals,
    })
  } catch (err) {
    next(err)
  }
})

// GET /api/analytics/days-open
router.get('/days-open', async (req, res, next) => {
  try {
    const { start, endTs } = defaultRange(req.query.from, req.query.to)

    // Fetch calvings and preg checks in parallel
    const [calvings, pregChecks] = await Promise.all([
      db('breeding_events as be')
        .where('be.farm_id', req.farmId)
        .join('animals as c', 'be.animal_id', 'c.id')
        .whereNull('c.deleted_at')
        .where('be.event_type', 'calving')
        .whereBetween('be.event_date', [start, endTs])
        .select('be.animal_id', 'be.event_date', 'c.tag_number', 'c.name')
        .orderBy(['be.animal_id', 'be.event_date']),
      // The check may fall after the period: a calving late in the period still counts
      db('breeding_events')
        .where('farm_id', req.farmId)
        .whereIn('event_type', ['preg_check_positive', 'calving'])
        .where('event_date', '>', start)
        .select('animal_id', 'event_type', 'event_date')
        .orderBy(['animal_id', 'event_date']),
    ])

    // Index preg checks and calvings by animal for fast lookup
    const pregByCow = {}
    const calvingsByCow = {}
    for (const ev of pregChecks) {
      const index = ev.event_type === 'calving' ? calvingsByCow : pregByCow
      ;(index[ev.animal_id] ??= []).push(ev.event_date)
    }

    // For each calving, find the next preg_check_positive for the same animal
    const seen = new Set() // one record per calving event
    const records = []

    for (const calving of calvings) {
      const checks = pregByCow[calving.animal_id] || []
      const nextCalving = (calvingsByCow[calving.animal_id] || []).find(
        (d) => d > calving.event_date
      )
      // The first positive check after this calving, before she calves again
      const nextCheck = checks.find(
        (d) => d > calving.event_date && (!nextCalving || d < nextCalving)
      )
      if (!nextCheck) continue

      // Deduplicate by calving event_date per animal
      const key = `${calving.animal_id}:${calving.event_date}`
      if (seen.has(key)) continue
      seen.add(key)

      const days_open = Math.round(
        (new Date(nextCheck) - new Date(calving.event_date)) / MS_PER_DAY
      )
      records.push({
        cow_id: calving.animal_id,
        tag_number: calving.tag_number,
        name: calving.name,
        days_open,
      })
    }

    const avg_days_open =
      records.length > 0
        ? Math.round(records.reduce((sum, r) => sum + r.days_open, 0) / records.length)
        : null

    res.json({
      avg_days_open,
      cow_count: records.length,
      records,
    })
  } catch (err) {
    next(err)
  }
})

// GET /api/analytics/seasonal-prediction
router.get('/seasonal-prediction', async (req, res, next) => {
  try {
    // Bound the query to 3 years of history to prevent unbounded full-table scans
    const threeYearsAgo = new Date()
    threeYearsAgo.setFullYear(threeYearsAgo.getFullYear() - 3)
    const lookbackStart = localDate(threeYearsAgo)

    const issues = await db('health_issues')
      .where('farm_id', req.farmId)
      .where('observed_at', '>=', lookbackStart)
      .select('issue_types', 'observed_at')

    // Build a map: { calendarMonth -> { issueCode -> count } }
    const monthCounts = {} // e.g. { 3: { mastitis: 5, lameness: 2 } }
    const yearsSet = new Set()

    for (const issue of issues) {
      if (!issue.observed_at) continue
      const date = new Date(issue.observed_at)
      const calMonth = date.getMonth() + 1 // 1-12
      const year = date.getFullYear()
      yearsSet.add(year)

      const codes = parseIssueCodes(issue.issue_types)
      if (!monthCounts[calMonth]) monthCounts[calMonth] = {}
      for (const code of codes) {
        monthCounts[calMonth][code] = (monthCounts[calMonth][code] || 0) + 1
      }
    }

    // Cap years_of_data at 3 to match the lookback window
    const totalYears = Math.min(yearsSet.size || 1, 3)

    const defMap = await getIssueTypeDefMap(req.farmId)

    // Predict for the next 2 calendar months
    const now = new Date()
    const predictions = []

    for (let offset = 1; offset <= PREDICTION_MONTHS; offset++) {
      const futureDate = new Date(now.getFullYear(), now.getMonth() + offset, 1)
      const calMonth = futureDate.getMonth() + 1
      const monthName = futureDate.toLocaleString('en', { month: 'long' })
      const monthLabel = `${futureDate.getFullYear()}-${String(calMonth).padStart(2, '0')}`

      const counts = monthCounts[calMonth] || {}
      const sorted = Object.entries(counts)
        .map(([code, count]) => ({
          type: defMap[code]?.name || code,
          code,
          emoji: defMap[code]?.emoji || '',
          historical_avg: round2(count / totalYears),
        }))
        .sort((a, b) => b.historical_avg - a.historical_avg)
        .slice(0, 3)

      predictions.push({
        month: monthLabel,
        month_name: monthName,
        issues: sorted,
      })
    }

    res.json({ predictions, years_of_data: totalYears })
  } catch (err) {
    next(err)
  }
})

module.exports = router
