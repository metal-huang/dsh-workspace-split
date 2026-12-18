/**
 * Seat planner for review mode.
 *
 * Display mode shows a saved grid; review mode must surface every Session that
 * is waiting on the reader (approval / question / plan-review) without touching
 * that saved grid. So this module keeps its own short-lived occupancy:
 *
 *   - `baseCells` is a frozen snapshot of the display grid taken when review
 *     mode is entered. It is never mutated, so leaving review mode restores the
 *     reader's layout exactly.
 *   - `cells` is the review occupancy: a pending Session, a display Session that
 *     was pushed back in as filler, or null.
 *   - `restore` remembers display Sessions evicted by an incoming pending one,
 *     in eviction order, so they come back when a seat frees.
 *   - `lastTouched` is the LRU clock: activating or operating a seat bumps it.
 *
 * Everything here is pure and React-free so the queue rules can be tested
 * directly; the client owns the store and React state.
 */

/** The display-grid snapshot padded to `capacity` slots. */
function padCells(list, capacity) {
  return Array.from({ length: capacity }, (_, i) => list?.[i] ?? null)
}

/**
 * Stable LRU key for one cell.
 *
 * A cell with an `id` keys by that Session id. A Workspace cell that has no
 * Session yet has no id, so keying by id would collapse every such cell onto
 * `undefined` — all stuck at stamp 0 and thus evicted first forever. Give those
 * a synthetic key from the Workspace, or from the slot index as a last resort,
 * so they take part in LRU like any other cell.
 * @param cell - display or pending cell (`{id}` or `{t:'workspace', ws}`).
 * @param index - slot index, used only for the id-less fallback.
 * @returns a stable key, or null for an empty slot.
 */
export function slotKeyOf(cell, index) {
  if (cell === null || cell === undefined) return null
  if (cell.id !== null && cell.id !== undefined) return cell.id
  if (cell.t === 'workspace' && cell.ws !== undefined && cell.ws !== null) return `ws:${cell.ws}`
  return `slot:${index ?? 0}`
}

/** The LRU key of one non-empty review entry. */
function entryKey(entry, index) {
  return slotKeyOf(entry.cell, index)
}

/** Per-slot review entry: `{ kind: 'display', cell }` or `{ kind: 'pending', cell }`. */
function isPending(entry) {
  return entry?.kind === 'pending'
}

/** Insertion order without duplicates, so a repeated left-pending id seats once. */
function dedupe(list) {
  const seen = new Set()
  const out = []
  for (const id of list ?? []) {
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/**
 * Merge the live pending set into the remembered entry order.
 *
 * Sessions keep the position they first entered at; anything newly pending is
 * appended, so a Session that finishes and later goes pending again re-queues at
 * the tail instead of jumping ahead.
 */
function mergeOrder(order, pending) {
  const current = new Set(pending)
  const next = order.filter((id) => current.has(id))
  for (const id of pending) {
    if (!next.includes(id)) next.push(id)
  }
  return next
}

/** Release any pending seat whose Session is no longer pending. */
function releaseFinished(cells, current) {
  for (let i = 0; i < cells.length; i += 1) {
    const entry = cells[i]
    if (isPending(entry) && !current.has(entry.cell.id)) cells[i] = null
  }
  return cells
}

/**
 * Session ids that occupy any slot, pending or display.
 *
 * A Session already shown by a display cell must not be seated a second time as
 * pending: the existing cell is that Session's seat, and its CellView already
 * renders the pending card. So duplicate detection spans both kinds.
 */
function occupiedIds(cells) {
  const ids = new Set()
  for (const entry of cells) {
    const id = entry?.cell?.id
    if (id !== null && id !== undefined) ids.add(id)
  }
  return ids
}

/** Lowest empty slot, or -1 when the grid is full. */
function emptySlot(cells) {
  for (let i = 0; i < cells.length; i += 1) {
    if (cells[i] === null) return i
  }
  return -1
}

/**
 * Least-recently-touched slot of one kind; ties go to the lowest index so the
 * choice stays deterministic and matches the left-to-right fill order.
 * @param accept - optional predicate to restrict the candidates.
 */
function lruIndex(cells, lastTouched, kind, accept) {
  let best = -1
  let bestAt = Infinity
  for (let i = 0; i < cells.length; i += 1) {
    const entry = cells[i]
    if (!entry || entry.kind !== kind) continue
    if (accept !== undefined && !accept(entry)) continue
    const at = lastTouched[entryKey(entry, i)] ?? 0
    if (at < bestAt) {
      bestAt = at
      best = i
    }
  }
  return best
}

/**
 * Free a seat for a new pending Session.
 *
 * Type priority: a plain display Session is pushed out before any Session that
 * is itself pending. Two different cells can hold the same pending Session — a
 * display cell showing it, or a pending seat — and evicting either just hides a
 * card that is genuinely pending, so only the last resort does so (over capacity).
 * Among a kind, the least-recently-touched seat goes. A displaced display Session
 * is remembered for restore; a displaced pending one stays in `order`.
 * @returns the freed slot index, or -1 when nothing can be displaced.
 */
function evictForNew(draft) {
  const plainDisplay = lruIndex(
    draft.cells,
    draft.lastTouched,
    'display',
    (entry) => !draft.current.has(entry.cell.id),
  )
  if (plainDisplay >= 0) {
    draft.restore.push(draft.cells[plainDisplay].cell)
    draft.cells[plainDisplay] = null
    return plainDisplay
  }
  const pendingDisplay = lruIndex(draft.cells, draft.lastTouched, 'display', (entry) =>
    draft.current.has(entry.cell.id),
  )
  if (pendingDisplay >= 0) {
    draft.restore.push(draft.cells[pendingDisplay].cell)
    draft.cells[pendingDisplay] = null
    return pendingDisplay
  }
  const pendingSeat = lruIndex(draft.cells, draft.lastTouched, 'pending')
  if (pendingSeat < 0) return -1
  draft.deferred.push(draft.cells[pendingSeat].cell.id)
  draft.cells[pendingSeat] = null
  return pendingSeat
}

/** Seat one pending Session: empty slot first, else evict, else defer. */
function seatOne(draft, id) {
  let slot = emptySlot(draft.cells)
  if (slot < 0) slot = evictForNew(draft)
  if (slot < 0) {
    draft.deferred.push(id)
    return
  }
  draft.cells[slot] = { kind: 'pending', cell: { t: 'session', id } }
  draft.lastTouched[id] = draft.at
}

/** Take the earliest restore entry whose Session is not already seated. */
function takeRestore(draft) {
  const taken = occupiedIds(draft.cells)
  const index = draft.restore.findIndex((cell) => {
    const id = cell?.id
    return id === null || id === undefined || !taken.has(id)
  })
  if (index < 0) return null
  return draft.restore.splice(index, 1)[0]
}

/**
 * Give back freed seats to the restore queue, earliest-first.
 *
 * Pending-waiting Sessions were seated before this runs, so this only fills what
 * is still empty: the reader's pushed-out display Sessions return in the order
 * they left.
 */
function refillFromRestore(draft) {
  for (let i = 0; i < draft.cells.length; i += 1) {
    if (draft.cells[i] !== null) continue
    const cell = takeRestore(draft)
    if (cell === null) return
    draft.cells[i] = { kind: 'display', cell }
  }
}

/**
 * Create review occupancy from the display grid captured on entry.
 * @param capacity - number of visible slots.
 * @param baseCells - display cells snapshot (objects with `id`, or null).
 * @returns a fresh review state.
 */
export function createReviewState(capacity, baseCells) {
  const size = Math.max(0, Math.floor(Number(capacity) || 0))
  const base = padCells(baseCells, size)
  const lastTouched = {}
  for (let i = 0; i < base.length; i += 1) {
    const key = slotKeyOf(base[i], i)
    if (key !== null) lastTouched[key] = 0
  }
  return {
    capacity: size,
    baseCells: base,
    cells: base.map((cell) => (cell ? { kind: 'display', cell } : null)),
    order: [],
    restore: [],
    lastTouched,
  }
}

/** Whether `id` is present in a Set-like collection. */
function hasId(set, id) {
  if (id === null || id === undefined) return false
  return typeof set?.has === 'function' && set.has(String(id))
}

/** Normalize an optional archive/catalog filter into `{ archived, known }`. */
function normalizeFilter(filter) {
  if (filter === null || filter === undefined) return { archived: null, known: null }
  if (typeof filter.has === 'function') return { archived: filter, known: null }
  return { archived: filter.archived ?? null, known: filter.known ?? null }
}

/** Whether a Session id is excluded by the archive set or a ready catalog set. */
function isDroppedId(id, filter) {
  if (id === null || id === undefined) return false
  if (hasId(filter.archived, id)) return true
  if (typeof filter.known?.has === 'function') return !filter.known.has(String(id))
  return false
}

/** Clear a dropped Session id from one display snapshot cell, keeping workspace scope. */
function cleanBaseCell(cell, filter, dropped) {
  if (cell === null || cell === undefined) return null
  if (!isDroppedId(cell.id, filter)) return cell
  dropped.add(String(cell.id))
  return cell.t === 'workspace' ? { ...cell, id: null } : null
}

/** Vacate any review slot whose Session was archived or dropped from the catalog. */
function stripEntries(entries, filter, dropped) {
  return entries.map((entry) => {
    if (entry === null || !isDroppedId(entry.cell?.id, filter)) return entry
    dropped.add(String(entry.cell.id))
    return null
  })
}

/** Drop archived or unknown Sessions from the restore queue. */
function stripRestore(restore, filter, dropped) {
  const out = []
  for (const cell of restore) {
    if (isDroppedId(cell?.id, filter)) {
      dropped.add(String(cell.id))
      continue
    }
    out.push(cell)
  }
  return out
}

/** Drop archived or unknown Session ids from the pending order queue. */
function stripOrder(order, filter, dropped) {
  const out = []
  for (const id of order) {
    if (isDroppedId(id, filter)) {
      dropped.add(String(id))
      continue
    }
    out.push(id)
  }
  return out
}

/** Strip dropped Sessions from every review collection without backfilling yet. */
function stripDropped(state, filter) {
  if (filter.archived === null && filter.known === null) return { state, changed: false }
  const dropped = new Set()
  const baseCells = state.baseCells.map((cell) => cleanBaseCell(cell, filter, dropped))
  const cells = stripEntries(state.cells, filter, dropped)
  const restore = stripRestore(state.restore, filter, dropped)
  const order = stripOrder(state.order, filter, dropped)
  if (dropped.size === 0) return { state, changed: false }
  const lastTouched = { ...state.lastTouched }
  for (const id of dropped) delete lastTouched[id]
  return {
    state: { ...state, baseCells, cells, order, restore, lastTouched },
    changed: true,
  }
}

/** Seat waiting pending Sessions into already-empty slots only (never evicts). */
function fillEmptyPending(draft, order) {
  const occupied = occupiedIds(draft.cells)
  for (const id of order) {
    if (occupied.has(id)) continue
    const slot = emptySlot(draft.cells)
    if (slot < 0) return
    draft.cells[slot] = { kind: 'pending', cell: { t: 'session', id } }
    draft.lastTouched[id] = draft.at
    occupied.add(id)
  }
}

/**
 * Reconcile review occupancy with the live pending set.
 * @param state - current review state.
 * @param pendingList - currently pending Session ids (a repeated id is ignored).
 * @param now - clock for LRU stamps; pass a test value for determinism.
 * @param filter - optional archived Set or `{ archived, known }` filter.
 * @returns a new state; the input is never mutated.
 */
export function reconcile(state, pendingList, now, filter) {
  const at = Number.isFinite(now) ? now : 0
  const normalized = normalizeFilter(filter)
  const clean = stripDropped(state, normalized).state
  const pending = dedupe(pendingList).filter((id) => !isDroppedId(id, normalized))
  const current = new Set(pending)
  const order = mergeOrder(clean.order, pending)
  const draft = {
    cells: releaseFinished(clean.cells.slice(), current),
    restore: clean.restore.slice(),
    lastTouched: { ...clean.lastTouched },
    current,
    at,
    deferred: [],
  }
  const occupied = occupiedIds(draft.cells)
  const waiting = order.filter((id) => !occupied.has(id))
  for (const id of waiting) seatOne(draft, id)
  refillFromRestore(draft)
  return {
    capacity: clean.capacity,
    baseCells: clean.baseCells,
    cells: draft.cells,
    order,
    restore: draft.restore,
    lastTouched: draft.lastTouched,
  }
}

/**
 * Evict archived or unknown Sessions from review state and backfill empty seats.
 *
 * Removes matching Sessions from `cells`, `restore`, `order`, `baseCells`, and
 * `lastTouched`. Vacated seats are filled by waiting pending Sessions first and
 * then by `restore`, without displacing healthy occupied seats.
 * @param state - current review state.
 * @param filter - archived Set or `{ archived, known }`.
 * @param now - clock for LRU stamps of newly seated waiting pending Sessions.
 * @returns a new state, or the input state when nothing was evicted.
 */
export function pruneArchived(state, filter, now) {
  const normalized = normalizeFilter(filter)
  const stripped = stripDropped(state, normalized)
  if (!stripped.changed) return state
  const next = stripped.state
  const at = Number.isFinite(now) ? now : 0
  const draft = {
    cells: next.cells.slice(),
    restore: next.restore.slice(),
    lastTouched: { ...next.lastTouched },
    at,
  }
  fillEmptyPending(draft, next.order)
  refillFromRestore(draft)
  return {
    ...next,
    cells: draft.cells,
    restore: draft.restore,
    lastTouched: draft.lastTouched,
  }
}

/**
 * Whether an in-flight chat creation may commit its result onto a display tile.
 *
 * Entering review mode locks the display layout and supersedes in-flight
 * creations; a request started in display mode that resolves afterwards must
 * never mutate or persist `cells`.
 * @param generation - token minted when the request started.
 * @param currentGeneration - tile's current generation token.
 * @param mode - live mode (`'display'` or `'review'`).
 * @returns true only when still in display mode on the same generation.
 */
export function canCommitChatCreation(generation, currentGeneration, mode) {
  return mode !== 'review' && currentGeneration === generation
}

/**
 * Whether display layout geometry or persistence may be mutated in `mode`.
 *
 * Review mode freezes the saved display layout so grid picker actions, gutter
 * drags, Settings `maxCells` changes, and toggle writes never shrink or
 * overwrite it while locked.
 * @param mode - live mode (`'display'` or `'review'`).
 * @returns true only outside review mode.
 */
export function canMutateLayout(mode) {
  return mode !== 'review'
}

/**
 * Bump one cell's LRU clock (activation / interaction).
 * @param key - `slotKeyOf(cell, index)`; also accepts a bare Session id.
 */
export function touch(state, key, now) {
  if (key === null || key === undefined) return state
  const at = Number.isFinite(now) ? now : Date.now()
  if (state.lastTouched[key] === at) return state
  return { ...state, lastTouched: { ...state.lastTouched, [key]: at } }
}

/**
 * Resize review occupancy to a new slot count.
 *
 * The grid can be reshaped while review mode is open. Slots that fit are kept
 * (so a still-pending or restored Session keeps its seat), newly exposed slots
 * come from the current display snapshot, and any pending that no longer fits
 * simply stays in `order` — reconcile re-queues it when a seat frees. Base cells
 * beyond the new size are dropped from the frozen snapshot; growing again passes
 * a fresh display snapshot, so nothing saved is lost.
 * @param state - current review state.
 * @param capacity - new slot count (`rows * cols`).
 * @param baseCells - current display cells (defaults to the frozen snapshot).
 * @returns the same state when the size is unchanged, else a resized copy.
 */
export function resize(state, capacity, baseCells) {
  const size = Math.max(0, Math.floor(Number(capacity) || 0))
  if (size === state.capacity) return state
  const base = padCells(baseCells ?? state.baseCells, size)
  const cells = base.map((cell, i) => {
    if (i < state.capacity && state.cells[i] !== undefined) return state.cells[i]
    return cell ? { kind: 'display', cell } : null
  })
  const lastTouched = { ...state.lastTouched }
  for (let i = 0; i < base.length; i += 1) {
    const key = slotKeyOf(base[i], i)
    if (key !== null && lastTouched[key] === undefined) lastTouched[key] = 0
  }
  return { ...state, capacity: size, baseCells: base, cells, lastTouched }
}

/** Cell objects to render in review mode, one per slot. */
export function computeRenderCells(state) {
  return state.cells.map((entry) => (entry === null ? null : entry.cell))
}

/** The frozen display snapshot, for restoring when review mode exits. */
export function computeBaseCells(state) {
  return state.baseCells.slice()
}
