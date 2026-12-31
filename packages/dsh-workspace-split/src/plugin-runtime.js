/**
 * Per-plugin-instance runtime container and HMR-safe lifecycle helpers.
 *
 * Every `apply(ctx)` activation creates its own runtime owning layout state,
 * the serialized session-open queue, non-text draft cache, in-tab text draft
 * sync, per-tile new-chat drafts, and draft ID counters. Disposing the runtime
 * tears down all subscriptions and in-flight retainers without disturbing any
 * newer HMR activation or sibling root.
 */

import { createSessionDraftCache } from './cell-draft-cache.js'
import { createDraftIdCounters } from './composer-draft.js'
import { browserStorage, createDraftSyncStore } from './draft-store.js'
import { createLayoutStore } from './layout-store.js'
import { CellDrafts } from './new-chat.js'
import { OPEN_TIMEOUT_MS, createSessionOpenQueue } from './session-open.js'

export const SPLIT_STYLE_ID = 'dsws-split-styles'

const STYLE_REF_ATTR = 'data-dsws-style-refs'

function readStyleRefs(el) {
  const raw = el.getAttribute?.(STYLE_REF_ATTR)
  const parsed = Number.parseInt(raw ?? '', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

/**
 * Install or reference-count the plugin stylesheet so overlapping HMR
 * activations never strip the replacement instance's styles on teardown.
 * @param doc - document host (defaults to global `document`).
 * @param cssText - stylesheet contents.
 * @param styleId - DOM id for the shared `<style>` element.
 * @returns idempotent disposer that removes the element when the last owner exits.
 */
export function installRefCountedStyles(doc, cssText, styleId = SPLIT_STYLE_ID) {
  if (!doc || !doc.head) return () => {}
  let style = doc.getElementById(styleId)
  if (style === null) {
    style = doc.createElement('style')
    style.id = styleId
    style.textContent = cssText
    style.setAttribute(STYLE_REF_ATTR, '1')
    doc.head.append(style)
  } else {
    style.textContent = cssText
    style.setAttribute(STYLE_REF_ATTR, String(readStyleRefs(style) + 1))
  }

  let active = true
  return () => {
    if (!active) return
    active = false
    const current = doc.getElementById(styleId)
    if (current === null) return
    const nextRefs = readStyleRefs(current) - 1
    if (nextRefs <= 0) current.remove()
    else current.setAttribute(STYLE_REF_ATTR, String(nextRefs))
  }
}

/**
 * Create one isolated plugin runtime instance.
 * @param options - optional storage, timers, timeout, and sessionStatus store.
 * @returns runtime owning all per-instance stores and lifecycle teardown.
 */
export function createPluginRuntime({
  storage = browserStorage(),
  timers = globalThis,
  timeoutMs = OPEN_TIMEOUT_MS,
  sessionStatus = null,
} = {}) {
  const layout = createLayoutStore({ storage })
  const openQueue = createSessionOpenQueue({ timeoutMs, timers })
  const sessionDraftCache = createSessionDraftCache()
  const draftSync = createDraftSyncStore()
  const cellDrafts = new CellDrafts(storage)
  const draftIds = createDraftIdCounters()

  let inSplit = layout.loadLayout()?.inSplit ?? false
  let disposed = false
  let detachBridge = () => {}

  const isInSplit = () => inSplit

  /**
   * Bind `window.__dswsInSplit` and `window.__dswsToggle` for this instance.
   * Teardown checks function identity so an older HMR instance disposing late
   * never deletes the replacement instance's globals.
   */
  const attachWindowBridge = (hostWindow, selectPanel) => {
    detachBridge()
    if (!hostWindow) return () => {}

    const toggle = () => {
      if (disposed) return
      inSplit = !inSplit
      hostWindow.__dswsInSplit = inSplit
      try {
        selectPanel?.(inSplit ? 'split' : null)
      } catch {}
      layout.persistSplitOpen(inSplit)
    }

    hostWindow.__dswsInSplit = inSplit
    hostWindow.__dswsToggle = toggle

    let attached = true
    const detach = () => {
      if (!attached) return
      attached = false
      try {
        if (hostWindow.__dswsToggle === toggle) {
          delete hostWindow.__dswsToggle
          delete hostWindow.__dswsInSplit
        }
      } catch {}
    }
    detachBridge = detach
    return detach
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    detachBridge()
    detachBridge = () => {}
    openQueue.dispose()
    layout.dispose()
    sessionDraftCache.dispose()
    draftSync.dispose()
    cellDrafts.dispose()
    sessionStatus?.dispose?.()
  }

  return {
    layout,
    openQueue,
    sessionDraftCache,
    draftSync,
    cellDrafts,
    draftIds,
    sessionStatus,
    isInSplit,
    attachWindowBridge,
    dispose,
    isDisposed: () => disposed,
  }
}
