/**
 * Per-instance serialized Session open queue and retain/release lifecycle.
 *
 * Opening several Session histories concurrently leaves some Host retains
 * unsettled, so tiles queue opens one at a time. Keeping the queue per plugin
 * instance ensures a stalled open or deactivation in one instance cannot block
 * or contaminate a reactivated HMR instance or a sibling root.
 */

/** Bound for one retained Session's initial history open (see CellView). */
export const OPEN_TIMEOUT_MS = 15000

/** Release one Host retain reference without letting cleanup errors escape. */
function safeRelease(reference) {
  try {
    reference?.release?.()
  } catch {}
}

/** Abort one AbortController without letting cleanup errors escape. */
function safeAbort(controller) {
  try {
    controller.abort()
  } catch {}
}

/**
 * Create an isolated, disposable open queue for one plugin instance.
 * @param options - optional timeout duration and timer implementation for tests.
 * @returns queue with `enqueue`, `open`, `dispose`, and `activeCount`.
 */
export function createSessionOpenQueue({ timeoutMs = OPEN_TIMEOUT_MS, timers = globalThis } = {}) {
  let chain = Promise.resolve()
  let disposed = false
  const activeCancels = new Set()

  const enqueue = (task) => {
    const run = chain.then(
      () => (disposed ? undefined : task()),
      () => (disposed ? undefined : task()),
    )
    // A failed open must never poison subsequent queued opens.
    chain = run.catch(() => {})
    return run
  }

  /**
   * Retain one Session on the serialized queue with a bounded timeout and
   * idempotent cancellation/release cleanup.
   * @param sessions - Host sessions service (`retain(id, opts)`).
   * @param sessionId - Session id to open.
   * @param callbacks - `{ onReady, onError, formatTimeout }`.
   * @returns idempotent cleanup callback suitable for React `useEffect`.
   */
  const open = (sessions, sessionId, callbacks) => {
    if (disposed) return () => {}
    const { onReady, onError, formatTimeout } = callbacks
    let cancelled = false
    let timedOut = false
    let released = false
    let reference = null
    const controller = new AbortController()

    const releaseOnce = () => {
      if (released || reference === null) return
      released = true
      const ref = reference
      reference = null
      safeRelease(ref)
    }

    const isStale = () => cancelled || timedOut || disposed

    let timer = timers.setTimeout(() => {
      timer = null
      if (cancelled || disposed) return
      timedOut = true
      safeAbort(controller)
      releaseOnce()
      const sec = timeoutMs / 1000
      const message =
        typeof formatTimeout === 'function'
          ? formatTimeout(sec)
          : `Session open timed out (${sec}s)`
      onError?.(message)
    }, timeoutMs)

    const clearTimer = () => {
      if (timer === null) return
      timers.clearTimeout(timer)
      timer = null
    }

    const cancel = () => {
      if (cancelled) return
      cancelled = true
      activeCancels.delete(cancel)
      clearTimer()
      safeAbort(controller)
      releaseOnce()
    }
    activeCancels.add(cancel)

    const onSettledReady = (binding) => {
      if (isStale()) {
        releaseOnce()
        return
      }
      clearTimer()
      onReady?.(binding)
    }

    const onSettledError = (error) => {
      releaseOnce()
      if (isStale()) return
      clearTimer()
      onError?.(String(error))
    }

    enqueue(() => {
      if (isStale()) return Promise.resolve()
      try {
        reference = sessions.retain(sessionId, {
          source: 'controllerOperation',
          signal: controller.signal,
        })
      } catch (error) {
        onSettledError(error)
        return Promise.resolve()
      }
      if (isStale()) {
        releaseOnce()
        return Promise.resolve()
      }
      return Promise.resolve(reference.ready).then(onSettledReady, onSettledError)
    })

    return cancel
  }

  const dispose = () => {
    disposed = true
    for (const cancel of [...activeCancels]) cancel()
    activeCancels.clear()
    chain = Promise.resolve()
  }

  return {
    enqueue,
    open,
    dispose,
    activeCount: () => activeCancels.size,
    isDisposed: () => disposed,
  }
}
