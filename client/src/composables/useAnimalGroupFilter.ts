// ── Group selection for "treat many animals" ─────────────────────
//
// Pure logic behind AnimalGroupPicker. Two rows of chips:
//   • life phase  (Calves · Heifers · Cows · Young bulls · Bulls, or Lambs · Ewes · Rams)
//   • status      (Melk · Droog · Dragtig)
// Ticks within a row ADD animals together (union); a ticked row NARROWS the other
// one (intersection). A row with nothing ticked doesn't narrow; nothing ticked at
// all selects no group.
//
// "Melk" is computed (isInMilkPhase), not a status value; Droog = status dry;
// Dragtig = status pregnant. Sold and dead animals never take part.
import { computeLifePhase } from '../utils/lifePhase'
import { isInMilkPhase } from '../utils/inMilk'

export type StatusChip = 'milk' | 'dry' | 'pregnant'
export const STATUS_CHIPS: readonly StatusChip[] = ['milk', 'dry', 'pregnant']

const LEFT_FARM = new Set(['sold', 'dead'])

export interface GroupEntry {
  animal: any
  phase: string
}

/** Chip codes for a species' life phases, in order, female before male phases, no repeats. */
export function phaseChipCodes(lifePhases: any): string[] {
  const codes: string[] = []
  for (const sex of ['female', 'male']) {
    for (const phase of lifePhases?.[sex] ?? []) {
      if (!codes.includes(phase.code)) codes.push(phase.code)
    }
  }
  return codes
}

/**
 * Animals that can be treated (not sold or dead) with their life phase.
 * `phaseOf` resolves the phase the same way the rest of the app does
 * (species config + breed type), see AnimalGroupPicker.
 */
export function classifyAnimals(animals: any[], phaseOf: (animal: any) => string): GroupEntry[] {
  return animals
    .filter((a) => !LEFT_FARM.has(a.status))
    .map((animal) => ({ animal, phase: phaseOf(animal) }))
}

/** Phase for one animal from its species phases + breed type. */
export function phaseFor(animal: any, breedType: any, speciesLifePhases: any): string {
  return computeLifePhase(animal, breedType, speciesLifePhases)
}

function inStatusChip(entry: GroupEntry, chip: StatusChip): boolean {
  if (chip === 'milk') return isInMilkPhase(entry.animal, entry.phase)
  if (chip === 'dry') return entry.animal.status === 'dry'
  return entry.animal.status === 'pregnant'
}

/** Does an animal belong to the group the two chip rows describe? */
export function inGroup(
  entry: GroupEntry,
  phases: ReadonlySet<string>,
  statuses: ReadonlySet<StatusChip>
): boolean {
  if (phases.size === 0 && statuses.size === 0) return false
  const phaseOk = phases.size === 0 || phases.has(entry.phase)
  const statusOk = statuses.size === 0 || [...statuses].some((chip) => inStatusChip(entry, chip))
  return phaseOk && statusOk
}

/** Ids of the animals in the group. */
export function groupIds(
  entries: GroupEntry[],
  phases: ReadonlySet<string>,
  statuses: ReadonlySet<StatusChip>
): string[] {
  return entries.filter((e) => inGroup(e, phases, statuses)).map((e) => e.animal.id)
}

/**
 * Animals each chip would select given the other row's current ticks
 * (what the farmer gets by ticking that chip alone in its row).
 */
export function chipCounts(
  entries: GroupEntry[],
  phaseCodes: string[],
  phases: ReadonlySet<string>,
  statuses: ReadonlySet<StatusChip>
) {
  const phase: Record<string, number> = {}
  for (const code of phaseCodes) {
    phase[code] = entries.filter((e) => inGroup(e, new Set([code]), statuses)).length
  }
  const status = {} as Record<StatusChip, number>
  for (const chip of STATUS_CHIPS) {
    status[chip] = entries.filter((e) => inGroup(e, phases, new Set([chip]))).length
  }
  return { phase, status }
}

/** Final selection: the group, minus animals unticked by hand, plus animals ticked by hand. */
export function resolveSelection(
  group: readonly string[],
  excluded: ReadonlySet<string>,
  added: ReadonlySet<string>
): string[] {
  const out = group.filter((id) => !excluded.has(id))
  const inOut = new Set(out)
  for (const id of added) if (!inOut.has(id)) out.push(id)
  return out
}

/**
 * After the chips changed: hand-unticks survive only for animals still in the new
 * group; hand-ticks of animals the group now covers are dropped (the group has them).
 */
export function reconcileManual(
  group: readonly string[],
  excluded: ReadonlySet<string>,
  added: ReadonlySet<string>
) {
  const inGroupSet = new Set(group)
  return {
    excluded: new Set([...excluded].filter((id) => inGroupSet.has(id))),
    added: new Set([...added].filter((id) => !inGroupSet.has(id))),
  }
}
