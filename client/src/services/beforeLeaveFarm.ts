// ── Before this phone leaves a farm's session ────────────────────
// A value typed moments ago may still wait in a screen's short save delay. Switching
// farm, entering or leaving one, and logging out change the login and the open database,
// so those values must be saved (or queued) first, under the farm they were typed in.
// Stores register here, so the auth store doesn't need to know them.
import { computed, ref } from 'vue'

const savers = new Map<string, () => Promise<void>>()
const leaving = ref(0)

/** A farm is being left: App.vue covers the screen, so nothing can be typed meanwhile. */
export const isLeavingFarm = computed(() => leaving.value > 0)

/** `key` names the store: registering again replaces its earlier saver. */
export function saveBeforeLeavingFarm(key: string, save: () => Promise<void>) {
  savers.set(key, save)
}

/** Save everything still waiting. Never throws: leaving goes on whatever happens. */
async function savePendingInput(): Promise<void> {
  const results = await Promise.allSettled([...savers.values()].map((save) => save()))
  for (const r of results) {
    if (r.status === 'rejected') console.warn('[leave farm] pending input not saved', r.reason)
  }
}

/** Block input, save what was typed under the current login, then run the leaving step. */
export async function leaveFarm<T>(step: () => Promise<T>): Promise<T> {
  leaving.value++
  try {
    await savePendingInput()
    return await step()
  } finally {
    leaving.value--
  }
}
