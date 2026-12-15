// "In milk" (Melk): mirrors server/helpers/inMilk.ts isInMilk();
// server/tests/clientParity.test.ts keeps the two identical.
import { computeLifePhase } from './lifePhase'

/** Statuses of an animal that is milked (dry, sold and dead are not). */
export const IN_MILK_STATUSES: ReadonlySet<string> = new Set(['active', 'pregnant', 'sick'])

/** Adult female phases that are milked: a calved cow, or a ewe. */
export const MILKING_PHASES: ReadonlySet<string> = new Set(['cow', 'ewe'])

/** Is this animal, already in `lifePhase`, being milked? */
export function isInMilkPhase(animal: any, lifePhase: string): boolean {
  return (
    animal?.sex === 'female' && IN_MILK_STATUSES.has(animal.status) && MILKING_PHASES.has(lifePhase)
  )
}

/** Female, in a milking phase, and not dry, sold or dead. */
export function isInMilk(animal: any, breedType: any = null, speciesLifePhases: any = null) {
  return isInMilkPhase(animal, computeLifePhase(animal, breedType, speciesLifePhases))
}

export interface DisplayStatus {
  /** i18n key of the main badge */
  labelKey: string
  /** badge modifier: `badge-${badge}` */
  badge: string
  /** show the small extra "Melk" chip next to the badge */
  milkChip: boolean
}

/**
 * The status badge to show: an active animal in milk shows "Melk" instead of
 * "Active"; a pregnant or sick one in milk keeps its status plus a Melk chip.
 * Bulls, calves and heifers keep their plain status. Pass `showMilk: false`
 * when the farm doesn't record milk.
 */
export function displayStatus(animal: any, lifePhase: string, showMilk = true): DisplayStatus {
  const status = animal.status
  const plain = { labelKey: `status.${status}`, badge: status, milkChip: false }
  if (!showMilk || !isInMilkPhase(animal, lifePhase)) return plain
  if (status === 'active') return { labelKey: 'status.milking', badge: 'milking', milkChip: false }
  return { ...plain, milkChip: true }
}
