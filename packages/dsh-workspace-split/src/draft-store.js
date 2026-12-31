/**
 * Per-Session composer draft persistence.
 *
 * A split cell keeps its typed text in React state. That state dies with a
 * renderer reload, and a tile that is rebound to another Session reuses the
 * same component, so the old bar carried one Session's text into the next. The
 * fix is to persist the text under a per-Session key and seed the cell from it
 * on mount: same Session -> restored text, other Session -> its own or empty.
 *
 * Storage is injected rather than read from `window` so the rules are testable
 * without a browser and so a storage that throws (private mode, quota, a
 * disabled origin) degrades to "no draft" instead of crashing render. Every
 * entry point therefore swallows its own failure and returns a safe value.
 *
 * Keys are `dsws.draft.<sessionId>`. An empty (or whitespace-only) draft deletes
 * the key, so a cleared composer leaves no garbage behind.
 */

const PREFIX = 'dsws.draft.'

/**
 * Storage key for one Session, or null when there is no addressable Session.
 * @param sessionId - Session identity, or a value that is not one yet.
 * @returns the localStorage key, or null.
 */
export function draftKey(sessionId) {
  if (sessionId === undefined || sessionId === null || sessionId === '') return null
  return `${PREFIX}${sessionId}`
}

/**
 * Read the saved draft for one Session.
 * @param storage - object with `getItem` (usually localStorage), may be null.
 * @param sessionId - Session identity.
 * @returns the saved text, or '' when absent/unreadable/throwing.
 */
export function loadDraft(storage, sessionId) {
  const key = draftKey(sessionId)
  if (key === null || typeof storage?.getItem !== 'function') return ''
  try {
    const value = storage.getItem(key)
    return typeof value === 'string' ? value : ''
  } catch {
    return ''
  }
}

/**
 * Persist one Session's draft. Empty or whitespace-only text removes the key so
 * a sent (or cleared) composer leaves nothing behind.
 * @param storage - object with `setItem` / `removeItem`, may be null.
 * @param sessionId - Session identity.
 * @param text - the current draft.
 * @returns whether the write (or removal) was attempted without throwing.
 */
export function saveDraft(storage, sessionId, text) {
  const key = draftKey(sessionId)
  if (key === null || !storage || typeof text !== 'string') return false
  try {
    if (text.trim() === '') {
      if (typeof storage.removeItem === 'function') storage.removeItem(key)
      return true
    }
    if (typeof storage.setItem !== 'function') return false
    storage.setItem(key, text)
    return true
  } catch {
    return false
  }
}

/**
 * Remove one Session's saved draft outright.
 * @param storage - object with `removeItem`, may be null.
 * @param sessionId - Session identity.
 * @returns whether the removal was attempted without throwing.
 */
export function clearDraft(storage, sessionId) {
  const key = draftKey(sessionId)
  if (key === null || typeof storage?.removeItem !== 'function') return false
  try {
    storage.removeItem(key)
    return true
  } catch {
    return false
  }
}

/**
 * Resolve the browser's localStorage without letting a SecurityError escape.
 * Returns undefined outside a browser (e.g. the unit-test runner) or when the
 * origin denies storage access.
 */
export function browserStorage() {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage
  } catch {
    return undefined
  }
}

function validSessionId(sessionId) {
  return typeof sessionId === 'string' && sessionId !== '' ? sessionId : null
}

function shouldPruneDraftId(id, archived, known) {
  if (typeof archived?.has === 'function' && archived.has(id)) return true
  if (typeof known?.has === 'function' && !known.has(id)) return true
  return false
}

/**
 * Create an isolated in-tab revision and pub/sub registry keyed by Session id.
 *
 * Each plugin activation owns its own store so concurrent instances and HMR
 * reactivations cannot cross-notify sibling tiles or leak subscribers across
 * lifecycles. A per-store monotonic sequence guarantees revisions never collide
 * even after pruned Session entries are recreated.
 */
export function createDraftSyncStore() {
  let revSeq = 0
  const revisions = new Map()
  const pendingInTab = new Map()
  const subscribers = new Map()

  const nextRev = () => {
    revSeq += 1
    return revSeq
  }

  const emitDraft = (id, text, rev) => {
    const set = subscribers.get(id)
    if (set === undefined) return
    for (const listener of [...set]) listener({ text, rev })
  }

  const draftRevision = (sessionId) => {
    const id = validSessionId(sessionId)
    return id === null ? 0 : (revisions.get(id) ?? 0)
  }

  const captureDraftRevision = (sessionId) => {
    const id = validSessionId(sessionId)
    if (id === null) return 0
    const existing = revisions.get(id)
    if (existing !== undefined) return existing
    const rev = nextRev()
    revisions.set(id, rev)
    return rev
  }

  const subscribeDraft = (sessionId, listener) => {
    const id = validSessionId(sessionId)
    if (id === null || typeof listener !== 'function') return () => {}
    let set = subscribers.get(id)
    if (set === undefined) {
      set = new Set()
      subscribers.set(id, set)
    }
    set.add(listener)
    return () => {
      set.delete(listener)
      if (set.size === 0) subscribers.delete(id)
    }
  }

  const notifyDraft = (sessionId, text) => {
    const id = validSessionId(sessionId)
    if (id === null || typeof text !== 'string') return 0
    const rev = nextRev()
    revisions.set(id, rev)
    pendingInTab.set(id, { text, rev })
    emitDraft(id, text, rev)
    return rev
  }

  const readLiveDraft = (storage, sessionId) => {
    const id = validSessionId(sessionId)
    if (id === null) return ''
    const live = pendingInTab.get(id)
    if (live !== undefined) return live.text
    return loadDraft(storage, id)
  }

  const saveDraftIfCurrent = (storage, sessionId, text, rev) => {
    const id = validSessionId(sessionId)
    if (id === null) return false
    if (rev !== undefined && draftRevision(id) !== rev) return false
    const ok = saveDraft(storage, id, text)
    if (ok && pendingInTab.get(id)?.rev === rev) pendingInTab.delete(id)
    return ok
  }

  const clearDraftIfRevision = (storage, sessionId, expectedRev) => {
    const id = validSessionId(sessionId)
    if (id === null) return false
    if (!(expectedRev > 0) || revisions.get(id) !== expectedRev) return false
    const rev = nextRev()
    revisions.set(id, rev)
    pendingInTab.delete(id)
    clearDraft(storage, id)
    emitDraft(id, '', rev)
    return true
  }

  const pruneDraftSync = (archived, known) => {
    const keys = new Set([...revisions.keys(), ...pendingInTab.keys()])
    for (const id of keys) {
      if (!shouldPruneDraftId(id, archived, known)) continue
      revisions.delete(id)
      pendingInTab.delete(id)
    }
  }

  const resetDraftSync = (sessionId) => {
    const id = validSessionId(sessionId)
    if (id === null) {
      revisions.clear()
      pendingInTab.clear()
      return
    }
    revisions.delete(id)
    pendingInTab.delete(id)
  }

  const dispose = () => {
    revisions.clear()
    pendingInTab.clear()
    subscribers.clear()
  }

  const subscriberCount = () => {
    let total = 0
    for (const set of subscribers.values()) total += set.size
    return total
  }

  return {
    draftRevision,
    captureDraftRevision,
    subscribeDraft,
    notifyDraft,
    readLiveDraft,
    saveDraftIfCurrent,
    clearDraftIfRevision,
    pruneDraftSync,
    resetDraftSync,
    dispose,
    subscriberCount,
  }
}

const defaultDraftSync = createDraftSyncStore()

/** Current monotonic in-tab draft revision for one Session (0 before any edit). */
export function draftRevision(sessionId) {
  return defaultDraftSync.draftRevision(sessionId)
}

/**
 * Capture a positive revision token for `sessionId` before an async send or
 * push. When a draft was loaded from storage without in-tab edits yet, mint a
 * fresh positive revision so a later `pruneDraftSync` cannot collide with `0`.
 */
export function captureDraftRevision(sessionId) {
  return defaultDraftSync.captureDraftRevision(sessionId)
}

/**
 * Subscribe to in-tab draft updates for one Session.
 * @param sessionId - Session identity.
 * @param listener - invoked with `{ text, rev }` whenever the draft changes.
 * @returns unsubscribe callback.
 */
export function subscribeDraft(sessionId, listener) {
  return defaultDraftSync.subscribeDraft(sessionId, listener)
}

/**
 * Publish a new in-tab draft text for `sessionId`, bumping its revision and
 * notifying any sibling tiles bound to the same Session.
 * @returns the new revision number (or 0 for an invalid id).
 */
export function notifyDraft(sessionId, text) {
  return defaultDraftSync.notifyDraft(sessionId, text)
}

/**
 * Read the latest draft for `sessionId`, preferring an unflushed in-tab edit
 * from a sibling tile over a lagging `localStorage` copy.
 */
export function readLiveDraft(storage, sessionId) {
  return defaultDraftSync.readLiveDraft(storage, sessionId)
}

/**
 * Persist a draft only if `rev` is still the latest in-tab revision, preventing
 * an older debounced timer or unmounting tile from overwriting newer text.
 * Keeps `pendingInTab` when persistence fails so a remount still reads the
 * latest in-memory draft instead of falling back to stale storage.
 */
export function saveDraftIfCurrent(storage, sessionId, text, rev) {
  return defaultDraftSync.saveDraftIfCurrent(storage, sessionId, text, rev)
}

/**
 * Clear a Session's persisted and live draft only when its revision still
 * matches `expectedRev` (the revision captured when a send started).
 * @returns true when the draft was cleared, false when a newer revision won.
 */
export function clearDraftIfRevision(storage, sessionId, expectedRev) {
  return defaultDraftSync.clearDraftIfRevision(storage, sessionId, expectedRev)
}

/**
 * Reclaim in-tab revision and pending-draft entries for archived or removed
 * Sessions. Because `revSeq` stays globally monotonic, pruning never causes a
 * future revision collision.
 */
export function pruneDraftSync(archived, known) {
  return defaultDraftSync.pruneDraftSync(archived, known)
}

/** Reset in-tab sync state for one Session (or all Sessions when omitted). */
export function resetDraftSync(sessionId) {
  return defaultDraftSync.resetDraftSync(sessionId)
}
