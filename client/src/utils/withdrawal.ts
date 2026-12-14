// ── Medication withdrawal rules (client copy) ─────────────────────
// Must match server/services/withdrawalService.ts and the NON_MILKING_PHASES in
// server/helpers/lifePhase.ts — server/tests/withdrawalParity.test.ts fails if
// they drift. The server stays the authority: it recomputes on save/sync.

const HOUR_MS = 60 * 60 * 1000

/** Life phases that are not milked — milk withdrawal never applies. */
export const NON_MILKING_PHASES = new Set(['heifer', 'calf', 'lamb'])

interface MedicationWithdrawal {
  withdrawal_milk_hours?: number | null
  withdrawal_milk_days?: number | null
  withdrawal_meat_hours?: number | null
  withdrawal_meat_days?: number | null
}

export function calcWithdrawalDates(
  treatmentDate: Date | string,
  milkHours?: number | null,
  milkDays?: number | null,
  meatHours?: number | null,
  meatDays?: number | null
): { withdrawalEndMilk: Date | null; withdrawalEndMeat: Date | null } {
  const base = new Date(treatmentDate).getTime()
  const totalMilk = (milkHours || 0) + (milkDays || 0) * 24
  const totalMeat = (meatHours || 0) + (meatDays || 0) * 24
  return {
    withdrawalEndMilk: totalMilk > 0 ? new Date(base + totalMilk * HOUR_MS) : null,
    withdrawalEndMeat: totalMeat > 0 ? new Date(base + totalMeat * HOUR_MS) : null,
  }
}

/** Latest milk/meat withdrawal end across all medications of one treatment. */
export function maxWithdrawalDates(
  treatmentDate: Date | string,
  medications: MedicationWithdrawal[],
  options: { skipMilk?: boolean } = {}
): { milk: Date | null; meat: Date | null } {
  let milk: Date | null = null
  let meat: Date | null = null
  for (const med of medications) {
    const { withdrawalEndMilk, withdrawalEndMeat } = calcWithdrawalDates(
      treatmentDate,
      med.withdrawal_milk_hours,
      med.withdrawal_milk_days,
      med.withdrawal_meat_hours,
      med.withdrawal_meat_days
    )
    if (!options.skipMilk && withdrawalEndMilk && (!milk || withdrawalEndMilk > milk))
      milk = withdrawalEndMilk
    if (withdrawalEndMeat && (!meat || withdrawalEndMeat > meat)) meat = withdrawalEndMeat
  }
  return { milk, meat }
}
