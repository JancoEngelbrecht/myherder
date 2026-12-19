// @ts-nocheck
// ── Treatment reads shared by the REST routes and the sync pull ──
const db = require('../config/database')
const { computeLifePhase, NON_MILKING_PHASES } = require('../helpers/lifePhase')

const INACTIVE_STATUSES = new Set(['sold', 'dead'])

/** Ids per query: a full pull can hold thousands of treatments. */
const ID_CHUNK = 1000

// Base query with all standard joins — used by every GET endpoint
function treatmentQuery(farmId) {
  return db('treatments as t')
    .where('t.farm_id', farmId)
    .join('medications as m', 't.medication_id', 'm.id')
    .join('animals as c', 't.animal_id', 'c.id')
    .join('users as u', 't.administered_by', 'u.id')
    .whereNull('c.deleted_at')
    .select(
      't.*',
      'm.name as medication_name',
      'm.withdrawal_milk_hours',
      'm.withdrawal_milk_days',
      'm.withdrawal_meat_hours',
      'm.withdrawal_meat_days',
      'c.tag_number',
      'c.name as animal_name',
      'c.sex',
      'u.full_name as administered_by_name'
    )
}

// Attach a `medications[]` array to each treatment row.
// Also replaces `medication_name` with the comma-joined list when multiple meds exist.
async function enrichWithMedications(rows, farmId) {
  if (!rows.length) return rows

  const ids = rows.map((r) => r.id)
  const medRows = []
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const part = await db('treatment_medications as tm')
      .join('medications as m', 'tm.medication_id', 'm.id')
      .join('treatments as t', 'tm.treatment_id', 't.id')
      .where('t.farm_id', farmId)
      .whereIn('tm.treatment_id', ids.slice(i, i + ID_CHUNK))
      .select('tm.treatment_id', 'tm.medication_id', 'm.name as medication_name', 'tm.dosage')
    medRows.push(...part)
  }

  const byTreatment = {}
  for (const row of medRows) {
    ;(byTreatment[row.treatment_id] ??= []).push({
      medication_id: row.medication_id,
      medication_name: row.medication_name,
      dosage: row.dosage,
    })
  }

  return rows.map((row) => {
    const meds = byTreatment[row.id] ?? []
    return {
      ...row,
      medications: meds,
      medication_name: meds.length
        ? meds.map((m) => m.medication_name).join(', ')
        : row.medication_name,
    }
  })
}

/**
 * Animals on active milk or meat withdrawal, one row each with the latest end dates.
 * Sold, dead and deleted animals are left out; milk never applies to non-milking phases.
 */
async function activeWithdrawals(farmId) {
  const nowStr = new Date().toISOString()
  const nowMs = Date.now()

  // Fetch all treatments with active milk or meat withdrawal
  // Inline join breed_types for life phase computation (not in treatmentQuery to keep it lean)
  const rows = await treatmentQuery(farmId)
    .leftJoin('breed_types as bt', 'c.breed_type_id', 'bt.id')
    .leftJoin('species as sp', 'c.species_id', 'sp.id')
    .select(
      'c.status',
      'c.dob',
      'c.life_phase_override',
      'bt.calf_max_months',
      'bt.heifer_min_months',
      'bt.young_bull_min_months',
      'sp.code as species_code'
    )
    .where(function () {
      this.where('t.withdrawal_end_milk', '>', nowStr).orWhere('t.withdrawal_end_meat', '>', nowStr)
    })

  // Exclude sold/dead cows and null out milk withdrawal for non-milking life phases
  const filtered = []
  for (const row of rows) {
    if (INACTIVE_STATUSES.has(row.status)) continue
    const lifePhase = computeLifePhase(row, row, row.species_code)
    row.life_phase = lifePhase
    if (NON_MILKING_PHASES.has(lifePhase)) {
      row.withdrawal_end_milk = null
    }
    // After nulling milk, check if this row still has any active withdrawal
    if (
      (row.withdrawal_end_milk && new Date(row.withdrawal_end_milk).getTime() > nowMs) ||
      (row.withdrawal_end_meat && new Date(row.withdrawal_end_meat).getTime() > nowMs)
    ) {
      filtered.push(row)
    }
  }

  // Aggregate per animal: keep the worst (latest) milk and meat end dates
  const byAnimal = {}
  for (const row of filtered) {
    const existing = byAnimal[row.animal_id]
    if (!existing) {
      byAnimal[row.animal_id] = { ...row }
      continue
    }
    // Keep the latest milk withdrawal end
    if (
      row.withdrawal_end_milk &&
      (!existing.withdrawal_end_milk || row.withdrawal_end_milk > existing.withdrawal_end_milk)
    ) {
      existing.withdrawal_end_milk = row.withdrawal_end_milk
      existing.medication_name = row.medication_name
      existing.treatment_date = row.treatment_date
    }
    // Keep the latest meat withdrawal end
    if (
      row.withdrawal_end_meat &&
      (!existing.withdrawal_end_meat || row.withdrawal_end_meat > existing.withdrawal_end_meat)
    ) {
      existing.withdrawal_end_meat = row.withdrawal_end_meat
    }
  }

  const result = Object.values(byAnimal)
  result.sort((a, b) => {
    const aEnd = String(a.withdrawal_end_milk || a.withdrawal_end_meat || '')
    const bEnd = String(b.withdrawal_end_milk || b.withdrawal_end_meat || '')
    return aEnd.localeCompare(bEnd)
  })
  return result
}

/**
 * What a milker may know of a treatment: which animals' milk is on withdrawal and until
 * when. Never the medicine, reason, cost or notes (they need can_log_treatments).
 */
async function activeMilkWithdrawals(farmId) {
  const now = Date.now()
  return (await activeWithdrawals(farmId))
    .filter((row) => row.withdrawal_end_milk && new Date(row.withdrawal_end_milk).getTime() > now)
    .map(({ animal_id, withdrawal_end_milk }) => ({ animal_id, withdrawal_end_milk }))
}

module.exports = {
  treatmentQuery,
  enrichWithMedications,
  activeWithdrawals,
  activeMilkWithdrawals,
}
