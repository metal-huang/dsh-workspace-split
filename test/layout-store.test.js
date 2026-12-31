/**
 * Unit tests for layout persistence, validation, review-mode lock invariants,
 * and per-instance reactive store isolation (`src/layout-store.js`).
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DEFAULT_CONFIRM_CELLS,
  DEFAULT_MAX_CELLS,
  LIMITS_KEY,
  LIMIT_MAX,
  LS_KEY,
  clampLimit,
  createLayoutStore,
  fitGeometry,
  isModeToggleKey,
  loadLayoutFrom,
  loadLimitsFrom,
  normalizeCell,
  normalizeLimits,
  saveLayoutTo,
  savedGeometry,
  toSpan,
} from '../packages/dsh-workspace-split/src/layout-store.js'

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
    raw: data,
  }
}

describe('layout-store pure helpers', () => {
  it('validates spans, migrates legacy gridSize, and fits geometry to maxCells', () => {
    assert.equal(toSpan(3, 2), 3)
    assert.equal(toSpan(0, 2), 2)
    assert.equal(toSpan('bad', 2), 2)

    assert.deepEqual(savedGeometry({ rows: 2, cols: 3 }), { rows: 2, cols: 3 })
    assert.deepEqual(savedGeometry({ gridSize: 3 }), { rows: 3, cols: 3 })
    assert.deepEqual(savedGeometry(null), { rows: 2, cols: 2 })

    assert.deepEqual(fitGeometry(4, 4, 6), { rows: 2, cols: 3 })
    assert.deepEqual(fitGeometry(9, 9, LIMIT_MAX), { rows: 5, cols: 6 })
  })

  it('clamps and normalizes limits so confirm never exceeds maxCells', () => {
    assert.equal(clampLimit(999, 10), LIMIT_MAX)
    assert.equal(clampLimit(-1, 10), 10)
    assert.deepEqual(normalizeLimits(null), {
      maxCells: DEFAULT_MAX_CELLS,
      confirmOverCells: DEFAULT_CONFIRM_CELLS,
    })
    assert.deepEqual(normalizeLimits({ maxCells: 4, confirmOverCells: 8 }), {
      maxCells: 4,
      confirmOverCells: 4,
    })
  })

  it('normalizes legacy bare-string, session, workspace, and invalid cells', () => {
    assert.equal(normalizeCell(null), null)
    assert.equal(normalizeCell(42), null)
    assert.deepEqual(normalizeCell('s1'), { t: 'session', id: 's1' })
    assert.deepEqual(normalizeCell({ t: 'session', id: 's2' }), { t: 'session', id: 's2' })
    assert.deepEqual(normalizeCell({ t: 'workspace', ws: 'w1', id: 's3' }), {
      t: 'workspace',
      ws: 'w1',
      id: 's3',
    })
    assert.deepEqual(normalizeCell({ t: 'workspace', ws: 'w1', id: 123 }), {
      t: 'workspace',
      ws: 'w1',
      id: null,
    })
    assert.equal(normalizeCell({ t: 'unknown' }), null)
  })

  it('detects panel-scoped Ctrl+Shift+M without matching modifiers or repeats', () => {
    const base = {
      defaultPrevented: false,
      repeat: false,
      isComposing: false,
      ctrlKey: true,
      shiftKey: true,
      altKey: false,
      metaKey: false,
      key: 'M',
    }
    assert.equal(isModeToggleKey(base), true)
    assert.equal(isModeToggleKey({ ...base, key: 'm' }), true)
    assert.equal(isModeToggleKey({ ...base, repeat: true }), false)
    assert.equal(isModeToggleKey({ ...base, altKey: true }), false)
    assert.equal(isModeToggleKey({ ...base, key: 'k' }), false)
  })

  it('swallows throwing storage reads and writes safely', () => {
    const broken = {
      getItem() {
        throw new Error('denied')
      },
      setItem() {
        throw new Error('quota')
      },
    }
    assert.equal(loadLayoutFrom(broken), null)
    assert.doesNotThrow(() => saveLayoutTo(broken, { rows: 2, cols: 2 }))
    assert.deepEqual(loadLimitsFrom(broken), {
      maxCells: DEFAULT_MAX_CELLS,
      confirmOverCells: DEFAULT_CONFIRM_CELLS,
    })
  })
})

describe('createLayoutStore', () => {
  it('locks geometry and refit in review mode and settles lowered cap on exit', () => {
    const storage = memoryStorage({
      [LS_KEY]: JSON.stringify({ rows: 2, cols: 2, mode: 'display' }),
      [LIMITS_KEY]: JSON.stringify({ maxCells: 9, confirmOverCells: 6 }),
    })
    const store = createLayoutStore({ storage })
    assert.deepEqual(store.getGeometry(), { rows: 2, cols: 2 })
    assert.equal(store.getMode(), 'display')

    store.updateMode('review')
    assert.equal(store.getMode(), 'review')

    // Geometry writes and cap-driven refits must not mutate while in review mode.
    store.updateGeometry(3, 3)
    assert.deepEqual(store.getGeometry(), { rows: 2, cols: 2 })

    store.updateLimits({ maxCells: 1 })
    assert.deepEqual(store.getGeometry(), { rows: 2, cols: 2 })

    // Exiting review mode unlocks and applies the lowered cap.
    store.updateMode('display')
    assert.deepEqual(store.getGeometry(), { rows: 1, cols: 1 })
    const persisted = JSON.parse(storage.getItem(LS_KEY))
    assert.equal(persisted.rows, 1)
    assert.equal(persisted.cols, 1)
    assert.equal(persisted.mode, 'display')
  })

  it('isolates state and subscriptions across concurrent store instances and clears on dispose', () => {
    const storeA = createLayoutStore({ storage: memoryStorage() })
    const storeB = createLayoutStore({ storage: memoryStorage() })
    let callsA = 0
    let callsB = 0

    storeA.subscribeMode(() => {
      callsA += 1
    })
    storeA.subscribeGeometry(() => {
      callsA += 1
    })
    storeA.subscribeLimits(() => {
      callsA += 1
    })
    storeB.subscribeMode(() => {
      callsB += 1
    })

    storeA.updateGeometry(2, 3)
    storeA.updateMode('review')
    storeA.updateLimits({ maxCells: 8 })

    assert.equal(callsA, 3)
    assert.equal(callsB, 0)
    assert.equal(storeB.getMode(), 'display')
    assert.deepEqual(storeB.getGeometry(), { rows: 2, cols: 2 })

    storeA.dispose()
    assert.deepEqual(storeA.listenerCounts(), { limits: 0, geometry: 0, mode: 0 })
    assert.deepEqual(storeB.listenerCounts(), { limits: 0, geometry: 0, mode: 1 })

    // Further updates on disposed storeA notify nobody; storeB stays live.
    storeA.updateMode('display')
    assert.equal(callsA, 3)
    storeB.updateMode('review')
    assert.equal(callsB, 1)
  })
})
