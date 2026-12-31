/**
 * Unit tests for composer draft pure helpers, per-instance ID counters
 * (`src/composer-draft.js`), and isolated in-tab draft sync stores
 * (`createDraftSyncStore` in `src/draft-store.js`).
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  abortDraftControllers,
  createDraftIdCounters,
  fileMetaText,
  formatFileSize,
  hasFilePayload,
  imageRejectText,
  readyFileParts,
  remoteFailureText,
  thrownText,
  toReadyDraftEntry,
} from '../packages/dsh-workspace-split/src/composer-draft.js'
import { createDraftSyncStore } from '../packages/dsh-workspace-split/src/draft-store.js'

function memoryStorage() {
  const data = new Map()
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
  }
}

describe('composer-draft helpers', () => {
  it('formats remote failures and thrown errors cleanly', () => {
    assert.equal(remoteFailureText(undefined), '')
    assert.equal(remoteFailureText('plain'), 'plain')
    assert.equal(remoteFailureText({ code: 'E_LIMIT', message: 'too big' }), 'E_LIMIT: too big')
    assert.equal(remoteFailureText({ code: 'E_ONLY' }), 'E_ONLY')
    assert.equal(remoteFailureText({ message: 'msg only' }), 'msg only')
    assert.equal(thrownText(new Error('boom')), 'boom')
    assert.equal(thrownText('raw'), 'raw')
  })

  it('formats file sizes, upload progress copy, and image rejections', () => {
    const t = (key, vars = {}) => `${key}:${JSON.stringify(vars)}`
    assert.equal(formatFileSize(0), '0 B')
    assert.equal(formatFileSize(512), '512 B')
    assert.equal(formatFileSize(2048), '2.0 KiB')
    assert.equal(formatFileSize(2 * 1024 * 1024), '2.0 MiB')

    assert.equal(fileMetaText({ status: 'error' }, t), 'composer.file.failed:{}')
    assert.equal(
      fileMetaText({ status: 'uploading', progress: 1024, total: 2048, size: 2048 }, t),
      'composer.file.progress:{"loaded":"1.0 KiB","total":"2.0 KiB"}',
    )
    assert.equal(fileMetaText({ status: 'ready', size: 100 }, t), '100 B')

    assert.match(imageRejectText({ reason: 'too-many' }, t), /composer\.image\.tooMany/)
    assert.match(imageRejectText({ reason: 'type', name: 'a.pdf' }, t), /a\.pdf/)
  })

  it('handles drag payload detection, ready file conversion, and controller abort', () => {
    assert.equal(hasFilePayload(null), false)
    assert.equal(hasFilePayload({}), true)
    assert.equal(hasFilePayload({ types: ['Files'] }), true)
    assert.equal(hasFilePayload({ types: ['text/plain'] }), false)

    const ready = toReadyDraftEntry(
      { id: 'f1', size: 10, status: 'uploading', receiptId: '' },
      { value: { receiptId: 'rcpt-1', file: { bytes: 10 } } },
    )
    assert.equal(ready.status, 'ready')
    assert.equal(ready.receiptId, 'rcpt-1')
    assert.deepEqual(readyFileParts([ready, { status: 'uploading', receiptId: '' }]), [
      { type: 'file', receiptId: 'rcpt-1' },
    ])

    let aborted = 0
    const map = new Map([
      ['a', { abort: () => (aborted += 1) }],
      ['b', { abort: () => (aborted += 1) }],
    ])
    abortDraftControllers(map)
    assert.equal(aborted, 2)
    assert.equal(map.size, 0)
  })

  it('keeps per-instance draft ID counters completely isolated', () => {
    const a = createDraftIdCounters()
    const b = createDraftIdCounters()
    const mapA = new Map()
    const mapB = new Map()

    assert.equal(a.nextDraftOwnerId(), 'draft-owner-1')
    assert.equal(a.nextDraftOwnerId(), 'draft-owner-2')
    assert.equal(b.nextDraftOwnerId(), 'draft-owner-1')

    const entriesA = a.createDraftFileEntries([{ name: 'a.txt', size: 5 }], mapA)
    const entriesB = b.createDraftFileEntries([{ name: 'b.txt', size: 7 }], mapB)
    assert.equal(entriesA[0].id, 'draft-file-1')
    assert.equal(entriesB[0].id, 'draft-file-1')
    assert.equal(mapA.has('draft-file-1'), true)
    assert.equal(mapB.has('draft-file-1'), true)
  })
})

describe('createDraftSyncStore isolation', () => {
  it('prevents cross-instance notification bleed and clears subscribers on dispose', () => {
    const storeA = createDraftSyncStore()
    const storeB = createDraftSyncStore()
    const storageA = memoryStorage()
    const storageB = memoryStorage()
    const seenA = []
    const seenB = []

    storeA.subscribeDraft('s1', (ev) => seenA.push(ev.text))
    storeB.subscribeDraft('s1', (ev) => seenB.push(ev.text))

    const revA = storeA.notifyDraft('s1', 'from-A')
    assert.equal(revA, 1)
    assert.deepEqual(seenA, ['from-A'])
    assert.deepEqual(seenB, [])
    assert.equal(storeA.readLiveDraft(storageA, 's1'), 'from-A')
    assert.equal(storeB.readLiveDraft(storageB, 's1'), '')

    storeA.dispose()
    assert.equal(storeA.subscriberCount(), 0)
    assert.equal(storeB.subscriberCount(), 1)

    storeA.notifyDraft('s1', 'after-dispose')
    assert.deepEqual(seenA, ['from-A'])

    storeB.notifyDraft('s1', 'from-B')
    assert.deepEqual(seenB, ['from-B'])
  })
})
