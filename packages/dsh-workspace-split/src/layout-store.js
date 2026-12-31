/**
 * Layout persistence, validation, and per-instance reactive stores for grid
 * geometry, cell limits, and display/review mode.
 *
 * Geometry, limits, and mode live above the split panel because the sidebar
 * control and Settings row stay mounted even when the split panel is closed.
 * Encapsulating their snapshots and listener sets per plugin instance prevents
 * HMR reactivations or concurrent roots from leaking subscribers or sharing
 * stale in-memory state.
 */

import { browserStorage } from './draft-store.js'
import { canMutateLayout } from './review-queue.js'

// One screen holds ten cells at most by default. Six fit comfortably; each
// extra tile retains another live Session, so seven to ten ask for a
// confirmation first, and going past ten requires raising the limit in
// Settings (General -> Split grid). DSH does not hand plugin config to the
// browser half, so the limit lives in localStorage instead of cordis.patch.yml.
export const DEFAULT_MAX_CELLS = 10
export const DEFAULT_CONFIRM_CELLS = 6
/** Largest row count the picker offers. */
export const PICKER_MAX_ROWS = 5
/** Largest column count the picker offers. */
export const PICKER_MAX_COLS = 6
export const LIMIT_MAX = PICKER_MAX_ROWS * PICKER_MAX_COLS

export const LS_KEY = 'dsws-layout'
export const LIMITS_KEY = 'dsws-limits'

/** Coerce a persisted span to a positive integer, falling back when invalid. */
export function toSpan(value, fallback) {
  const n = Number(value)
  return Number.isInteger(n) && n >= 1 ? n : fallback
}

/** Read geometry from a saved layout, migrating the old square `gridSize` shape. */
export function savedGeometry(saved) {
  if (Number.isInteger(saved?.rows) && Number.isInteger(saved?.cols)) {
    return { rows: toSpan(saved.rows, 2), cols: toSpan(saved.cols, 2) }
  }
  const n = Math.min(toSpan(saved?.gridSize, 2), PICKER_MAX_COLS)
  return { rows: n, cols: n }
}

/** Shrink a geometry until rows x cols fits `maxCells`, staying as square as possible. */
export function fitGeometry(rows, cols, maxCells) {
  let r = Math.min(toSpan(rows, 1), PICKER_MAX_ROWS)
  let c = Math.min(toSpan(cols, 1), PICKER_MAX_COLS)
  while (r * c > maxCells) {
    if (r >= c && r > 1) r -= 1
    else if (c > 1) c -= 1
    else break
  }
  return { rows: r, cols: c }
}

/** Coerce a limit to a positive integer, capped to the picker's range. */
export function clampLimit(value, fallback) {
  const n = Number(value)
  if (!Number.isInteger(n) || n < 1) return fallback
  return Math.min(n, LIMIT_MAX)
}

/** Normalize one `{ maxCells, confirmOverCells }` pair; confirm never exceeds max. */
export function normalizeLimits(value) {
  const maxCells = clampLimit(value?.maxCells, DEFAULT_MAX_CELLS)
  return {
    maxCells,
    confirmOverCells: Math.min(
      clampLimit(value?.confirmOverCells, DEFAULT_CONFIRM_CELLS),
      maxCells,
    ),
  }
}

/**
 * One cell holds either a pinned Session or a Workspace scope that still shows
 * exactly one Session. Client shapes:
 * `{ t: 'session', id }` and `{ t: 'workspace', ws, id }`.
 * Layouts saved before workspace scoping stored a bare Session id, so plain
 * strings normalize to the Session shape.
 * @param value - stored cell value.
 * @returns the normalized cell, or null for an empty cell.
 */
export function normalizeCell(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return { t: 'session', id: value }
  if (typeof value !== 'object') return null
  if (value.t === 'session' && typeof value.id === 'string') return { t: 'session', id: value.id }
  if (value.t === 'workspace' && typeof value.ws === 'string') {
    return { t: 'workspace', ws: value.ws, id: typeof value.id === 'string' ? value.id : null }
  }
  return null
}

/** Whether a keydown is the panel-scoped Ctrl+Shift+M mode toggle. */
export function isModeToggleKey(event) {
  if (event.defaultPrevented || event.repeat || event.isComposing) return false
  if (!event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return false
  return event.key === 'M' || event.key === 'm'
}

/** Read and parse the saved layout blob from `storage`, returning null on absence/error. */
export function loadLayoutFrom(storage) {
  try {
    const raw = storage?.getItem?.(LS_KEY)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

/** Persist the layout blob to `storage`, swallowing storage errors. */
export function saveLayoutTo(storage, next) {
  try {
    storage?.setItem?.(LS_KEY, JSON.stringify(next))
  } catch {}
}

/** Read and normalize saved limits from `storage`. */
export function loadLimitsFrom(storage) {
  try {
    const raw = storage?.getItem?.(LIMITS_KEY)
    return normalizeLimits(raw ? JSON.parse(raw) : null)
  } catch {
    return normalizeLimits(null)
  }
}

function notifyAll(listeners) {
  for (const listener of [...listeners]) listener()
}

function addSubscriber(listeners, listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/**
 * Create an isolated layout/limits/mode store for one plugin instance.
 * @param options - injectable storage (defaults to `browserStorage()`).
 * @returns store methods plus `dispose()` and `listenerCounts()`.
 */
export function createLayoutStore({ storage = browserStorage() } = {}) {
  const loadLayout = () => loadLayoutFrom(storage)
  const saveLayout = (next) => saveLayoutTo(storage, next)

  let limitsSnapshot = loadLimitsFrom(storage)
  const limitListeners = new Set()

  let geometrySnapshot = null
  const geometryListeners = new Set()

  let modeSnapshot = null
  const modeListeners = new Set()

  const getMode = () => {
    if (modeSnapshot === null) {
      modeSnapshot = loadLayout()?.mode === 'review' ? 'review' : 'display'
    }
    return modeSnapshot
  }

  const getLimits = () => limitsSnapshot

  const getGeometry = () => {
    if (geometrySnapshot === null) {
      const start = savedGeometry(loadLayout())
      geometrySnapshot = canMutateLayout(getMode())
        ? fitGeometry(start.rows, start.cols, limitsSnapshot.maxCells)
        : start
    }
    return geometrySnapshot
  }

  const refitGeometry = () => {
    // Review mode freezes the display layout: lowering maxCells in Settings while
    // reviewing must not shrink or overwrite the locked grid; exiting review mode
    // calls refitGeometry() so any lower cap settles cleanly then.
    if (!canMutateLayout(getMode())) return
    const prev = getGeometry()
    const fitted = fitGeometry(prev.rows, prev.cols, limitsSnapshot.maxCells)
    if (fitted.rows === prev.rows && fitted.cols === prev.cols) return
    geometrySnapshot = fitted
    notifyAll(geometryListeners)
  }

  const updateGeometry = (nextRows, nextCols) => {
    // Review mode locks the saved display layout; reject geometry writes here as
    // well as at the picker UI so no caller can reshape or persist while locked.
    if (!canMutateLayout(getMode())) return
    const next = fitGeometry(nextRows, nextCols, limitsSnapshot.maxCells)
    const prev = getGeometry()
    if (next.rows === prev.rows && next.cols === prev.cols) return
    geometrySnapshot = next
    // Persist immediately: the picker works with the split view closed, where the
    // panel's own persistence effect is not mounted.
    const saved = loadLayout() ?? {}
    saveLayout({ ...saved, rows: next.rows, cols: next.cols })
    notifyAll(geometryListeners)
  }

  const updateLimits = (patch) => {
    limitsSnapshot = normalizeLimits({ ...limitsSnapshot, ...patch })
    try {
      storage?.setItem?.(LIMITS_KEY, JSON.stringify(limitsSnapshot))
    } catch {}
    refitGeometry()
    notifyAll(limitListeners)
  }

  const updateMode = (next) => {
    const normalized = next === 'review' ? 'review' : 'display'
    if (normalized === getMode()) return
    modeSnapshot = normalized
    const saved = loadLayout() ?? {}
    if (normalized === 'display') {
      // Re-apply any maxCells cap lowered during review mode once unlocked.
      refitGeometry()
      const geo = getGeometry()
      saveLayout({ ...saved, rows: geo.rows, cols: geo.cols, mode: normalized })
    } else {
      saveLayout({ ...saved, mode: normalized })
    }
    notifyAll(modeListeners)
  }

  const persistSplitOpen = (inSplit) => {
    const cur = loadLayout() ?? {}
    const start = savedGeometry(cur)
    const geo = canMutateLayout(getMode())
      ? fitGeometry(start.rows, start.cols, getLimits().maxCells)
      : start
    saveLayout({ ...cur, rows: geo.rows, cols: geo.cols, inSplit })
  }

  const dispose = () => {
    limitListeners.clear()
    geometryListeners.clear()
    modeListeners.clear()
  }

  return {
    loadLayout,
    saveLayout,
    getLimits,
    subscribeLimits: (listener) => addSubscriber(limitListeners, listener),
    updateLimits,
    getGeometry,
    subscribeGeometry: (listener) => addSubscriber(geometryListeners, listener),
    updateGeometry,
    refitGeometry,
    getMode,
    subscribeMode: (listener) => addSubscriber(modeListeners, listener),
    updateMode,
    persistSplitOpen,
    dispose,
    listenerCounts: () => ({
      limits: limitListeners.size,
      geometry: geometryListeners.size,
      mode: modeListeners.size,
    }),
  }
}
