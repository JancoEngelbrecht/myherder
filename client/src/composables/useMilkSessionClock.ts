import { ref, computed, onMounted, onUnmounted } from 'vue'
import { deriveSession } from '../utils/milkSession'

/**
 * Nothing typed or chosen for this long: the screen was left open from an earlier milking.
 * Counted from typing, not touching: a glance at the app must not make an old screen look in use.
 */
export const IDLE_MS = 60 * 60 * 1000
/** How often an untouched screen looks at the clock, to show the notice. */
export const CHECK_MS = 5000

/** Local date (toISOString is UTC: before 02:00 in SA it gives yesterday) and quarter hour. */
function phoneClock() {
  const now = new Date()
  const two = (n: number) => String(n).padStart(2, '0')
  return {
    date: `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`,
    // Rounded down: 08:53 must not count as 09:00, which is another session
    time: `${two(now.getHours())}:${two(Math.floor(now.getMinutes() / 15) * 15)}`,
  }
}

const keyOf = (date: string, time: string) => `${date}|${deriveSession(time)}`

interface Options {
  /** Something on screen is not stored, or was refused: the worker must see it first. */
  hasUnsaved: () => boolean
  /** The screen moved to the current session by itself; `from` is what it showed. */
  onMoved: (from: { date: string; time: string }) => void
}

/**
 * The date, time and session being recorded; they start at the phone's clock. When a new
 * session starts while the screen is open, a screen nobody typed on lately moves to it the
 * moment it is used, so a new milking is never typed over the previous one. Otherwise
 * `startedSession` is set until the worker switches or keeps the old session.
 */
export function useMilkSessionClock({ hasUnsaved, onMoved }: Options) {
  const clock = ref(phoneClock())
  const selectedDate = ref(clock.value.date)
  const selectedTime = ref(clock.value.time)
  const today = computed(() => clock.value.date)
  const selectedSession = computed(() => deriveSession(selectedTime.value))

  const clockKey = computed(() => keyOf(clock.value.date, clock.value.time))
  const selectedKey = computed(() => keyOf(selectedDate.value, selectedTime.value))
  // The phone's session when the selection was made or kept: only a later one is news.
  // Forgotten (null) once the screen lay unused: the choice was for that milking only
  const chosenDuring = ref<string | null>(clockKey.value)
  // Chosen by the worker and not the phone's own session: never changed for them
  let setByHand = false
  // The date was the phone's own: it doesn't hold an old day on purpose
  let dateIsToday = true
  let lastUsed = Date.now()

  const startedSession = computed(() =>
    clockKey.value !== chosenDuring.value && clockKey.value !== selectedKey.value
      ? deriveSession(clock.value.time)
      : null
  )

  function choose(date: string, time: string) {
    clock.value = phoneClock()
    selectedDate.value = date
    selectedTime.value = time
    chosenDuring.value = clockKey.value
    setByHand = selectedKey.value !== clockKey.value
    dateIsToday = date === clock.value.date
    lastUsed = Date.now()
  }

  function chooseTime(time: string) {
    // Empty or half typed: keep the session, else it would fall back to morning
    if (!time) return
    // Still open from yesterday: a time set now means today, unless today hasn't reached it
    // (finishing the evening milking just after midnight)
    const now = phoneClock()
    const newDay =
      dateIsToday && selectedDate.value !== now.date && time.slice(0, 2) <= now.time.slice(0, 2)
    choose(newDay ? now.date : selectedDate.value, time)
  }

  function chooseDate(date: string) {
    const now = phoneClock()
    choose(date, date === now.date ? now.time : '06:00')
  }

  function switchToCurrent() {
    const now = phoneClock()
    choose(now.date, now.time)
  }

  function keepSession() {
    chosenDuring.value = clockKey.value
    lastUsed = Date.now()
  }

  /** Litres or a sample number was typed. */
  function noteEntry() {
    lastUsed = Date.now()
  }

  /** Updates the notice; true when the screen lay unused since an earlier session. */
  function checkClock(): boolean {
    const now = phoneClock()
    if (now.date !== clock.value.date || now.time !== clock.value.time) clock.value = now
    if (clockKey.value === selectedKey.value) {
      // In step with the phone again (e.g. the time was set a little ahead)
      chosenDuring.value = clockKey.value
      setByHand = false
      return false
    }
    if (Date.now() - lastUsed < IDLE_MS) return false
    chosenDuring.value = null
    return true
  }

  /** The worker is looking: only now may the screen move, never unseen. */
  function onUse() {
    if (!checkClock() || setByHand || hasUnsaved()) return
    const from = { date: selectedDate.value, time: selectedTime.value }
    switchToCurrent()
    onMoved(from)
  }

  function onTouch(event: Event) {
    // The notice's own buttons decide for themselves
    if (event.target instanceof Element && event.target.closest('[data-session-choice]')) return
    onUse()
  }

  function onVisibilityChange() {
    if (document.visibilityState === 'visible') onUse()
  }

  // Touches and keys are seen before (capture) they reach a litres box
  let timer: ReturnType<typeof setInterval> | undefined
  onMounted(() => {
    document.addEventListener('visibilitychange', onVisibilityChange)
    document.addEventListener('pointerdown', onTouch, true)
    document.addEventListener('keydown', onTouch, true)
    timer = setInterval(checkClock, CHECK_MS)
  })
  onUnmounted(() => {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    document.removeEventListener('pointerdown', onTouch, true)
    document.removeEventListener('keydown', onTouch, true)
    clearInterval(timer)
  })

  return {
    today,
    selectedDate,
    selectedTime,
    selectedSession,
    startedSession,
    choose,
    chooseTime,
    chooseDate,
    switchToCurrent,
    keepSession,
    noteEntry,
  }
}
