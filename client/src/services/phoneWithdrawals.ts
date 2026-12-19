// The withdrawal list from the treatments kept on this phone (rules: utils/withdrawalList.ts).
import db from '../db/indexedDB'
import { computeLifePhase } from '../utils/lifePhase'
import { computeWithdrawals, hasRunningWithdrawal } from '../utils/withdrawalList'
import { useSpeciesStore } from '../stores/species'

const unique = (ids: Array<string | null | undefined>) =>
  [...new Set(ids.filter(Boolean))] as string[]

export async function phoneWithdrawals(now = Date.now()): Promise<any[]> {
  const live = (await db.treatments.toArray()).filter((t) => hasRunningWithdrawal(t, now))
  if (!live.length) return []
  const animals = (await db.animals.bulkGet(unique(live.map((t) => t.animal_id)))).filter(Boolean)
  const breedTypes = (await db.breedTypes.bulkGet(unique(animals.map((a: any) => a.breed_type_id))))
    .filter(Boolean)
    .map((b: any) => [b.id, b] as const)
  const breedById = new Map(breedTypes)
  const medIds = unique(live.filter((t) => !t.medication_name).map((t) => t.medication_id))
  const meds = medIds.length ? (await db.medications.bulkGet(medIds)).filter(Boolean) : []
  const species = useSpeciesStore()
  return computeWithdrawals(live, {
    animals: new Map(animals.map((a: any) => [a.id, a])),
    lifePhaseOf: (a) =>
      computeLifePhase(
        a,
        a.breed_type_id ? breedById.get(a.breed_type_id) : null,
        species.lifePhasesFor(a)
      ),
    medicationNames: new Map(meds.map((m: any) => [m.id, m.name])),
    now,
  })
}
