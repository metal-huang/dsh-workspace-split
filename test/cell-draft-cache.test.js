/**
 * In-memory per-Session non-text composer draft cache.
 *
 * Plain-text drafts belong exclusively to `draft-store.js`; this cache keeps
 * only the non-text state (images, ready/pending file uploads, and expansion
 * toggle) across `CellView` unmounts caused by keying by `sessionId`.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  createSessionDraftCache,
  partitionDraftFiles,
  sameArrayItems,
  syncReadyFiles,
} from '../packages/dsh-workspace-split/src/cell-draft-cache.js'

describe('createSessionDraftCache', () => {
  it('stores and isolates non-text draft state per Session id (ignoring text)', () => {
    const cache = createSessionDraftCache()
    const imgA = { name: 'a.png' }
    const readyA = { id: 'f1', name: 'spec.txt', status: 'ready', receiptId: 'r1' }

    cache.patch('A', {
      text: 'ignored by non-text cache',
      imageFiles: [imgA],
      readyFiles: [readyA],
      expanded: true,
    })
    assert.equal(cache.get('B'), null)
    assert.deepEqual(cache.get('A'), {
      imageFiles: [imgA],
      readyFiles: [readyA],
      pendingFiles: [],
      expanded: true,
      rev: 1,
    })
    assert.equal('text' in cache.get('A'), false)
  })

  it('merges partial patches and deletes entries once all fields become empty', () => {
    const cache = createSessionDraftCache()
    const imgA = { name: 'a.png' }
    cache.patch('A', { imageFiles: [imgA] })
    cache.patch('A', { expanded: true })
    assert.deepEqual(cache.get('A')?.imageFiles, [imgA])
    assert.equal(cache.get('A')?.expanded, true)

    cache.patch('A', { imageFiles: [] })
    assert.equal(cache.size(), 1)
    cache.patch('A', { expanded: false })
    assert.equal(cache.get('A'), null)
    assert.equal(cache.size(), 0)
  })

  it('clears a Session entry on send success and ignores invalid ids', () => {
    const cache = createSessionDraftCache()
    cache.patch('', { expanded: true })
    cache.patch(null, { expanded: true })
    assert.equal(cache.size(), 0)

    cache.patch('A', { expanded: true })
    cache.clear('A')
    assert.equal(cache.get('A'), null)
    assert.equal(cache.size(), 0)
  })

  it('prunes archived and removed Sessions without touching active ones', () => {
    const cache = createSessionDraftCache()
    const imgA = { name: 'a.png' }
    cache.patch('A', { imageFiles: [imgA] })
    cache.patch('B', { expanded: true })
    cache.patch('C', { expanded: true })

    cache.prune(new Set(['B']), new Set(['A', 'B']))
    assert.deepEqual(cache.get('A')?.imageFiles, [imgA])
    assert.equal(cache.get('B'), null)
    assert.equal(cache.get('C'), null)
    assert.equal(cache.size(), 1)
  })
})

describe('partitionDraftFiles', () => {
  it('keeps ready receipts without controllers and collects in-flight uploads for resume', () => {
    const fileA = { name: 'done.txt' }
    const fileB = { name: 'uploading.txt' }
    const fileC = { name: 'failed.txt' }
    const { readyFiles, pendingFiles } = partitionDraftFiles([
      {
        id: 'f1',
        file: fileA,
        name: 'done.txt',
        size: 10,
        status: 'ready',
        progress: 10,
        total: 10,
        receiptId: 'rcpt-1',
        error: '',
        controller: { abort() {} },
      },
      {
        id: 'f2',
        file: fileB,
        name: 'uploading.txt',
        size: 20,
        status: 'uploading',
        progress: 5,
        total: 20,
        receiptId: '',
        error: '',
      },
      {
        id: 'f3',
        file: fileC,
        name: 'failed.txt',
        size: 30,
        status: 'error',
        progress: 0,
        total: 30,
        receiptId: '',
        error: 'boom',
      },
    ])
    assert.equal(readyFiles.length, 1)
    assert.equal(readyFiles[0].receiptId, 'rcpt-1')
    assert.equal('controller' in readyFiles[0], false)
    assert.deepEqual(pendingFiles, [fileB])
  })

  it('preserves unresumed mount-time pending files without duplicating active uploads', () => {
    const fileA = { name: 'a.txt' }
    const fileB = { name: 'b.txt' }
    const { pendingFiles } = partitionDraftFiles(
      [{ id: 'f1', file: fileA, name: 'a.txt', size: 1, status: 'uploading' }],
      [fileA, fileB],
    )
    assert.deepEqual(pendingFiles, [fileA, fileB])
  })
})

describe('session draft cache revision and pub/sub', () => {
  it('clears only when the revision matches and skips no-op patches', () => {
    const cache = createSessionDraftCache()
    const img1 = { name: '1.png' }
    const img2 = { name: '2.png' }
    const events = []
    const unsub = cache.subscribe('A', (entry, rev) =>
      events.push({ count: entry?.imageFiles.length ?? 0, rev }),
    )

    const rev1 = cache.patch('A', { imageFiles: [img1] })
    assert.equal(rev1, 1)
    // Identical patch must not bump rev or emit duplicate notifications.
    assert.equal(cache.patch('A', { imageFiles: [img1] }), 1)
    assert.equal(events.length, 1)

    // Newer edit bumps rev so an old send cannot clear the newer draft.
    const rev2 = cache.patch('A', { imageFiles: [img1, img2] })
    assert.equal(rev2, 2)
    assert.equal(cache.clearIfRevision('A', rev1), false)
    assert.deepEqual(cache.get('A')?.imageFiles, [img1, img2])

    // Matching revision clears the entry and notifies subscribers.
    assert.equal(cache.clearIfRevision('A', rev2), true)
    assert.equal(cache.get('A'), null)
    assert.equal(cache.revisionOf('A'), 3)
    assert.equal(events.at(-1)?.count, 0)

    unsub()
  })

  it('reconciles ready files across sibling tiles without disturbing active uploads', () => {
    const readyA = { id: 'f1', name: 'a.txt', status: 'ready', receiptId: 'r1' }
    const readyB = { id: 'f2', name: 'b.txt', status: 'ready', receiptId: 'r2' }
    const uploading = { id: 'f3', name: 'c.txt', status: 'uploading', receiptId: '' }
    const local = [readyA, uploading]

    assert.equal(syncReadyFiles(local, [readyA]), local)
    assert.deepEqual(syncReadyFiles(local, [readyA, readyB]), [readyA, readyB, uploading])
    assert.equal(sameArrayItems([readyA], [readyA]), true)
    assert.equal(sameArrayItems([readyA], [readyB]), false)
  })

  it('never reuses an earlier revision or collides with 0 after prune deletes a Session', () => {
    const cache = createSessionDraftCache()
    const imgOld = { name: 'old.png' }
    const imgNew = { name: 'new.png' }
    const captured = cache.captureRevision('A')
    assert.ok(captured > 0)
    assert.equal(cache.captureRevision('A'), captured)

    const oldRev = cache.patch('A', { imageFiles: [imgOld] })
    assert.ok(oldRev > captured)

    cache.prune(new Set(['A']))
    assert.equal(cache.get('A'), null)
    assert.equal(cache.revisionOf('A'), 0)
    assert.equal(cache.clearIfRevision('A', 0), false)
    assert.equal(cache.clearIfRevision('A', captured), false)

    const freshRev = cache.patch('A', { imageFiles: [imgNew] })
    assert.ok(freshRev > oldRev, `expected freshRev (${freshRev}) > oldRev (${oldRev})`)
    assert.equal(cache.clearIfRevision('A', oldRev), false)
    assert.deepEqual(cache.get('A')?.imageFiles, [imgNew])
    assert.equal(cache.clearIfRevision('A', freshRev), true)
    assert.equal(cache.get('A'), null)
  })

  it('isolates pending uploads by owner and transfers them across unmount/remount', () => {
    const cache = createSessionDraftCache()
    const slowFile = { name: 'slow.txt' }
    const fastFile = { name: 'fast.txt' }
    const fastReady = { id: 'f-fast', name: 'fast.txt', status: 'ready', receiptId: 'rcpt-fast' }
    const events = []
    const unsub = cache.subscribe('A', (entry) => events.push(entry?.pendingFiles ?? []))

    cache.patch('A', { pendingOwner: 'tile-1', pendingFiles: [slowFile] })
    cache.patch('A', { pendingOwner: 'tile-2', pendingFiles: [fastFile] })
    assert.deepEqual(cache.get('A')?.pendingFiles, [slowFile, fastFile])
    assert.deepEqual(cache.unownedPending('A'), [])

    // tile-2 finishes its fast upload and clears its own owner bucket; tile-1's
    // slow upload must stay intact in the shared draft entry.
    cache.patch('A', { readyFiles: [fastReady], pendingOwner: 'tile-2', pendingFiles: [] })
    assert.deepEqual(cache.get('A')?.readyFiles, [fastReady])
    assert.deepEqual(cache.get('A')?.pendingFiles, [slowFile])

    // Unmounting tile-1 detaches its in-flight upload into the unowned bucket
    // and notifies subscribers so a live sibling or remount can claim it once.
    const countBeforeDetach = events.length
    assert.equal(cache.detachPending('A', 'tile-1'), true)
    assert.equal(events.length, countBeforeDetach + 1)
    assert.deepEqual(cache.unownedPending('A'), [slowFile])

    assert.deepEqual(cache.claimPending('A', 'tile-3'), [slowFile])
    assert.deepEqual(cache.unownedPending('A'), [])
    assert.deepEqual(cache.claimPending('A', 'tile-4'), [])
    assert.deepEqual(cache.get('A')?.pendingFiles, [slowFile])

    // Clearing the Session wipes all owner buckets.
    const rev = cache.revisionOf('A')
    assert.equal(cache.clearIfRevision('A', rev), true)
    assert.deepEqual(cache.unownedPending('A'), [])
    unsub()
  })

  it('merges concurrent ready files incrementally and removes only the targeted file', () => {
    const cache = createSessionDraftCache()
    const fileA = { name: 'a.txt' }
    const fileB = { name: 'b.txt' }
    cache.patch('A', { pendingOwner: 'tile-1', pendingFiles: [fileA] })
    cache.patch('A', { pendingOwner: 'tile-2', pendingFiles: [fileB] })

    const readyA = {
      id: 'f-a',
      file: fileA,
      name: 'a.txt',
      size: 5,
      status: 'ready',
      progress: 5,
      total: 5,
      receiptId: 'rcpt-a',
      error: '',
    }
    const readyB = {
      id: 'f-b',
      file: fileB,
      name: 'b.txt',
      size: 6,
      status: 'ready',
      progress: 6,
      total: 6,
      receiptId: 'rcpt-b',
      error: '',
    }

    // Two owners resolve back-to-back in the same turn: both receipts merge without clobbering.
    const revA = cache.addReadyFile('A', readyA, 'tile-1')
    const revB = cache.addReadyFile('A', readyB, 'tile-2')
    assert.ok(revB > revA)
    assert.deepEqual(
      cache.get('A')?.readyFiles.map((row) => row.receiptId),
      ['rcpt-a', 'rcpt-b'],
    )
    assert.deepEqual(cache.get('A')?.pendingFiles, [])
    // Duplicate add is an idempotent no-op.
    assert.equal(cache.addReadyFile('A', readyA, 'tile-1'), revB)

    // Removing one file keeps the sibling tile's receipt intact.
    const revRemove = cache.removeReadyFile('A', 'f-a')
    assert.ok(revRemove > revB)
    assert.deepEqual(
      cache.get('A')?.readyFiles.map((row) => row.receiptId),
      ['rcpt-b'],
    )
    // Removing a non-existent id is a no-op.
    assert.equal(cache.removeReadyFile('A', 'missing'), revRemove)
  })
})
