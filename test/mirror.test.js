/**
 * Mirror-row decisions.
 *
 * `mirrorAction` decides which single transfer the row offers (and makes pull
 * idempotent), `cellContainsMain` backs that idempotency, `previewDraft` builds
 * the caption, and `pushOutcomeMessageKey` maps a push result to its copy. All
 * pure, so the matrix is pinned without mounting a cell or a live Session.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  cellContainsMain,
  mirrorAction,
  nextMirrorNotice,
  previewDraft,
  pushOutcomeMessageKey,
} from '../packages/dsh-workspace-split/src/mirror.js'

describe('mirrorAction', () => {
  it('returns null when both drafts are blank', () => {
    assert.equal(mirrorAction('', ''), null)
    assert.equal(mirrorAction('   \n ', ''), null)
    assert.equal(mirrorAction('', '  '), null)
    assert.equal(mirrorAction(undefined, undefined), null)
    assert.equal(mirrorAction(null, ''), null)
  })

  it('returns pull when the main draft is non-empty and differs', () => {
    assert.equal(mirrorAction('main text', ''), 'pull')
    assert.equal(mirrorAction('main text', 'other cell text'), 'pull')
  })

  it('returns push when the main draft is empty and the cell has text', () => {
    assert.equal(mirrorAction('', 'cell text'), 'push')
    assert.equal(mirrorAction('   ', 'cell text'), 'push')
  })

  it('returns null when the main draft equals the cell draft', () => {
    assert.equal(mirrorAction('same', 'same'), null)
    assert.equal(mirrorAction('multi\nline', 'multi\nline'), null)
    assert.equal(mirrorAction('same', '  same  '), null)
  })

  it('returns null when the cell already contains the main draft as a segment', () => {
    assert.equal(mirrorAction('main text', 'old\n\nmain text'), null)
  })

  it('still returns pull when the main text only appears mid-word', () => {
    assert.equal(mirrorAction('main text', 'xmain text'), 'pull')
  })

  it('treats a non-string draft as blank', () => {
    assert.equal(mirrorAction(undefined, 'cell text'), 'push')
    assert.equal(mirrorAction('main text', undefined), 'pull')
    assert.equal(mirrorAction(42, 'cell text'), 'push')
  })

  it('does not re-offer pull after a pull, so repeat clicks cannot double-append', () => {
    const main = 'main text'
    assert.equal(mirrorAction(main, 'old cell'), 'pull')
    const afterPull = `old cell\n\n${main}`
    assert.equal(cellContainsMain(afterPull, main), true)
    assert.equal(mirrorAction(main, afterPull), null)
  })
})

describe('cellContainsMain', () => {
  it('is false when either side is blank or non-string', () => {
    assert.equal(cellContainsMain('', 'main'), false)
    assert.equal(cellContainsMain('cell', ''), false)
    assert.equal(cellContainsMain(undefined, 'main'), false)
    assert.equal(cellContainsMain('cell', undefined), false)
  })

  it('is true for equal text after trimming', () => {
    assert.equal(cellContainsMain('  same  ', 'same'), true)
  })

  it('is true for a whole paragraph appended after a blank line', () => {
    assert.equal(cellContainsMain('old\n\nmain text', 'main text'), true)
  })

  it('is false for a coincidental mid-word suffix', () => {
    assert.equal(cellContainsMain('abc', 'bc'), false)
  })
})

describe('pushOutcomeMessageKey', () => {
  it('returns null only for applied', () => {
    assert.equal(pushOutcomeMessageKey('applied'), null)
  })

  it('maps preserved to the already-has-content copy', () => {
    assert.equal(pushOutcomeMessageKey('preserved'), 'composer.mirror.importBlocked')
  })

  it('maps blocked to the busy copy', () => {
    assert.equal(pushOutcomeMessageKey('blocked'), 'composer.mirror.importBusy')
  })

  it('maps an unavailable service to the unavailable copy', () => {
    assert.equal(pushOutcomeMessageKey(undefined), 'composer.mirror.importUnavailable')
    assert.equal(pushOutcomeMessageKey(null), 'composer.mirror.importUnavailable')
  })
})

describe('previewDraft', () => {
  it('flattens newlines and whitespace runs to single spaces', () => {
    assert.equal(previewDraft('line one\n\n  line   two'), 'line one line two')
  })

  it('trims the edges', () => {
    assert.equal(previewDraft('  hello  '), 'hello')
  })

  it('returns an empty string for blank or non-string input', () => {
    assert.equal(previewDraft(''), '')
    assert.equal(previewDraft('   '), '')
    assert.equal(previewDraft(undefined), '')
    assert.equal(previewDraft(null), '')
  })

  it('keeps short text untouched', () => {
    assert.equal(previewDraft('short', 10), 'short')
  })

  it('truncates long text with an ellipsis, counting to max', () => {
    assert.equal(previewDraft('abcdefghij', 4), 'abcd…')
  })

  it('defaults to forty characters and falls back on a bad max', () => {
    const forty = 'a'.repeat(40)
    assert.equal(previewDraft('a'.repeat(41)), `${forty}…`)
    assert.equal(previewDraft('a'.repeat(41), 0), `${forty}…`)
    assert.equal(previewDraft('a'.repeat(41), -5), `${forty}…`)
  })
})

describe('nextMirrorNotice', () => {
  it('keeps an active notice when mainDraft and action are unchanged', () => {
    const notice = '主输入框已有内容，未导入'
    const state = { mainDraft: '', action: 'push' }
    assert.equal(nextMirrorNotice(notice, state, { mainDraft: '', action: 'push' }), notice)
  })

  it('clears the notice when mainDraft changes or the action switches and stays clear on return to push', () => {
    const initial = '主输入框已有内容，未导入'
    const pushState = { mainDraft: '', action: mirrorAction('', 'cell draft') }
    const pullState = {
      mainDraft: 'typed in main',
      action: mirrorAction('typed in main', 'cell draft'),
    }
    assert.equal(pushState.action, 'push')
    assert.equal(pullState.action, 'pull')

    // Main composer gains text -> switches to pull -> notice clears.
    const afterMainTyped = nextMirrorNotice(initial, pushState, pullState)
    assert.equal(afterMainTyped, '')

    // Main composer empties again -> returns to push -> stale notice does not reappear.
    const backToPush = { mainDraft: '', action: mirrorAction('', 'cell draft') }
    assert.equal(nextMirrorNotice(afterMainTyped, pullState, backToPush), '')
  })

  it('clears the notice on whitespace-only mainDraft changes and push->null transitions', () => {
    const notice = '主输入框当前忙碌，未导入'
    assert.equal(
      nextMirrorNotice(
        notice,
        { mainDraft: '', action: 'push' },
        { mainDraft: ' ', action: 'push' },
      ),
      '',
    )
    assert.equal(
      nextMirrorNotice(notice, { mainDraft: '', action: 'push' }, { mainDraft: '', action: null }),
      '',
    )
  })
})
