// Edit a treatment (Phase 28): the form's starting values from a saved treatment, and
// the fields that changed since, so an edit sends only those.
import { toLocalDateTimeInput } from './format'

export type EditForm = {
  health_issue_id: string
  medications: Array<{ medication_id: string; dosage: string; unit: string }>
  treatment_date: string
  cost: number | string | null
  is_vet_visit: boolean
  vet_name: string
  notes: string
}

/** The form's fields filled from a saved treatment (medications[], else the row's own medicine). */
export function formFromTreatment(
  row: any,
  medicines: Array<{ id: string; unit?: string | null }> = []
): EditForm {
  const lines =
    Array.isArray(row.medications) && row.medications.length
      ? row.medications
      : row.medication_id
        ? [{ medication_id: row.medication_id, dosage: row.dosage }]
        : []
  return {
    health_issue_id: row.health_issue_id || '',
    medications: lines.map((m: any) => ({
      medication_id: m.medication_id,
      dosage: m.dosage == null ? '' : String(m.dosage),
      unit: medicines.find((med) => med.id === m.medication_id)?.unit || '',
    })),
    treatment_date: row.treatment_date ? toLocalDateTimeInput(row.treatment_date) : '',
    cost: row.cost == null || row.cost === '' ? '' : Number(row.cost),
    is_vet_visit: !!row.is_vet_visit,
    vet_name: row.vet_name || '',
    notes: row.notes || '',
  }
}

const medLines = (form: Pick<EditForm, 'medications'>) =>
  form.medications
    .filter((m) => String(m.medication_id || '').trim())
    .map((m) => ({
      medication_id: String(m.medication_id).trim(),
      dosage: String(m.dosage ?? '').trim() || null,
    }))

const costOf = (v: unknown) => (v === '' || v == null ? null : Number(v))

/**
 * The fields of `form` that differ from `before`, in the shape the server takes.
 * `group`: a whole-group edit, where the cost is the total and there is no issue link.
 */
export function changedTreatmentFields(
  before: EditForm,
  form: EditForm,
  options: { group?: boolean } = {}
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const meds = medLines(form)
  if (JSON.stringify(meds) !== JSON.stringify(medLines(before))) out.medications = meds
  if (form.treatment_date !== before.treatment_date) {
    out.treatment_date = new Date(form.treatment_date).toISOString()
  }
  if (costOf(form.cost) !== costOf(before.cost)) {
    out[options.group ? 'total_cost' : 'cost'] = costOf(form.cost)
  }
  if (form.is_vet_visit !== before.is_vet_visit) out.is_vet_visit = form.is_vet_visit
  if ((form.vet_name || null) !== (before.vet_name || null)) out.vet_name = form.vet_name || null
  if ((form.notes || null) !== (before.notes || null)) out.notes = form.notes || null
  if (!options.group && (form.health_issue_id || null) !== (before.health_issue_id || null)) {
    out.health_issue_id = form.health_issue_id || null
  }
  return out
}
