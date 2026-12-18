import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent } from 'vue'
import { CHECK_MS, useMilkSessionClock } from '../composables/useMilkSessionClock'

const onMoved = vi.fn()
let unsaved = false
let wrapper: ReturnType<typeof mount>

const at = (day: number, h: number, m = 0) => vi.setSystemTime(new Date(2026, 11, day, h, m))
const comeBack = () => document.dispatchEvent(new Event('visibilitychange'))
const touch = () => document.dispatchEvent(new Event('pointerdown'))

function open() {
  let clock!: ReturnType<typeof useMilkSessionClock>
  wrapper = mount(
    defineComponent({
      setup() {
        clock = useMilkSessionClock({ hasUnsaved: () => unsaved, onMoved })
        return () => null
      },
    })
  )
  return clock
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  vi.clearAllMocks()
  unsaved = false
})

afterEach(() => {
  wrapper.unmount()
  vi.useRealTimers()
})

describe('useMilkSessionClock: screen left open since an earlier milking', () => {
  it('opened at 04:00, back at 10:00: late morning, and again at 15:00: afternoon', () => {
    at(18, 4)
    const clock = open()
    at(18, 10)
    comeBack()
    expect(clock.selectedSession.value).toBe('late_morning')
    expect(clock.selectedTime.value).toBe('10:00')
    at(18, 15)
    comeBack()
    expect(clock.selectedSession.value).toBe('afternoon')
    expect(onMoved).toHaveBeenCalledTimes(2)
    expect(clock.startedSession.value).toBeNull()
  })

  it('a screen that never went off moves on the first touch', () => {
    at(18, 4)
    const clock = open()
    at(18, 10)
    touch()
    expect(clock.selectedSession.value).toBe('late_morning')
  })

  it('a glance at the app at 08:50 does not keep the 04:00 milking open at 09:40', () => {
    at(18, 4)
    const clock = open()
    at(18, 8, 50)
    comeBack()
    touch()
    expect(clock.selectedSession.value).toBe('morning')
    at(18, 9, 40)
    comeBack()
    expect(clock.selectedSession.value).toBe('late_morning')
  })

  it('the next morning: same session, new date', () => {
    at(18, 4)
    const clock = open()
    at(19, 4)
    comeBack()
    expect(clock.selectedDate.value).toBe('2026-12-19')
    expect(clock.today.value).toBe('2026-12-19')
    expect(onMoved).toHaveBeenCalledTimes(1)
  })

  it('litres typed within the hour: never moved, the notice stays until a choice', () => {
    at(18, 8)
    const clock = open()
    at(18, 8, 50)
    clock.noteEntry()
    at(18, 9, 20)
    comeBack()
    touch()
    touch()
    expect(clock.selectedSession.value).toBe('morning')
    expect(onMoved).not.toHaveBeenCalled()
    expect(clock.startedSession.value).toBe('late_morning')

    clock.keepSession()
    expect(clock.startedSession.value).toBeNull()
    at(18, 10)
    comeBack() // kept, and still in use
    expect(clock.selectedSession.value).toBe('morning')
    expect(clock.startedSession.value).toBeNull()
  })

  it('"keep" ends once the screen lay unused: the 10:00 milking gets its own session', () => {
    at(18, 4)
    const clock = open()
    at(18, 8, 55)
    clock.noteEntry()
    at(18, 9, 10)
    comeBack()
    clock.keepSession()
    at(18, 10, 15)
    comeBack()
    expect(clock.selectedSession.value).toBe('late_morning')
  })

  it('an untouched screen only shows the notice; it moves when it is used', () => {
    at(18, 8)
    const clock = open()
    at(18, 9, 10)
    vi.advanceTimersByTime(CHECK_MS)
    expect(clock.selectedSession.value).toBe('morning')
    expect(clock.startedSession.value).toBe('late_morning')
    touch()
    expect(clock.selectedSession.value).toBe('late_morning')
    expect(onMoved).toHaveBeenCalledWith({ date: '2026-12-18', time: '08:00' })
  })

  it("a touch on the notice's own buttons does not move the screen first", () => {
    at(18, 4)
    const clock = open()
    const button = document.createElement('button')
    button.setAttribute('data-session-choice', '')
    document.body.appendChild(button)
    at(18, 10)
    button.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    expect(clock.selectedSession.value).toBe('morning')
    button.remove()
  })

  it('a time set on a screen still open from yesterday means today', () => {
    at(17, 15)
    const clock = open()
    clock.chooseTime('18:00')
    at(18, 4, 10)
    clock.chooseTime('04:00')
    expect(clock.selectedDate.value).toBe('2026-12-18')
  })

  it('just after midnight an evening time stays on the evening it belongs to', () => {
    at(17, 23)
    const clock = open()
    at(18, 0, 10)
    clock.chooseTime('22:30')
    expect(clock.selectedDate.value).toBe('2026-12-17')
  })

  it('the notice button switches to the current session', () => {
    at(18, 8, 50)
    const clock = open()
    at(18, 9, 20)
    touch()
    clock.switchToCurrent()
    expect(clock.selectedTime.value).toBe('09:15')
    expect(clock.selectedSession.value).toBe('late_morning')
    expect(clock.startedSession.value).toBeNull()
  })

  it.each([
    [8, 53, 'morning'],
    [11, 59, 'late_morning'],
    [17, 53, 'afternoon'],
  ])('%i:%i is not yet the next session', (h, m, session) => {
    at(18, h, m)
    expect(open().selectedSession.value).toBe(session)
  })

  it('same session after a long break: nothing changes', () => {
    at(18, 4)
    const clock = open()
    at(18, 6)
    comeBack()
    expect(clock.selectedTime.value).toBe('04:00')
    expect(onMoved).not.toHaveBeenCalled()
    expect(clock.startedSession.value).toBeNull()
  })

  it('another session set by hand stays, with the notice once a new session starts', () => {
    at(18, 10)
    const clock = open()
    clock.chooseTime('04:00') // entering the early milking late
    at(18, 10, 50)
    comeBack()
    expect(clock.startedSession.value).toBeNull()
    at(18, 11, 30)
    comeBack() // unused for an hour: ask again
    expect(clock.selectedTime.value).toBe('04:00')
    expect(clock.startedSession.value).toBe('late_morning')
  })

  it('a time corrected within the current session still follows the clock later', () => {
    at(18, 10)
    const clock = open()
    clock.chooseTime('10:10')
    at(18, 15)
    comeBack()
    expect(clock.selectedSession.value).toBe('afternoon')
  })

  it('a past date set by hand stays; choosing today again follows the clock', () => {
    at(18, 4)
    const clock = open()
    clock.chooseDate('2026-12-17')
    expect(clock.selectedTime.value).toBe('06:00')
    at(18, 10)
    comeBack()
    expect(clock.selectedDate.value).toBe('2026-12-17')
    expect(clock.startedSession.value).toBe('late_morning')
    clock.chooseDate('2026-12-18')
    expect(clock.selectedSession.value).toBe('late_morning')
    at(18, 15)
    comeBack()
    expect(clock.selectedSession.value).toBe('afternoon')
  })

  it('unsaved entries keep the session, with the notice; it moves once they are saved', () => {
    at(18, 4)
    const clock = open()
    unsaved = true
    at(18, 10)
    comeBack()
    expect(clock.selectedSession.value).toBe('morning')
    expect(clock.startedSession.value).toBe('late_morning')
    unsaved = false
    touch()
    expect(clock.selectedSession.value).toBe('late_morning')
  })

  it('an emptied time box keeps the session instead of falling back to morning', () => {
    at(18, 10)
    const clock = open()
    clock.chooseTime('')
    expect(clock.selectedSession.value).toBe('late_morning')
  })

  it('stops listening when the screen closes', () => {
    at(18, 4)
    open()
    wrapper.unmount()
    at(18, 10)
    comeBack()
    touch()
    expect(onMoved).not.toHaveBeenCalled()
  })
})
