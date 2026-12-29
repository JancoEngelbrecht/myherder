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
  // Tags found taken while this form is open that the device's herd may not have yet
  const taken = new Set<string>()
  let run = 0

  const tagIsSuggested = computed(() => !!lastTag.value && form.tag_number === lastTag.value)

  /** `alsoTaken`: tags found taken (kept for the life of the form). */
  async function refresh(alsoTaken: string[] = []) {
    if (!enabled()) return
    for (const tag of alsoTaken) if (tag) taken.add(tag)
    const mine = ++run
    const { sex, dob } = form
    farmSettings.ensureKept()
    let next: { tag: string | null; name: string | null } = { tag: null, name: null }
    if ((sex === 'female' || sex === 'male') && dob && (await phoneFinishedPull())) {
      // All tags, both sexes: a tag is unique across the farm. Each pattern only
      // matches its own shape, so females and males still count separately.
      const tags = [...(await animalsStore.allTags()), ...taken]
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
