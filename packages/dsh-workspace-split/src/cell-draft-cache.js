/**
 * In-memory per-Session non-text draft cache for split cells.
 *
 * Plain-text drafts belong exclusively to `draft-store.js` (single source of
 * truth for persistence, in-tab sync, and main-composer mirroring). This cache
 * keeps only the in-memory state that cannot be serialized to `localStorage`:
 * staged image Files (without retaining revoked `blob:` URLs), staged uploaded
 * file receipts, interrupted uploads, and the composer expansion toggle.
 *
 * `CellSurface` keys `CellView` by `sessionId` so swapping or restoring a
 * different Session into the same slot never leaks one Session's unsent draft
 * onto another; this cache restores the non-text draft when an evicted Session
 * returns and drops it on accepted send or archive/removal.
 *
 * Each Session carries a monotonic revision (`rev`) plus pub/sub listeners so:
 * - an accepted in-flight send clears only the exact positive revision it
 *   captured (`captureRevision` + `clearIfRevision`) and never deletes newer
 *   attachments added after restore or collides with `0` after `prune()`;
 * - multiple tiles bound to the same Session stay synchronized instead of
 *   stitching a mixed draft across tiles.
 */

const UNOWNED = '__unowned__'
const EMPTY_OWNERS = Object.freeze({})

const EMPTY = Object.freeze({
  imageFiles: [],
  readyFiles: [],
  pendingFiles: [],
  expanded: false,
})

function validId(sessionId) {
  return typeof sessionId === 'string' && sessionId !== '' ? sessionId : null
}

function isPatchObject(changes) {
  return changes !== null && typeof changes === 'object'
}

/** Reference equality across two arrays' elements. */
export function sameArrayItems(a, b) {
  if (a === b) return true
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function sameReadyFile(left, right) {
  if (!left || !right) return left === right
  return left.id === right.id && left.receiptId === right.receiptId
}

/** Value equality for ready-file rows (compare by id and receiptId). */
export function sameReadyFiles(a, b) {
  if (a === b) return true
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (!sameReadyFile(a[i], b[i])) return false
  }
  return true
}

function appendUnique(base, extra) {
  const result = base.slice()
  for (const file of extra) {
    if (file && !result.includes(file)) result.push(file)
  }
  return result
}

function collectPendingFiles(pendingByOwner) {
  const all = []
  for (const list of Object.values(pendingByOwner)) {
    for (const file of list) {
      if (file && !all.includes(file)) all.push(file)
    }
  }
  return all
}

function samePendingByOwner(a, b) {
  if (a === b) return true
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!sameArrayItems(a[key], b[key])) return false
  }
  return true
}

function mergePendingByOwner(prevMap, changes) {
  if (!Array.isArray(changes.pendingFiles)) return prevMap
  const files = changes.pendingFiles.filter(Boolean)
  const owner = validId(changes.pendingOwner)
  if (owner === null) return files.length === 0 ? EMPTY_OWNERS : { [UNOWNED]: files }
  const next = { ...prevMap }
  if (files.length === 0) delete next[owner]
  else next[owner] = files
  return next
}

function syncOwnerMap(pendingOwners, id, nextOwners) {
  if (Object.keys(nextOwners).length === 0) pendingOwners.delete(id)
  else pendingOwners.set(id, nextOwners)
}

function transferUnowned(owners, owner, limit) {
  const unowned = owners?.[UNOWNED]
  if (!unowned || unowned.length === 0 || limit <= 0) return null
  const count = Math.min(unowned.length, limit)
  const claimed = unowned.slice(0, count)
  const rest = unowned.slice(count)
  const next = { ...owners, [owner]: appendUnique(owners[owner] ?? [], claimed) }
  if (rest.length === 0) delete next[UNOWNED]
  else next[UNOWNED] = rest
  return { claimed, next }
}

function detachOwner(owners, owner) {
  const owned = owners?.[owner]
  if (!owned || owned.length === 0) return null
  const next = { ...owners }
  delete next[owner]
  next[UNOWNED] = appendUnique(next[UNOWNED] ?? [], owned)
  return next
}

function isEmptyEntry(entry) {
  return (
    entry.imageFiles.length === 0 &&
    entry.readyFiles.length === 0 &&
    entry.pendingFiles.length === 0 &&
    entry.expanded !== true
  )
}

function sameEntry(a, b) {
  return (
    a.expanded === b.expanded &&
    sameArrayItems(a.imageFiles, b.imageFiles) &&
    sameReadyFiles(a.readyFiles, b.readyFiles) &&
    sameArrayItems(a.pendingFiles, b.pendingFiles)
  )
}

function mergeDraftEntry(prev, changes, prevOwners, nextOwners) {
  return {
    expanded: typeof changes.expanded === 'boolean' ? changes.expanded : prev.expanded,
    imageFiles: Array.isArray(changes.imageFiles) ? changes.imageFiles.slice() : prev.imageFiles,
    readyFiles: Array.isArray(changes.readyFiles) ? changes.readyFiles.slice() : prev.readyFiles,
    pendingFiles: nextOwners === prevOwners ? prev.pendingFiles : collectPendingFiles(nextOwners),
  }
}

function appendUnresumed(pendingFiles, unresumed) {
  for (const file of unresumed ?? []) {
    if (file && !pendingFiles.includes(file)) pendingFiles.push(file)
  }
}

function toReadyFileRow(file) {
  return {
    id: file.id,
    file: file.file,
    name: file.name,
    size: file.size,
    status: 'ready',
    progress: file.progress,
    total: file.total,
    receiptId: file.receiptId,
    error: '',
  }
}

function hasReadyFile(list, row) {
  return list.some(
    (item) => item.id === row.id || (row.receiptId !== '' && item.receiptId === row.receiptId),
  )
}

function appendReadyFile(list, entry) {
  if (!entry || typeof entry.id !== 'string' || entry.id === '') return null
  const row = toReadyFileRow(entry)
  return hasReadyFile(list, row) ? null : [...list, row]
}

function readyFilePatch(prevReady, prevOwners, entry, ownerId) {
  const nextReady = appendReadyFile(prevReady, entry)
  if (nextReady === null) return null
  const changes = { readyFiles: nextReady }
  const owner = validId(ownerId)
  const owned = owner === null ? undefined : prevOwners[owner]
  if (entry.file && owned?.includes(entry.file)) {
    changes.pendingOwner = owner
    changes.pendingFiles = owned.filter((file) => file !== entry.file)
  }
  return changes
}

function filterOutReadyFile(list, fileId) {
  if (typeof fileId !== 'string' || fileId === '') return null
  const next = list.filter((item) => item.id !== fileId)
  return next.length === list.length ? null : next
}

/**
 * Split live draft-file rows into already-uploaded receipts and in-flight Files.
 *
 * Any `unresumed` Files still waiting for mount-time resume are preserved in
 * `pendingFiles` so an early sync effect never drops them before the resumed
 * upload rows commit.
 * @param files - current `useDraftFiles` entries.
 * @param unresumed - Files still awaiting resume on mount (optional).
 * @returns `{ readyFiles, pendingFiles }` safe to keep across an unmount.
 */
export function partitionDraftFiles(files, unresumed) {
  const readyFiles = []
  const pendingFiles = []
  for (const file of files ?? []) {
    if (file?.status === 'ready') {
      readyFiles.push(toReadyFileRow(file))
    } else if (file?.status === 'uploading' && file.file) {
      pendingFiles.push(file.file)
    }
  }
  appendUnresumed(pendingFiles, unresumed)
  return { readyFiles, pendingFiles }
}

/**
 * Reconcile a tile's local file list against the shared ready-file list for the
 * same Session, preserving reference identity when ready receipts are unchanged.
 */
export function syncReadyFiles(localFiles, cachedReady) {
  const localReady = localFiles.filter((file) => file.status === 'ready')
  if (sameReadyFiles(localReady, cachedReady)) return localFiles
  const localActive = localFiles.filter((file) => file.status !== 'ready')
  return [...cachedReady, ...localActive]
}

function emitSession(listeners, id, entry, rev) {
  const set = listeners.get(id)
  if (set === undefined) return
  for (const listener of [...set]) listener(entry, rev)
}

function addListener(listeners, id, listener) {
  let set = listeners.get(id)
  if (set === undefined) {
    set = new Set()
    listeners.set(id, set)
  }
  set.add(listener)
  return () => {
    set.delete(listener)
    if (set.size === 0) listeners.delete(id)
  }
}

function shouldPruneId(id, archived, known) {
  return Boolean(archived?.has?.(id)) || (typeof known?.has === 'function' && !known.has(id))
}

function countListeners(listeners) {
  let total = 0
  for (const set of listeners.values()) total += set.size
  return total
}

function clearCacheMaps(store, pendingOwners, revisions, listeners) {
  store.clear()
  pendingOwners.clear()
  revisions.clear()
  listeners?.clear()
}

/**
 * Create an isolated in-memory draft cache keyed by Session id.
 * @returns cache API with monotonic revisions, per-owner pending uploads, and pub/sub.
 */
export function createSessionDraftCache() {
  const store = new Map()
  const pendingOwners = new Map()
  const revisions = new Map()
  const listeners = new Map()
  let revSeq = 0

  const nextRev = () => {
    revSeq += 1
    return revSeq
  }

  const emit = (id, entry, rev) => emitSession(listeners, id, entry, rev)

  const revisionOf = (sessionId) => {
    const id = validId(sessionId)
    return id === null ? 0 : (revisions.get(id) ?? 0)
  }

  const captureRevision = (sessionId) => {
    const id = validId(sessionId)
    if (id === null) return 0
    if (revisions.has(id)) return revisions.get(id)
    const rev = nextRev()
    revisions.set(id, rev)
    return rev
  }

  const get = (sessionId) => {
    const id = validId(sessionId)
    return id === null ? null : (store.get(id) ?? null)
  }

  const unownedPending = (sessionId) => {
    const id = validId(sessionId)
    return id === null ? [] : (pendingOwners.get(id)?.[UNOWNED] ?? []).slice()
  }

  const claimPending = (sessionId, ownerId, limit = Infinity) => {
    const id = validId(sessionId)
    const owner = validId(ownerId)
    if (id === null || owner === null) return []
    const transferred = transferUnowned(pendingOwners.get(id), owner, limit)
    if (transferred === null) return []
    pendingOwners.set(id, transferred.next)
    return transferred.claimed
  }

  const detachPending = (sessionId, ownerId) => {
    const id = validId(sessionId)
    const owner = validId(ownerId)
    if (id === null || owner === null) return false
    const next = detachOwner(pendingOwners.get(id), owner)
    if (next === null) return false
    pendingOwners.set(id, next)
    emit(id, store.get(id) ?? null, revisionOf(id))
    return true
  }

  const patch = (sessionId, changes) => {
    const id = validId(sessionId)
    if (id === null || !isPatchObject(changes)) return revisionOf(id)
    const prev = store.get(id) ?? EMPTY
    const prevOwners = pendingOwners.get(id) ?? EMPTY_OWNERS
    const nextOwners = mergePendingByOwner(prevOwners, changes)
    const next = mergeDraftEntry(prev, changes, prevOwners, nextOwners)
    if (sameEntry(prev, next) && samePendingByOwner(prevOwners, nextOwners)) {
      return revisionOf(id)
    }
    const rev = nextRev()
    revisions.set(id, rev)
    let saved = null
    if (isEmptyEntry(next)) {
      store.delete(id)
      pendingOwners.delete(id)
    } else {
      saved = { ...next, rev }
      store.set(id, saved)
      syncOwnerMap(pendingOwners, id, nextOwners)
    }
    emit(id, saved, rev)
    return rev
  }

  const addReadyFile = (sessionId, entry, ownerId) => {
    const id = validId(sessionId)
    if (id === null) return 0
    const prev = store.get(id) ?? EMPTY
    const changes = readyFilePatch(
      prev.readyFiles,
      pendingOwners.get(id) ?? EMPTY_OWNERS,
      entry,
      ownerId,
    )
    return changes === null ? revisionOf(id) : patch(id, changes)
  }

  const removeReadyFile = (sessionId, fileId) => {
    const id = validId(sessionId)
    if (id === null) return 0
    const nextReady = filterOutReadyFile((store.get(id) ?? EMPTY).readyFiles, fileId)
    return nextReady === null ? revisionOf(id) : patch(id, { readyFiles: nextReady })
  }

  const dropAndEmit = (id) => {
    const rev = nextRev()
    revisions.set(id, rev)
    store.delete(id)
    pendingOwners.delete(id)
    emit(id, null, rev)
    return true
  }

  const clear = (sessionId) => {
    const id = validId(sessionId)
    return id !== null && store.has(id) ? dropAndEmit(id) : false
  }

  const clearIfRevision = (sessionId, expectedRev) => {
    const id = validId(sessionId)
    if (id === null || !(expectedRev > 0) || revisions.get(id) !== expectedRev) return false
    return dropAndEmit(id)
  }

  const subscribe = (sessionId, listener) => {
    const id = validId(sessionId)
    if (id === null || typeof listener !== 'function') return () => {}
    return addListener(listeners, id, listener)
  }

  const prune = (archived, known) => {
    const keys = new Set([...store.keys(), ...pendingOwners.keys(), ...revisions.keys()])
    for (const id of keys) {
      if (!shouldPruneId(id, archived, known)) continue
      const had = store.delete(id)
      pendingOwners.delete(id)
      revisions.delete(id)
      if (had) emit(id, null, 0)
    }
  }

  return {
    get,
    revisionOf,
    captureRevision,
    unownedPending,
    claimPending,
    detachPending,
    addReadyFile,
    removeReadyFile,
    patch,
    clear,
    clearIfRevision,
    subscribe,
    prune,
    size: () => store.size,
    subscriberCount: () => countListeners(listeners),
    clearAll: () => clearCacheMaps(store, pendingOwners, revisions),
    dispose: () => clearCacheMaps(store, pendingOwners, revisions, listeners),
  }
}
