/**
 * The withdrawal list worked out from the treatments kept on this phone, by the same rules
 * as the server's `activeWithdrawals` (server/services/treatmentReads.ts): treatments with a
 * milk or meat withdrawal still running; sold, dead and deleted animals left out; milk
 * never applies to non-milking life phases; one entry per animal holding the latest milk and
 * meat end dates; the soonest end first.
 */
import { NON_MILKING_PHASES } from './withdrawal'

export interface WithdrawalContext {
  animals: Map<string, any>
  /** The animal's life phase (computeLifePhase with its breed type and species phases). */
  lifePhaseOf(animal: any): string | null
  /** Medicine id → name, for rows that carry no name. */
  medicationNames: Map<string, string>
  now: number
}

const running = (iso: string | null | undefined, now: number) => !!iso && Date.parse(iso) > now

const endOf = (r: any) => String(r.withdrawal_end_milk || r.withdrawal_end_meat || '')
const byEnd = (a: any, b: any) => endOf(a).localeCompare(endOf(b))

export function computeWithdrawals(treatments: any[], ctx: WithdrawalContext): any[] {
  const byAnimal: Record<string, any> = {}
  for (const t of treatments) {
    if (!hasRunningWithdrawal(t, ctx.now)) continue
    const animal = ctx.animals.get(t.animal_id)
    if (!animal || animal.deleted_at || ['sold', 'dead'].includes(animal.status)) continue

    const lifePhase = ctx.lifePhaseOf(animal)
    const row = {
      ...t,
      medication_name: t.medication_name || ctx.medicationNames.get(t.medication_id) || '',
      tag_number: t.tag_number ?? animal.tag_number,
      animal_name: t.animal_name ?? animal.name,
      sex: animal.sex,
      status: animal.status,
      life_phase: lifePhase,
    }
    if (lifePhase && NON_MILKING_PHASES.has(lifePhase)) row.withdrawal_end_milk = null
    if (!running(row.withdrawal_end_milk, ctx.now) && !running(row.withdrawal_end_meat, ctx.now))
      continue

    const existing = byAnimal[row.animal_id]
    if (!existing) {
      byAnimal[row.animal_id] = row
      continue
    }
    if (
      row.withdrawal_end_milk &&
      (!existing.withdrawal_end_milk || row.withdrawal_end_milk > existing.withdrawal_end_milk)
    ) {
      existing.withdrawal_end_milk = row.withdrawal_end_milk
      existing.medication_name = row.medication_name
      existing.treatment_date = row.treatment_date
    }
    if (
      row.withdrawal_end_meat &&
      (!existing.withdrawal_end_meat || row.withdrawal_end_meat > existing.withdrawal_end_meat)
    ) {
      existing.withdrawal_end_meat = row.withdrawal_end_meat
    }
  }
  return Object.values(byAnimal).sort(byEnd)
}

/** The later of two entries of one animal, field by field (milk and meat are independent). */
function laterOf(server: any, phone: any): any {
  const merged = { ...server }
  if (
    phone.withdrawal_end_milk &&
    (!merged.withdrawal_end_milk || phone.withdrawal_end_milk > merged.withdrawal_end_milk)
  ) {
    merged.withdrawal_end_milk = phone.withdrawal_end_milk
    merged.medication_name = phone.medication_name
    merged.treatment_date = phone.treatment_date
  }
  if (
    phone.withdrawal_end_meat &&
    (!merged.withdrawal_end_meat || phone.withdrawal_end_meat > merged.withdrawal_end_meat)
  ) {
    merged.withdrawal_end_meat = phone.withdrawal_end_meat
  }
  return merged
}

/**
 * The server's list plus what this phone did meanwhile. `animalIds` are animals with a
 * treatment saved here and not (or not surely) in the server's answer: their entry takes
 * the later dates of both. `phoneOnly` (a treatment deleted here is unsent or was removed
 * while the request was out; the answer still counts it): the phone's list stands alone.
 */
export function mergeWithdrawals(
  server: any[],
  phone: any[],
  { animalIds, phoneOnly }: { animalIds: Set<string>; phoneOnly: boolean }
): any[] {
  if (phoneOnly) return phone
  const merged = new Map(server.map((r) => [r.animal_id, r]))
  for (const row of phone) {
    if (!animalIds.has(row.animal_id)) continue
    const mine = merged.get(row.animal_id)
    merged.set(row.animal_id, mine ? laterOf(mine, row) : row)
  }
  return [...merged.values()].sort(byEnd)
}

/** The withdrawal on this treatment is still running (milk or meat). */
export function hasRunningWithdrawal(t: any, now: number): boolean {
  return running(t.withdrawal_end_milk, now) || running(t.withdrawal_end_meat, now)
}
