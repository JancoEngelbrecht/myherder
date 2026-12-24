// Phase 31: a download is cancelled when it stops making progress, not after a fixed time.
//
// A fixed timeout (60 s from the start) cancels a big download on a slow link however many
// bytes are still arriving; the app then starts again from zero, forever. The guard gives up
// only when:
//   - no answer starts within `firstMs` (the server building it, the link's latency),
//   - or after the first bytes nothing more arrives for `stallMs`,
//   - or the whole request takes `totalMs` (stops an endless trickle).
//
// Chains to the caller's own abort (a farm switch or logout) by hand: `AbortSignal.any` needs
// Chrome 116 and the farms' devices run Chrome 87.

export interface StallGuard {
  /** Give this to the request: it aborts when the guard gives up or the parent aborts. */
  signal: AbortSignal
  /** Call whenever bytes of the answer arrive (axios `onDownloadProgress`). */
  onProgress: () => void
  /** True when the guard (not the parent) cancelled the request. */
  stalled: () => boolean
  /** Clears every timer and the link to the parent; call when the request ended, however. */
  done: () => void
}

export interface StallGuardOptions {
  firstMs: number
  stallMs: number
  totalMs: number
  /** The abort of the farm switch / logout, forwarded to the request. */
  parent?: AbortSignal
}

export function startStallGuard({
  firstMs,
  stallMs,
  totalMs,
  parent,
}: StallGuardOptions): StallGuard {
  const controller = new AbortController()
  let gaveUp = false
  let finished = false
  let sawBytes = false
  let lastBytesAt = 0
  let firstTimer: ReturnType<typeof setTimeout> | null = null
  let stallTimer: ReturnType<typeof setTimeout> | null = null
  let totalTimer: ReturnType<typeof setTimeout> | null = null

  const clearTimers = () => {
    for (const timer of [firstTimer, stallTimer, totalTimer]) if (timer) clearTimeout(timer)
    firstTimer = stallTimer = totalTimer = null
  }

  const onParentAbort = () => {
    finished = true
    clearTimers()
    controller.abort()
  }

  const giveUp = () => {
    if (finished) return
    finished = true
    gaveUp = true
    clearTimers()
    parent?.removeEventListener('abort', onParentAbort)
    controller.abort()
  }

  // The stall timer fires `stallMs` after it was set; bytes that came meanwhile move it on
  // (one timer, not one per progress event)
  const watchStall = (wait: number) => {
    stallTimer = setTimeout(() => {
      const quiet = Date.now() - lastBytesAt
      if (quiet >= stallMs) giveUp()
      else watchStall(stallMs - quiet)
    }, wait)
  }

  if (parent?.aborted) {
    onParentAbort()
  } else {
    parent?.addEventListener('abort', onParentAbort)
    firstTimer = setTimeout(giveUp, firstMs)
    totalTimer = setTimeout(giveUp, totalMs)
  }

  return {
    signal: controller.signal,
    onProgress() {
      if (finished) return
      lastBytesAt = Date.now()
      if (sawBytes) return
      sawBytes = true
      if (firstTimer) clearTimeout(firstTimer)
      firstTimer = null
      watchStall(stallMs)
    },
    stalled: () => gaveUp,
    done() {
      finished = true
      clearTimers()
      parent?.removeEventListener('abort', onParentAbort)
    },
  }
}
