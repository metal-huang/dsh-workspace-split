/**
 * Review-mode seat planner.
 *
 * The planner is pure, so these tests pin the queue rules directly: incoming
 * pending Sessions fill from the first cell, the grid's display Sessions are
 * pushed out by LRU, finished pending Sessions free their seat for the waiting
 * queue before the restore queue, and the captured display snapshot is never
 * mutated.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  canCommitChatCreation,
  canMutateLayout,
  computeBaseCells,
  computeRenderCells,
  createReviewState,
  pruneArchived,
  reconcile,
  resize,
  slotKeyOf,
  touch,
} from '../packages/dsh-workspace-split/src/review-queue.js'

/** One display cell in the shape the client persists. */
const cell = (id) => ({ t: 'session', id })

/** Ids of a render/base cell list, with empty slots kept as null. */
const ids = (cells) => cells.map((entry) => (entry ? entry.id : null))

/** Start a review state from four named display cells. */
function fourCells() {
  return createReviewState(4, [cell('A'), cell('B'), cell('C'), cell('D')])
}

describe('review queue seating', () => {
  it('seats a new pending Session in the first cell and evicts the display Session there', () => {
    const next = reconcile(fourCells(), ['X'], 100)
    assert.deepEqual(ids(computeRenderCells(next)), ['X', 'B', 'C', 'D'])
    assert.deepEqual(
      next.restore.map((entry) => entry.id),
      ['A'],
    )
  })

  it('seats a second pending Session in the next cell and evicts the next display Session', () => {
    let state = reconcile(fourCells(), ['X'], 100)
    state = reconcile(state, ['X', 'Y'], 200)
    assert.deepEqual(ids(computeRenderCells(state)), ['X', 'Y', 'C', 'D'])
    assert.deepEqual(
      state.restore.map((entry) => entry.id),
      ['A', 'B'],
    )
  })

  it('keeps the frozen display snapshot intact while pending Sessions change', () => {
    let state = reconcile(fourCells(), ['X'], 100)
    state = reconcile(state, ['X', 'Y'], 200)
    assert.deepEqual(ids(computeBaseCells(state)), ['A', 'B', 'C', 'D'])
  })
})

describe('review queue release and restore', () => {
  it('restores the earliest evicted display Session when a pending Session finishes', () => {
    let state = reconcile(fourCells(), ['X'], 100)
    state = reconcile(state, ['X', 'Y'], 200)
    // X is no longer pending; its seat frees and the oldest restore entry (A) returns.
    state = reconcile(state, ['Y'], 300)
    assert.deepEqual(ids(computeRenderCells(state)), ['A', 'Y', 'C', 'D'])
    assert.deepEqual(
      state.restore.map((entry) => entry.id),
      ['B'],
    )
  })

  it('prefers the waiting pending queue over the restore queue for a freed seat', () => {
    // Two seats, three pending: the newest (Z) ejects the oldest (X), which waits.
    let state = reconcile(createReviewState(2, [cell('A'), cell('B')]), ['X', 'Y', 'Z'], 10)
    assert.deepEqual(ids(computeRenderCells(state)), ['Z', 'Y'])
    // Y finishes: the waiting X must take the freed seat before the restore queue.
    state = reconcile(state, ['X', 'Z'], 20)
    assert.deepEqual(ids(computeRenderCells(state)), ['Z', 'X'])
    assert.deepEqual(
      state.restore.map((entry) => entry.id),
      ['A', 'B'],
    )
  })

  it('leaves a seat empty when neither queue has a filler', () => {
    const state = reconcile(createReviewState(2, [cell('A'), null]), [], 10)
    assert.deepEqual(ids(computeRenderCells(state)), ['A', null])
  })

  it('swaps slot occupancy to [B, A] when Y finishes before X after [A, B] -> [X, Y]', () => {
    let state = createReviewState(2, [cell('A'), cell('B')])
    state = reconcile(state, ['X', 'Y'], 100)
    assert.deepEqual(ids(computeRenderCells(state)), ['X', 'Y'])
    assert.deepEqual(
      state.restore.map((entry) => entry.id),
      ['A', 'B'],
    )
    // Y finishes first: earliest evicted (A) takes slot 1.
    state = reconcile(state, ['X'], 200)
    assert.deepEqual(ids(computeRenderCells(state)), ['X', 'A'])
    // X finishes next: B takes slot 0, so slot 0 now holds B instead of A.
    state = reconcile(state, [], 300)
    assert.deepEqual(ids(computeRenderCells(state)), ['B', 'A'])
    assert.deepEqual(state.restore, [])
  })
})

describe('review queue capacity pressure', () => {
  it('keeps every pending Session reachable when more pending than seats arrive', () => {
    const next = reconcile(createReviewState(2, [cell('A'), cell('B')]), ['X', 'Y', 'Z'], 10)
    const rendered = ids(computeRenderCells(next))
    assert.equal(rendered.length, 2)
    // Seated pending ids plus the still-waiting ids cover the whole pending set.
    const waiting = next.order.filter((id) => !rendered.includes(id))
    assert.deepEqual([...rendered, ...waiting].sort(), ['X', 'Y', 'Z'])
    assert.equal(new Set(rendered).size, rendered.length)
    assert.deepEqual(next.restore.map((entry) => entry.id).sort(), ['A', 'B'])
  })

  it('does not seat an already-seated pending Session twice', () => {
    let state = reconcile(fourCells(), ['X', 'X'], 100)
    assert.equal(ids(computeRenderCells(state)).filter((id) => id === 'X').length, 1)
    state = reconcile(state, ['X', 'X'], 200)
    assert.equal(ids(computeRenderCells(state)).filter((id) => id === 'X').length, 1)
  })
})

describe('review queue LRU', () => {
  it('evicts the least-recently-touched display Session once another is touched', () => {
    const base = createReviewState(2, [cell('A'), cell('B')])
    const touched = touch(base, 'A', 50)
    const next = reconcile(touched, ['X'], 60)
    // A was operated recently, so B is the stale seat that leaves.
    assert.deepEqual(ids(computeRenderCells(next)), ['A', 'X'])
    assert.deepEqual(
      next.restore.map((entry) => entry.id),
      ['B'],
    )
  })

  it('without a touch, the first display Session is evicted by the tie-break', () => {
    const next = reconcile(createReviewState(2, [cell('A'), cell('B')]), ['X'], 60)
    assert.deepEqual(ids(computeRenderCells(next)), ['X', 'B'])
  })

  it('touch returns a new state without mutating the input', () => {
    const base = createReviewState(2, [cell('A'), cell('B')])
    const next = touch(base, 'A', 50)
    assert.notEqual(next, base)
    assert.equal(base.lastTouched.A, 0)
    assert.equal(next.lastTouched.A, 50)
  })
})

describe('review queue display snapshot', () => {
  it('restores the captured base map exactly after a review session', () => {
    const before = ids(computeBaseCells(fourCells()))
    let state = reconcile(fourCells(), ['X'], 100)
    state = reconcile(state, ['X', 'Y'], 200)
    state = reconcile(state, ['Y'], 300)
    assert.deepEqual(ids(computeBaseCells(state)), before)
    // The base array is a copy, not the live occupancy array.
    assert.notEqual(state.baseCells, state.cells)
  })
})

describe('review queue resize', () => {
  it('shrinks to a smaller grid without losing pending Sessions', () => {
    const base = [cell('A'), cell('B'), cell('C'), cell('D')]
    let state = reconcile(createReviewState(4, base), ['X', 'Y', 'Z'], 10)
    assert.deepEqual(ids(computeRenderCells(state)), ['X', 'Y', 'Z', 'D'])
    const shrunk = resize(state, 2, base)
    assert.equal(shrunk.capacity, 2)
    assert.equal(computeRenderCells(shrunk).length, 2)
    // Pending that no longer fits is not lost: it stays queued in order.
    const next = reconcile(shrunk, ['X', 'Y', 'Z'], 20)
    const rendered = ids(computeRenderCells(next))
    assert.equal(rendered.length, 2)
    const waiting = next.order.filter((id) => !rendered.includes(id))
    assert.deepEqual([...rendered, ...waiting].sort(), ['X', 'Y', 'Z'])
  })

  it('grows the grid from the current display snapshot and keeps seats', () => {
    const state = reconcile(createReviewState(2, [cell('A'), cell('B')]), ['X'], 10)
    assert.deepEqual(ids(computeRenderCells(state)), ['X', 'B'])
    const grown = resize(state, 4, [cell('A'), cell('B'), cell('C'), cell('D')])
    assert.equal(grown.capacity, 4)
    assert.deepEqual(ids(computeRenderCells(grown)), ['X', 'B', 'C', 'D'])
    const next = reconcile(grown, ['X'], 20)
    assert.deepEqual(ids(computeRenderCells(next)), ['X', 'B', 'C', 'D'])
  })
})

describe('review queue duplicate identity', () => {
  it('renders a Session once when it is both displayed and pending', () => {
    const state = reconcile(fourCells(), ['A'], 10)
    const rendered = ids(computeRenderCells(state))
    assert.equal(rendered.filter((id) => id === 'A').length, 1)
    assert.deepEqual(rendered, ['A', 'B', 'C', 'D'])
  })

  it('still seats an unrelated pending Session beside a displayed pending one', () => {
    const state = reconcile(fourCells(), ['C', 'Z'], 10)
    const rendered = ids(computeRenderCells(state))
    assert.equal(rendered.filter((id) => id === 'C').length, 1)
    assert.equal(rendered.filter((id) => id === 'Z').length, 1)
    // C keeps its display slot at index 2; Z takes the first plain display slot (A).
    assert.deepEqual(rendered, ['Z', 'B', 'C', 'D'])
  })

  it('restores a displayed pending Session after it was evicted under capacity pressure', () => {
    let state = reconcile(createReviewState(2, [cell('A'), cell('B')]), ['A', 'B', 'Z'], 10)
    // Both display seats were pending, so Z evicted the oldest display seat (A).
    assert.deepEqual(ids(computeRenderCells(state)), ['Z', 'B'])
    assert.deepEqual(
      state.restore.map((entry) => entry.id),
      ['A'],
    )
    // Z finishes while A is still pending: A returns as a pending seat, once only.
    state = reconcile(state, ['A', 'B'], 20)
    assert.deepEqual(ids(computeRenderCells(state)), ['A', 'B'])
    // All pending settle: A is restored as a display seat instead of leaving an empty slot.
    state = reconcile(state, [], 30)
    assert.deepEqual(ids(computeRenderCells(state)), ['A', 'B'])
  })
})

describe('review queue workspace LRU', () => {
  it('gives an id-less Workspace cell a synthetic LRU key', () => {
    const wsCell = { t: 'workspace', ws: 'w1', id: null }
    const state = createReviewState(2, [wsCell, cell('B')])
    assert.equal(slotKeyOf(wsCell, 0), 'ws:w1')
    assert.equal(state.lastTouched['ws:w1'], 0)
    // Touching the Workspace cell makes the older Session cell the one evicted.
    const touched = touch(state, slotKeyOf(wsCell, 0), 50)
    const next = reconcile(touched, ['X'], 60)
    assert.equal(next.cells[0]?.cell?.t, 'workspace')
    assert.deepEqual(ids(computeRenderCells(next)), [null, 'X'])
    assert.deepEqual(
      next.restore.map((entry) => entry.id),
      ['B'],
    )
  })
})

describe('review queue archive and catalog eviction', () => {
  it('evicts an archived display Session immediately and backfills from restore', () => {
    let state = reconcile(createReviewState(2, [cell('A'), cell('B')]), ['X'], 100)
    assert.deepEqual(ids(computeRenderCells(state)), ['X', 'B'])
    assert.deepEqual(
      state.restore.map((entry) => entry.id),
      ['A'],
    )
    // Archiving B frees slot 1 and restores A without leaving review mode.
    state = pruneArchived(state, new Set(['B']), 200)
    assert.deepEqual(ids(computeRenderCells(state)), ['X', 'A'])
    assert.deepEqual(ids(computeBaseCells(state)), ['A', null])
    assert.deepEqual(state.restore, [])
  })

  it('drops an archived Session from restore so it never comes back when pending finishes', () => {
    let state = reconcile(createReviewState(2, [cell('A'), cell('B')]), ['X', 'Y'], 100)
    state = pruneArchived(state, new Set(['A']), 150)
    assert.deepEqual(
      state.restore.map((entry) => entry.id),
      ['B'],
    )
    assert.deepEqual(ids(computeBaseCells(state)), [null, 'B'])
    state = reconcile(state, ['X'], 200, new Set(['A']))
    assert.deepEqual(ids(computeRenderCells(state)), ['X', 'B'])
    state = reconcile(state, [], 300, new Set(['A']))
    assert.deepEqual(ids(computeRenderCells(state)), [null, 'B'])
  })

  it('evicts an archived pending Session from cells and order and seats the next waiting pending', () => {
    let state = reconcile(createReviewState(2, [cell('A'), cell('B')]), ['X', 'Y', 'Z'], 10)
    assert.deepEqual(ids(computeRenderCells(state)), ['Z', 'Y'])
    // Even if statusMap still reports Y pending, filtering archived evicts Y and seats X.
    state = reconcile(state, ['X', 'Y', 'Z'], 20, new Set(['Y']))
    assert.deepEqual(ids(computeRenderCells(state)), ['Z', 'X'])
    assert.deepEqual(state.order, ['X', 'Z'])
  })

  it('prunes restore without disturbing healthy full seats when only a restore entry is archived', () => {
    const full = reconcile(createReviewState(2, [cell('A'), cell('B')]), ['X', 'Y', 'Z'], 10)
    assert.deepEqual(ids(computeRenderCells(full)), ['Z', 'Y'])
    const pruned = pruneArchived(full, new Set(['A']), 20)
    assert.deepEqual(ids(computeRenderCells(pruned)), ['Z', 'Y'])
    assert.deepEqual(
      pruned.restore.map((entry) => entry.id),
      ['B'],
    )
    assert.deepEqual(pruned.order, ['X', 'Y', 'Z'])
  })

  it('drops Sessions missing from the ready catalog while preserving id-less workspace cells', () => {
    const wsCell = { t: 'workspace', ws: 'w1', id: null }
    let state = createReviewState(2, [wsCell, cell('B')])
    state = touch(state, 'ws:w1', 50)
    const pruned = pruneArchived(state, { archived: new Set(), known: new Set(['A']) }, 60)
    assert.equal(pruned.cells[0]?.cell?.t, 'workspace')
    assert.equal(pruned.lastTouched['ws:w1'], 50)
    assert.deepEqual(ids(computeRenderCells(pruned)), [null, null])
    assert.equal(pruned.cells[1], null)
  })

  it('preserves workspace scope in baseCells while vacating the review seat when its Session archives', () => {
    const wsCell = { t: 'workspace', ws: 'w1', id: 'A' }
    const state = createReviewState(2, [wsCell, cell('B')])
    const pruned = pruneArchived(state, new Set(['A']), 100)
    assert.equal(pruned.cells[0], null)
    assert.deepEqual(computeBaseCells(pruned)[0], { t: 'workspace', ws: 'w1', id: null })
    assert.deepEqual(ids(computeRenderCells(pruned)), [null, 'B'])
  })

  it('returns the same state reference when no Session is archived or unknown', () => {
    const state = fourCells()
    const next = pruneArchived(
      state,
      { archived: new Set(['Z']), known: new Set(['A', 'B', 'C', 'D']) },
      50,
    )
    assert.equal(next, state)
  })
})

describe('canCommitChatCreation', () => {
  it('permits committing only in display mode on the matching generation', () => {
    assert.equal(canCommitChatCreation(1, 1, 'display'), true)
    assert.equal(canCommitChatCreation(1, 1, 'review'), false)
    assert.equal(canCommitChatCreation(1, 2, 'display'), false)
    assert.equal(canCommitChatCreation(1, 2, 'review'), false)
  })
})

describe('canMutateLayout', () => {
  it('blocks layout mutation and refit while in review mode', () => {
    assert.equal(canMutateLayout('display'), true)
    assert.equal(canMutateLayout('review'), false)
  })
})
