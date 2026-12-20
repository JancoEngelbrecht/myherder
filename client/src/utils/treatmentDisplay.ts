/**
 * Names a treatment row needs on screen that a sync pull does not carry: the animal's tag
 * and name, the medicines and who gave it. Filled from the phone's own tables into copies,
 * for display only: nothing here is written back to the database.
 */
import db from '../db/indexedDB'

export interface TreatmentLookups {
  animals: Map<string, any>
  medications: Map<string, any>
  /** user id → full name; only the logged-in user is known on the phone */
  userNames: Record<string, string>
}

const unique = (ids: Array<string | null | undefined>) =>
  [...new Set(ids.filter(Boolean))] as string[]

export async function loadTreatmentLookups(
  rows: any[],
  userNames: Record<string, string> = {}
): Promise<TreatmentLookups> {
  const animalIds = unique(rows.map((r) => r.animal_id))
  const medIds = unique(
    rows.flatMap((r) => [
      r.medication_id,
      ...(r.medications ?? []).map((m: any) => m.medication_id),
    ])
  )
  const [animals, medications] = await Promise.all([
    db.animals.bulkGet(animalIds),
    db.medications.bulkGet(medIds),
  ])
  return {
    animals: new Map(animals.filter(Boolean).map((a: any) => [a.id, a])),
    medications: new Map(medications.filter(Boolean).map((m: any) => [m.id, m])),
    userNames,
  }
}

/** The logged-in user's name, by id. */
export function userNamesOf(user: { id?: string; full_name?: string } | null | undefined) {
  return user?.id && user.full_name ? { [user.id]: user.full_name } : {}
}

/**
 * Treatment with its names filled in. The medicines come from `medications` when the row
 * has them, else the single `medication_id` is looked up.
 */
export function fillTreatment(row: any, lookups: TreatmentLookups): any {
  const animal = lookups.animals.get(row.animal_id)
  const meds = Array.isArray(row.medications) && row.medications.length ? row.medications : null
  const named = meds?.map((m: any) => ({
    ...m,
    medication_name: m.medication_name || lookups.medications.get(m.medication_id)?.name || '',
  }))
  const medicationName =
    row.medication_name ||
    (named
      ? named
          .map((m: any) => m.medication_name)
          .filter(Boolean)
          .join(', ')
      : '') ||
    lookups.medications.get(row.medication_id)?.name ||
    ''
  return {
    ...row,
    // The synced animal first: a tag changed since the row was stored shows the new one
    tag_number: animal?.tag_number ?? row.tag_number,
    animal_name: animal ? animal.name : row.animal_name,
    sex: row.sex ?? animal?.sex,
    administered_by_name: row.administered_by_name ?? lookups.userNames[row.administered_by],
    medication_name: medicationName,
    ...(named ? { medications: named } : {}),
  }
}

/** Newest treatment first, then newest id: the server's order for a cow's treatments. */
export function sortTreatmentsNewestFirst(a: any, b: any): number {
  const ad = String(a.treatment_date ?? '')
  const bd = String(b.treatment_date ?? '')
  if (ad !== bd) return ad < bd ? 1 : -1
  return String(a.id) < String(b.id) ? 1 : String(a.id) > String(b.id) ? -1 : 0
}
