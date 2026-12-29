import { computed, ref, watch } from 'vue'
import { useAnimalsStore } from '../stores/animals'
import { useFarmSettingsStore } from '../stores/farmSettings'
import { suggest } from '../utils/animalNumbering'
import { phoneFinishedPull } from '../utils/phoneRead'

interface NumberedForm {
  sex: string
  dob: string
  tag_number: string
  name: string
}

/**
 * Fills a new animal's Tag and Name with the farm's next number (Phase 33), from
 * the herd on the device, so offline too. Only a suggestion: a box the worker typed
 * in is never changed. Nothing is suggested before the device's first download is done.
 */
export function useNumberSuggestion(form: NumberedForm, enabled: () => boolean) {
  const animalsStore = useAnimalsStore()
  const farmSettings = useFarmSettingsStore()

  // What this composable last put in each box ('' = nothing)
  const lastTag = ref('')
  const lastName = ref('')
  let run = 0

  const tagIsSuggested = computed(() => !!lastTag.value && form.tag_number === lastTag.value)

  /** `alsoTaken`: tags known to be taken that the device's herd may not have yet. */
  async function refresh(alsoTaken: string[] = []) {
    if (!enabled()) return
    const mine = ++run
    const { sex, dob } = form
    farmSettings.ensureKept()
    let next: { tag: string | null; name: string | null } = { tag: null, name: null }
    if ((sex === 'female' || sex === 'male') && dob && (await phoneFinishedPull())) {
      const tags = [...(await animalsStore.tagsForSex(sex)), ...alsoTaken]
      next = suggest({ patterns: farmSettings.patterns, sex, dob, tags })
    }
    // A newer change (sex, date) started another run meanwhile
    if (mine !== run) return

    if (!form.tag_number.trim() || form.tag_number === lastTag.value) {
      form.tag_number = next.tag ?? ''
      lastTag.value = next.tag ?? ''
    }
    if (!form.name.trim() || form.name === lastName.value) {
      form.name = next.name ?? ''
      lastName.value = next.name ?? ''
    }
  }

  watch(
    () => [form.sex, form.dob],
    () => {
      refresh()
    }
  )

  return { refresh, tagIsSuggested }
}
