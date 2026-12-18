/**
 * Per-Session draft persistence rules.
 *
 * The cell relies on these to restore text after a reload and to leave nothing
 * behind after a send. Storage is faked here so the empty/throw paths are
 * exercised without a browser, which is exactly where a naive implementation
 * (a bare localStorage read) would crash render.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  browserStorage,
  captureDraftRevision,
  clearDraft,
  clearDraftIfRevision,
  draftKey,
  draftRevision,
  loadDraft,
  notifyDraft,
  pruneDraftSync,
  readLiveDraft,
  resetDraftSync,
  saveDraft,
  saveDraftIfCurrent,
  subscribeDraft,
} from '../packages/dsh-workspace-split/src/draft-store.js'

/** Minimal in-memory Storage: enough of the interface the module touches. */
function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => {
      map.set(key, String(value))
    },
    removeItem: (key) => {
      map.delete(key)
    },
  }
}

/** Storage whose every access throws, like a denied origin. */
const throwingStorage = {
  getItem() {
    throw new Error('denied')
  },
  setItem() {
    throw new Error('denied')
  },
  removeItem() {
    throw new Error('denied')
  },
}

describe('draftKey', () => {
  it('namespaces the key by Session', () => {
    assert.equal(draftKey('abc'), 'dsws.draft.abc')
  })

  it('returns null for a missing Session', () => {
    for (const value of [undefined, null, '']) assert.equal(draftKey(value), null)
  })
})

describe('loadDraft', () => {
  it('returns an empty string when nothing was saved', () => {
    assert.equal(loadDraft(memoryStorage(), 'abc'), '')
  })

  it('seeds back exactly what was saved', () => {
    const storage = memoryStorage()
    saveDraft(storage, 'abc', 'hello\nworld')
    assert.equal(loadDraft(storage, 'abc'), 'hello\nworld')
  })

  it('isolates Sessions from each other', () => {
    const storage = memoryStorage()
    saveDraft(storage, 'a', 'alpha')
    saveDraft(storage, 'b', 'beta')
    assert.equal(loadDraft(storage, 'a'), 'alpha')
    assert.equal(loadDraft(storage, 'b'), 'beta')
    assert.equal(loadDraft(storage, 'c'), '')
  })

  it('degrades to empty string when storage is absent or throws', () => {
    assert.equal(loadDraft(undefined, 'abc'), '')
    assert.equal(loadDraft(null, 'abc'), '')
    assert.equal(loadDraft(throwingStorage, 'abc'), '')
  })
})

describe('saveDraft', () => {
  it('writes a non-empty draft', () => {
    const storage = memoryStorage()
    assert.equal(saveDraft(storage, 'abc', 'draft'), true)
    assert.equal(storage.map.get('dsws.draft.abc'), 'draft')
  })

  it('deletes the key for an empty draft, the send-clears case', () => {
    const storage = memoryStorage()
    saveDraft(storage, 'abc', 'draft')
    saveDraft(storage, 'abc', '')
    assert.equal(storage.map.has('dsws.draft.abc'), false)
    assert.equal(loadDraft(storage, 'abc'), '')
  })

  it('deletes the key for a whitespace-only draft too', () => {
    const storage = memoryStorage()
    saveDraft(storage, 'abc', 'draft')
    saveDraft(storage, 'abc', '   \n  ')
    assert.equal(storage.map.has('dsws.draft.abc'), false)
  })

  it('swallows a throwing storage instead of raising', () => {
    assert.equal(saveDraft(throwingStorage, 'abc', 'x'), false)
    assert.equal(saveDraft(undefined, 'abc', 'x'), false)
    assert.equal(saveDraft(memoryStorage(), 'abc', 42), false)
  })
})

describe('clearDraft', () => {
  it('removes one Session without touching another', () => {
    const storage = memoryStorage()
    saveDraft(storage, 'a', 'alpha')
    saveDraft(storage, 'b', 'beta')
    assert.equal(clearDraft(storage, 'a'), true)
    assert.equal(storage.map.has('dsws.draft.a'), false)
    assert.equal(loadDraft(storage, 'b'), 'beta')
  })

  it('is safe when storage is absent or throws', () => {
    assert.equal(clearDraft(undefined, 'a'), false)
    assert.equal(clearDraft(throwingStorage, 'a'), false)
  })
})

describe('browserStorage', () => {
  it('returns undefined outside a browser', () => {
    assert.equal(browserStorage(), undefined)
  })
})

describe('in-tab draft revision sync', () => {
  it('notifies sibling tiles and rejects stale debounced/unmount flushes', () => {
    resetDraftSync()
    const storage = memoryStorage()
    const seen = []
    const unsub = subscribeDraft('s1', (update) => seen.push(update))

    const rev1 = notifyDraft('s1', 'old draft')
    assert.equal(readLiveDraft(storage, 's1'), 'old draft')
    const rev2 = notifyDraft('s1', 'newer draft')
    assert.equal(draftRevision('s1'), rev2)
    assert.deepEqual(seen, [
      { text: 'old draft', rev: rev1 },
      { text: 'newer draft', rev: rev2 },
    ])

    // Stale flush from an older tile must not overwrite storage with old text.
    assert.equal(saveDraftIfCurrent(storage, 's1', 'old draft', rev1), false)
    assert.equal(loadDraft(storage, 's1'), '')
    assert.equal(saveDraftIfCurrent(storage, 's1', 'newer draft', rev2), true)
    assert.equal(loadDraft(storage, 's1'), 'newer draft')

    unsub()
    resetDraftSync()
  })

  it('clears a sent draft only when its revision still matches', () => {
    resetDraftSync()
    const storage = memoryStorage()
    const sendRev = notifyDraft('s1', 'prompt text')
    saveDraftIfCurrent(storage, 's1', 'prompt text', sendRev)

    // A newer revision written while the send was in flight wins over the old clear.
    const newerRev = notifyDraft('s1', 'fresh draft')
    saveDraftIfCurrent(storage, 's1', 'fresh draft', newerRev)
    assert.equal(clearDraftIfRevision(storage, 's1', sendRev), false)
    assert.equal(loadDraft(storage, 's1'), 'fresh draft')

    // Clearing at the matching revision removes storage and notifies subscribers.
    const updates = []
    const unsub = subscribeDraft('s1', (update) => updates.push(update))
    assert.equal(clearDraftIfRevision(storage, 's1', newerRev), true)
    assert.equal(loadDraft(storage, 's1'), '')
    assert.equal(updates.at(-1)?.text, '')

    unsub()
    resetDraftSync()
  })

  it('keeps the in-memory live draft when storage persistence fails', () => {
    resetDraftSync()
    const rev = notifyDraft('s-fail', 'new')
    assert.equal(saveDraftIfCurrent(throwingStorage, 's-fail', 'new', rev), false)
    assert.equal(readLiveDraft(throwingStorage, 's-fail'), 'new')
    assert.equal(clearDraftIfRevision(throwingStorage, 's-fail', rev), true)
    assert.equal(readLiveDraft(throwingStorage, 's-fail'), '')
    resetDraftSync()
  })

  it('prunes archived/removed revisions without reusing earlier revision numbers', () => {
    resetDraftSync()
    const storage = memoryStorage()
    const oldRev = notifyDraft('s-prune', 'old')
    pruneDraftSync(new Set(['s-prune']), new Set(['s-prune', 's-keep']))
    assert.equal(draftRevision('s-prune'), 0)
    assert.equal(readLiveDraft(storage, 's-prune'), '')

    // Recreating the same Session gets a strictly higher revision so oldRev never collides.
    const freshRev = notifyDraft('s-prune', 'fresh')
    assert.ok(freshRev > oldRev)
    assert.equal(clearDraftIfRevision(storage, 's-prune', oldRev), false)
    assert.equal(readLiveDraft(storage, 's-prune'), 'fresh')
    resetDraftSync()
  })

  it('prevents an unedited disk-restored send from colliding with 0 after pruneDraftSync', () => {
    resetDraftSync()
    const storage = memoryStorage()
    saveDraft(storage, 'A', 'old')
    assert.equal(readLiveDraft(storage, 'A'), 'old')
    assert.equal(draftRevision('A'), 0)

    // Sending an unedited disk draft captures a positive revision token.
    const captured = captureDraftRevision('A')
    assert.ok(captured > 0)
    assert.equal(captureDraftRevision('A'), captured)

    // A sibling tile writes 'fresh' and persists it, then pruneDraftSync drops
    // the in-tab revision entry for 'A'.
    const freshRev = notifyDraft('A', 'fresh')
    assert.equal(saveDraftIfCurrent(storage, 'A', 'fresh', freshRev), true)
    pruneDraftSync(new Set(['A']), new Set(['A']))
    assert.equal(draftRevision('A'), 0)

    // Neither the captured revision nor a raw 0 may clear the persisted 'fresh' draft.
    assert.equal(clearDraftIfRevision(storage, 'A', captured), false)
    assert.equal(clearDraftIfRevision(storage, 'A', 0), false)
    assert.equal(clearDraftIfRevision(storage, 'A', undefined), false)
    assert.equal(loadDraft(storage, 'A'), 'fresh')
    resetDraftSync()
  })
})
