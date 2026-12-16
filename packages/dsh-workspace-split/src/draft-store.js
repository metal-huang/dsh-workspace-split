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
