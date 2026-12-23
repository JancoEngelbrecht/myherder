const express = require('express')
const db = require('../../config/database')
const { formatDate } = require('../../services/reportService')
const { generateReport } = require('./shared')
const { sessionOrderSql, sessionLabel } = require('../../helpers/milkSessions')
const { whereUsable, takenOut } = require('../../helpers/usableMilk')

const router = express.Router()

// ── 3. Discarded and Used Milk ──────────────────────────────
// Milk that was not sold (Phase 29): medicine withdrawal, milk that went to the calf,
// then milk taken out of the usable milk (per session, no cow: tag "—"), each section
// with a subtotal (taken out also per reason), then the TOTAL. Slug stays discarded-milk.

const discardedMilkColumns = [
  { header: 'Date', key: 'date', width: 1.2 },
  { header: 'Session', key: 'session', width: 0.8 },
  { header: 'Tag #', key: 'tag_number', width: 1 },
  { header: 'Cow Name', key: 'cow_name', width: 1.2 },
  { header: 'Litres', key: 'litres', width: 0.8 },
  { header: 'Reason', key: 'reason', width: 1.5 },
  { header: 'Recorded By', key: 'recorded_by', width: 1.2 },
  { header: 'Time', key: 'time', width: 0.7 },
  { header: 'Notes', key: 'notes', width: 2 },
]

async function getDiscardedMilkData(from, to, farmId) {
  const records = await db('milk_records as mr')
    .join('animals as c', 'mr.animal_id', 'c.id')
    .join('users as u', 'mr.recorded_by', 'u.id')
    .where('mr.farm_id', farmId)
    .whereNull('c.deleted_at')
    .where('mr.milk_discarded', true)
    .where('mr.recording_date', '>=', from)
    .where('mr.recording_date', '<=', to)
    .select(
      'mr.recording_date',
      'mr.session',
      'mr.session_time',
      'mr.litres',
      'mr.discard_reason',
      'mr.milk_use',
      'mr.notes',
      'c.tag_number',
      'c.name as animal_name',
      'u.full_name as recorded_by_name'
    )
    .orderBy('mr.recording_date', 'asc')
    .orderByRaw(sessionOrderSql('mr.session'))
  const taken = await takenOutRows(farmId, from, to)

  const count = (n: number) => `${n} ${n === 1 ? 'record' : 'records'}`
  const toRow = (r, reason: string) => ({
    date: formatDate(r.recording_date),
    session: sessionLabel(r.session),
    tag_number: r.tag_number,
    cow_name: r.animal_name || '—',
    litres: (Number(r.litres) || 0).toFixed(2),
    reason,
    recorded_by: r.recorded_by_name,
    time: r.session_time || '—',
    notes: r.notes || '—',
  })
  // A discarded milking without a use counts as withdrawal (as in helpers/usableMilk.ts)
  const sections = [
    {
      label: 'Medicine withdrawal',
      records: records.filter((r) => r.milk_use !== 'calf'),
      reason: (r) => r.discard_reason || 'Medicine withdrawal',
    },
    { label: 'Calf', records: records.filter((r) => r.milk_use === 'calf'), reason: () => 'Calf' },
  ]

  let totalLitres = 0
  const rows: Record<string, unknown>[] = []
  for (const section of sections) {
    if (!section.records.length) continue
    const litres = section.records.reduce((sum, r) => sum + (Number(r.litres) || 0), 0)
    totalLitres += litres
    rows.push({ _kind: 'section', _label: section.label })
    for (const r of section.records) rows.push(toRow(r, section.reason(r)))
    rows.push({
      _kind: 'subtotal',
      date: `${section.label}: subtotal`,
      litres: litres.toFixed(2),
      reason: count(section.records.length),
    })
  }

  if (taken.length) {
    const label = 'Milk taken out'
    rows.push({ _kind: 'section', _label: label })
    let sectionLitres = 0
    for (const [code, reasonLabel] of Object.entries(TAKEN_OUT_LABELS)) {
      const mine = taken.filter((t) => t.reason === code)
      if (!mine.length) continue
      const litres = mine.reduce((sum, t) => sum + (Number(t.litres) || 0), 0)
      sectionLitres += litres
      for (const t of mine) {
        rows.push({
          date: formatDate(t.recording_date),
          session: sessionLabel(t.session),
          tag_number: '—',
          cow_name: '—',
          litres: (Number(t.litres) || 0).toFixed(2),
          reason: reasonLabel,
          recorded_by: t.recorded_by_name || '—',
          time: '—',
          notes: t.note || '—',
        })
      }
      rows.push({
        _kind: 'subtotal',
        date: `${reasonLabel}: subtotal`,
        litres: litres.toFixed(2),
        reason: count(mine.length),
      })
    }
    totalLitres += sectionLitres
    rows.push({
      _kind: 'subtotal',
      date: `${label}: subtotal`,
      litres: sectionLitres.toFixed(2),
      reason: count(taken.length),
    })
  }

  return {
    rows,
    summaryRow: {
      date: 'TOTAL',
      litres: totalLitres.toFixed(2),
      reason: count(records.length + taken.length),
    },
  }
}

const TAKEN_OUT_LABELS: Record<string, string> = {
  calves: 'Bigger calves',
  household: 'Household use',
  spoiled: 'Spilled or spoiled',
  other: 'Other',
}

/** Milk taken out (part B) in the period, in date and session order. */
function takenOutRows(farmId: string, from: string, to: string) {
  return takenOut(db, farmId)
    .leftJoin('users as u', 'milk_taken_out.recorded_by', 'u.id')
    .where('milk_taken_out.recording_date', '>=', from)
    .where('milk_taken_out.recording_date', '<=', to)
    .select('milk_taken_out.*', 'u.full_name as recorded_by_name')
    .orderBy('milk_taken_out.recording_date', 'asc')
    .orderByRaw(sessionOrderSql('milk_taken_out.session'))
    .orderBy('milk_taken_out.created_at', 'asc')
}

router.get('/discarded-milk', (req, res, next) => {
  generateReport(req, res, next, {
    title: 'Discarded and Used Milk Report',
    sheetName: 'Discarded and Used Milk',
    slug: 'discarded-milk',
    columns: discardedMilkColumns,
    getData: getDiscardedMilkData,
  })
})

// ── 5. Milk Production ──────────────────────────────────────
// Usable milk only (Phase 29): withdrawal and calf milk are on the discarded report.
// A cow with only calf or withdrawal milk in the period is not listed.

const milkProductionColumns = [
  { header: 'Tag #', key: 'tag_number', width: 1 },
  { header: 'Cow Name', key: 'cow_name', width: 1.5 },
  { header: 'Usable Litres', key: 'total_litres', width: 1.2 },
  { header: 'Days Recorded', key: 'days_recorded', width: 1.2 },
  { header: 'Avg Usable / Day', key: 'avg_daily', width: 1.3 },
  { header: 'Morning Avg', key: 'morning_avg', width: 1 },
  { header: 'Late Morning Avg', key: 'late_morning_avg', width: 1.2 },
  { header: 'Afternoon Avg', key: 'afternoon_avg', width: 1 },
  { header: 'Evening Avg', key: 'evening_avg', width: 1 },
]

async function getMilkProductionData(from, to, farmId) {
  const endTs = to + 'T23:59:59'

  // Per-animal aggregation via SQL — avoids loading all raw records into memory
  const cowRows = await whereUsable(
    db('milk_records as mr')
      .join('animals as c', 'mr.animal_id', 'c.id')
      .where('mr.farm_id', farmId)
      .whereBetween('mr.recording_date', [from, endTs])
      .whereNull('c.deleted_at'),
    'mr'
  )
    .select(
      'mr.animal_id',
      'c.tag_number',
      'c.name as animal_name',
      db.raw('SUM(mr.litres) as total_litres'),
      db.raw('COUNT(DISTINCT mr.recording_date) as days_recorded'),
      db.raw("SUM(CASE WHEN mr.session = 'morning' THEN mr.litres ELSE 0 END) as morning_total"),
      db.raw("SUM(CASE WHEN mr.session = 'morning' THEN 1 ELSE 0 END) as morning_count"),
      db.raw(
        "SUM(CASE WHEN mr.session = 'late_morning' THEN mr.litres ELSE 0 END) as late_morning_total"
      ),
      db.raw("SUM(CASE WHEN mr.session = 'late_morning' THEN 1 ELSE 0 END) as late_morning_count"),
      db.raw(
        "SUM(CASE WHEN mr.session = 'afternoon' THEN mr.litres ELSE 0 END) as afternoon_total"
      ),
      db.raw("SUM(CASE WHEN mr.session = 'afternoon' THEN 1 ELSE 0 END) as afternoon_count"),
      db.raw("SUM(CASE WHEN mr.session = 'evening' THEN mr.litres ELSE 0 END) as evening_total"),
      db.raw("SUM(CASE WHEN mr.session = 'evening' THEN 1 ELSE 0 END) as evening_count")
    )
    .groupBy('mr.animal_id')
    .orderBy('total_litres', 'desc')

  const sessionAvg = (total, count) =>
    Number(count) > 0 ? (Number(total) / Number(count)).toFixed(2) : '—'

  const rows = cowRows.map((r) => {
    const totalLitres = Number(r.total_litres) || 0
    const daysRecorded = Number(r.days_recorded) || 0
    return {
      tag_number: r.tag_number,
      cow_name: r.animal_name || '—',
      total_litres: totalLitres.toFixed(2),
      days_recorded: daysRecorded,
      avg_daily: daysRecorded > 0 ? (totalLitres / daysRecorded).toFixed(2) : '—',
      morning_avg: sessionAvg(r.morning_total, r.morning_count),
      late_morning_avg: sessionAvg(r.late_morning_total, r.late_morning_count),
      afternoon_avg: sessionAvg(r.afternoon_total, r.afternoon_count),
      evening_avg: sessionAvg(r.evening_total, r.evening_count),
    }
  })

  // Herd summary: total litres, mean of per-cow avg daily (same semantics as original)
  let herdTotal = 0
  let avgDailySum = 0
  let avgDailyCount = 0
  for (const r of cowRows) {
    const totalLitres = Number(r.total_litres) || 0
    const daysRecorded = Number(r.days_recorded) || 0
    herdTotal += totalLitres
    if (daysRecorded > 0) {
      avgDailySum += totalLitres / daysRecorded
      avgDailyCount++
    }
  }
  const herdAvgDaily = avgDailyCount > 0 ? (avgDailySum / avgDailyCount).toFixed(2) : '0.00'

  // Session herd averages: avg litres per record across all cows (matches original sum/count)
  const herdMorningTotal = cowRows.reduce((s, r) => s + Number(r.morning_total), 0)
  const herdMorningCount = cowRows.reduce((s, r) => s + Number(r.morning_count), 0)
  const herdLateMorningTotal = cowRows.reduce((s, r) => s + Number(r.late_morning_total), 0)
  const herdLateMorningCount = cowRows.reduce((s, r) => s + Number(r.late_morning_count), 0)
  const herdAfternoonTotal = cowRows.reduce((s, r) => s + Number(r.afternoon_total), 0)
  const herdAfternoonCount = cowRows.reduce((s, r) => s + Number(r.afternoon_count), 0)
  const herdEveningTotal = cowRows.reduce((s, r) => s + Number(r.evening_total), 0)
  const herdEveningCount = cowRows.reduce((s, r) => s + Number(r.evening_count), 0)

  // Milk taken out (part B) is not per cow: after the cow total, then the usable total
  const outLitres = (await takenOutRows(farmId, from, to)).reduce(
    (sum, t) => sum + (Number(t.litres) || 0),
    0
  )
  const takenOutLines = outLitres
    ? [
        { tag_number: 'Milk taken out', total_litres: (-outLitres).toFixed(2) },
        { tag_number: 'USABLE TOTAL', total_litres: (herdTotal - outLitres).toFixed(2) },
      ]
    : []

  const summaryRow = {
    tag_number: 'TOTAL',
    total_litres: herdTotal.toFixed(2),
    days_recorded: `${cowRows.length} cows`,
    avg_daily: herdAvgDaily,
    morning_avg: sessionAvg(herdMorningTotal, herdMorningCount),
    late_morning_avg: sessionAvg(herdLateMorningTotal, herdLateMorningCount),
    afternoon_avg: sessionAvg(herdAfternoonTotal, herdAfternoonCount),
    evening_avg: sessionAvg(herdEveningTotal, herdEveningCount),
  }
  return takenOutLines.length
    ? { rows, summaryRows: [summaryRow, ...takenOutLines] }
    : { rows, summaryRow }
}

router.get('/milk-production', (req, res, next) => {
  generateReport(req, res, next, {
    title: 'Milk Production Report',
    sheetName: 'Milk Production',
    slug: 'milk-production',
    columns: milkProductionColumns,
    getData: getMilkProductionData,
  })
})

// ── 7. Milk Samples (lab sheet) ─────────────────────────────
// Sent to the lab, so it stays minimal: only milkings with a sample number.

const milkSamplesColumns = [
  { header: 'Date', key: 'date', width: 1.2 },
  { header: 'Session', key: 'session', width: 1 },
  { header: 'Tag #', key: 'tag_number', width: 1 },
  { header: 'Litres', key: 'litres', width: 0.8 },
  { header: 'Sample No.', key: 'sample_number', width: 1.2 },
]

/** SQL function for a string's length in characters (SQLite's LENGTH already counts characters). */
function charLength(): string {
  const client = String(db.client.config.client)
  return client.includes('mysql') ? 'CHAR_LENGTH' : 'LENGTH'
}

async function getMilkSamplesData(from, to, farmId) {
  const records = await db('milk_records as mr')
    .join('animals as c', 'mr.animal_id', 'c.id')
    .where('mr.farm_id', farmId)
    .whereNull('c.deleted_at')
    .whereNotNull('mr.sample_number')
    .where('mr.recording_date', '>=', from)
    .where('mr.recording_date', '<=', to)
    .select('mr.recording_date', 'mr.session', 'mr.litres', 'mr.sample_number', 'c.tag_number')
    // The order the lab's bottles are likely in: date, milking, then sample number
    // by length first so "9" comes before "10". Characters, not bytes: MySQL's LENGTH
    // counts bytes, so a non-ASCII sample would sort differently than on SQLite
    .orderBy('mr.recording_date', 'asc')
    .orderByRaw(sessionOrderSql('mr.session'))
    .orderByRaw(`${charLength()}(mr.sample_number)`)
    .orderBy('mr.sample_number', 'asc')

  let totalLitres = 0
  const rows = records.map((r) => {
    const litres = Number(r.litres) || 0
    totalLitres += litres
    return {
      date: formatDate(r.recording_date),
      session: sessionLabel(r.session),
      tag_number: r.tag_number,
      litres: litres.toFixed(2),
      sample_number: r.sample_number,
    }
  })

  return {
    rows,
    summaryRow: {
      date: 'TOTAL',
      litres: totalLitres.toFixed(2),
      sample_number: `${records.length} ${records.length === 1 ? 'sample' : 'samples'}`,
    },
  }
}

router.get('/milk-samples', (req, res, next) => {
  generateReport(req, res, next, {
    title: 'Milk Samples',
    sheetName: 'Milk Samples',
    slug: 'milk-samples',
    columns: milkSamplesColumns,
    getData: getMilkSamplesData,
  })
})

module.exports = router
