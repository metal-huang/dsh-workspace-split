/**
 * Unit tests for the per-instance Session open queue and retain/release/timeout
 * lifecycle controller (`src/session-open.js`).
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createSessionOpenQueue } from '../packages/dsh-workspace-split/src/session-open.js'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function fakeTimers() {
  let nextId = 0
  const tasks = new Map()
  return {
    setTimeout(fn, delay) {
      const id = (nextId += 1)
      tasks.set(id, { fn, delay })
      return id
    },
    clearTimeout(id) {
      tasks.delete(id)
    },
    fireAll() {
      for (const [id, task] of [...tasks]) {
        if (!tasks.has(id)) continue
        tasks.delete(id)
        task.fn()
      }
    },
    get pending() {
      return tasks.size
    },
  }
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve()
}

describe('createSessionOpenQueue', () => {
  it('serializes concurrent opens so only one retain is in flight at a time', async () => {
    const timers = fakeTimers()
    const queue = createSessionOpenQueue({ timeoutMs: 5000, timers })
    const gates = { a: deferred(), b: deferred() }
    const started = []
    const ready = []
    const sessions = {
      retain(id) {
        started.push(id)
        return { ready: gates[id].promise, release() {} }
      },
    }

    const cancelA = queue.open(sessions, 'a', { onReady: (b) => ready.push(b) })
    const cancelB = queue.open(sessions, 'b', { onReady: (b) => ready.push(b) })

    await flushMicrotasks()
    assert.deepEqual(started, ['a'])

    gates.a.resolve('binding-a')
    await flushMicrotasks()
    assert.deepEqual(started, ['a', 'b'])
    assert.deepEqual(ready, ['binding-a'])

    gates.b.resolve('binding-b')
    await flushMicrotasks()
    assert.deepEqual(ready, ['binding-a', 'binding-b'])
    assert.equal(timers.pending, 0)

    cancelA()
    cancelB()
    assert.equal(queue.activeCount(), 0)
  })

  it('recovers cleanly on session open failure -> retry (async reject and sync throw)', async () => {
    const timers = fakeTimers()
    const queue = createSessionOpenQueue({ timeoutMs: 5000, timers })
    let attempt = 0
    let released = 0
    const errors = []
    const bindings = []

    const sessions = {
      retain(id) {
        attempt += 1
        if (attempt === 1) {
          return {
            ready: Promise.reject(new Error('network blip')),
            release() {
              released += 1
            },
          }
        }
        if (attempt === 2) {
          throw new Error('sync retain failure')
        }
        return {
          ready: Promise.resolve({ id, attempt }),
          release() {
            released += 1
          },
        }
      },
    }

    // Attempt 1: async rejection releases the failed reference and reports error.
    const cancel1 = queue.open(sessions, 's1', {
      onReady: (b) => bindings.push(b),
      onError: (err) => errors.push(err),
    })
    await flushMicrotasks()
    assert.equal(errors.length, 1)
    assert.match(errors[0], /network blip/)
    assert.equal(released, 1)
    assert.equal(timers.pending, 0)
    cancel1()

    // Attempt 2: synchronous throw must not poison the queue for retry.
    const cancel2 = queue.open(sessions, 's1', {
      onReady: (b) => bindings.push(b),
      onError: (err) => errors.push(err),
    })
    await flushMicrotasks()
    assert.equal(errors.length, 2)
    assert.match(errors[1], /sync retain failure/)
    assert.equal(timers.pending, 0)
    cancel2()

    // Attempt 3: retry succeeds cleanly on the same queue.
    const cancel3 = queue.open(sessions, 's1', {
      onReady: (b) => bindings.push(b),
      onError: (err) => errors.push(err),
    })
    await flushMicrotasks()
    assert.deepEqual(bindings, [{ id: 's1', attempt: 3 }])
    assert.equal(timers.pending, 0)
    cancel3()
    assert.equal(released, 2)
  })

  it('aborts, releases, reports timeout, ignores late ready, and allows retry', async () => {
    const timers = fakeTimers()
    const queue = createSessionOpenQueue({ timeoutMs: 4000, timers })
    const stalled = deferred()
    let aborted = false
    let releases = 0
    let attempt = 0
    const errors = []
    const bindings = []

    const sessions = {
      retain(id, opts) {
        attempt += 1
        if (attempt === 1) {
          opts.signal.addEventListener('abort', () => {
            aborted = true
          })
          return {
            ready: stalled.promise,
            release() {
              releases += 1
            },
          }
        }
        return {
          ready: Promise.resolve({ id, recovered: true }),
          release() {
            releases += 1
          },
        }
      },
    }

    const cancel1 = queue.open(sessions, 's-timeout', {
      onReady: (b) => bindings.push(b),
      onError: (msg) => errors.push(msg),
      formatTimeout: (sec) => `timed out after ${sec}s`,
    })
    await flushMicrotasks()
    assert.equal(timers.pending, 1)

    timers.fireAll()
    assert.equal(aborted, true)
    assert.equal(releases, 1)
    assert.deepEqual(errors, ['timed out after 4s'])

    // Late resolution after timeout must be ignored and never double-release.
    stalled.resolve({ id: 's-timeout', stale: true })
    await flushMicrotasks()
    assert.deepEqual(bindings, [])
    assert.equal(releases, 1)
    cancel1()
    assert.equal(releases, 1)

    // Subsequent retry succeeds on the same queue.
    const cancel2 = queue.open(sessions, 's-timeout', {
      onReady: (b) => bindings.push(b),
      onError: (msg) => errors.push(msg),
    })
    await flushMicrotasks()
    assert.deepEqual(bindings, [{ id: 's-timeout', recovered: true }])
    cancel2()
    assert.equal(releases, 2)
  })
})

describe('createSessionOpenQueue: cancellation, dispose, and isolation', () => {
  it('skips retain when cancelled while queued and disposes active opens on teardown', async () => {
    const timers = fakeTimers()
    const queue = createSessionOpenQueue({ timeoutMs: 5000, timers })
    const gateA = deferred()
    const retained = []
    let releasedA = 0
    let abortedA = false

    const sessions = {
      retain(id, opts) {
        retained.push(id)
        if (id === 'a') {
          opts.signal.addEventListener('abort', () => {
            abortedA = true
          })
        }
        return {
          ready: gateA.promise,
          release() {
            if (id === 'a') releasedA += 1
          },
        }
      },
    }

    queue.open(sessions, 'a', {})
    const cancelB = queue.open(sessions, 'b', {})
    await flushMicrotasks()
    assert.deepEqual(retained, ['a'])

    // Cancel queued open B before A finishes.
    cancelB()
    assert.equal(queue.activeCount(), 1)

    // Dispose tears down active open A and blocks future opens.
    queue.dispose()
    assert.equal(queue.isDisposed(), true)
    assert.equal(queue.activeCount(), 0)
    assert.equal(abortedA, true)
    assert.equal(releasedA, 1)
    assert.equal(timers.pending, 0)

    gateA.resolve('late-a')
    await flushMicrotasks()
    assert.deepEqual(retained, ['a'])

    // Opening after dispose is a safe no-op.
    queue.open(sessions, 'c', {})
    await flushMicrotasks()
    assert.deepEqual(retained, ['a'])
  })

  it('isolates concurrent instances so a stalled open in one does not block another', async () => {
    const queueA = createSessionOpenQueue({ timers: fakeTimers() })
    const queueB = createSessionOpenQueue({ timers: fakeTimers() })
    const neverResolves = deferred()
    const readyB = []

    const sessionsA = {
      retain: () => ({ ready: neverResolves.promise, release() {} }),
    }
    const sessionsB = {
      retain: (id) => ({ ready: Promise.resolve(`ready:${id}`), release() {} }),
    }

    queueA.open(sessionsA, 'stalled', {})
    const cancelB = queueB.open(sessionsB, 'fast', { onReady: (b) => readyB.push(b) })
    await flushMicrotasks()

    assert.deepEqual(readyB, ['ready:fast'])
    cancelB()
    queueA.dispose()
    queueB.dispose()
  })
})
