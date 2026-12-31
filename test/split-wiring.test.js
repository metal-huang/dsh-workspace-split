/**
 * Source-shape guard for wiring that lives inside the React tree.
 *
 * Clearing the completed dot hangs off `SplitCell`'s `onMouseDown`, and the
 * archive filter hangs off the stale-reference effect in `SplitMain`. Slash
 * admission and the frozen draft live in `Composer`. These are plain lines of
 * JSX/effect code: they only run against a live DSH page, and a unit test cannot
 * mount one here. Deleting one is therefore silent — the module tests stay green
 * while the feature stops working.
 *
 * So the guard asserts the wiring itself, against the real source of
 * `src/client.js`, with whitespace collapsed (Prettier may re-wrap a line).
 * Matching is case-sensitive on purpose: `onMouseDown: onActivate` is the
 * reverted wiring, and a case-insensitive or bare-identifier match would keep
 * this guard green through exactly that revert. The acknowledged cost: these
 * fragments are tied to the current source shape, so re-writing this code means
 * updating the fragment — which is the point of a shape guard.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const CLIENT = join(
  import.meta.dirname,
  '..',
  'packages',
  'dsh-workspace-split',
  'src',
  'client.js',
)

const SOURCE = readFileSync(CLIENT, 'utf8')

/** Collapse every whitespace run to one space so a Prettier re-wrap still matches. */
function normalize(text) {
  return text.replace(/\s+/g, ' ').trim()
}

/** How many times `fragment` occurs; `String.includes` alone cannot tell a second copy. */
function occurrences(text, fragment) {
  return text.split(fragment).length - 1
}

/**
 * The wirings, each exactly once:
 * - a click on a tile acknowledges the unread marker it shows;
 * - a released cell is decided by the same step that drops stale Sessions,
 *   which is what lets the archive set release a tile the catalog still lists;
 * - one archive Set per Workspace snapshot, so that effect can depend on it.
 */
const WIRING = [
  'onMouseDown: activate',
  'acknowledgeUnread(uiSession, sid)',
  'setCells((prev) => reconcileCells(prev, known, archived))',
  'const archived = useMemo(() => archivedSessionIds(wsState), [wsState])',
  'admission = await admitSlashLine(session, remote.skills, text.trim(), hasAttachments)',
  'readOnly: sending',
  'latestSessionRef = useRef(session) useLayoutEffect(() => { latestSessionRef.current = session }, [session])',
  'outcome = await promptWhileCurrent( session, isCurrentSession, async () => {',
  'const readSendMode = useCallback(',
  '() => sendMode(readBusyEnter?.(), readRunning?.() === true)',
  'const readRunning = useCallback(',
  'runningState(sessions.list.getSnapshot(), sessionId, binding?.session?.getSnapshot() ?? null)',
  'const createChat = useCallback(',
  'const forgetDraft = useCallback(',
  'onNewChat: () => createChat(i)',
  "'data-dsws-new-chat': 'true'",
  'sessions.create(request).then((sessionId) => ({ ok: true, value: { sessionId } }))',
  'if (draftGeneration.current[index] !== generation) return id',
  'setCell(i, clearedCell(cell))',
  "'data-dsws-create-error': 'true'",
  "'configForms',",
  "const conversationForm = ctx.configForms?.get?.('ui-conversation')",
  "return snapshot?.status === 'ready' ? snapshot.value?.busyEnter : undefined",
  'const cancelling = useRef(false)',
  'const handler = createEscapeStopHandler({',
  "document.addEventListener('keydown', handler.onKeyDown, true)",
  'belongsToCell: (event) => escapeBelongsToCell(event, textareaRef),',
  'const stopSequenceMs = ctx.shortcuts.stopSequenceMs',
  'frozen: dragging > 0',
  'if (frozen) return if (!event.ctrlKey) return',
  'readMetrics() const sizePx = extentOf()',
  'const delta = gutterKeyDelta(axis, event.key)',
  'onChange(commitRatios(state.next, ratios))',
  'onLostPointerCapture: () => stop(false)',
  "const summary = processSummary(group.items, { reasoning: t('reasoning.label') })",
  'h(ReasoningItem, { key: item.key, item })',
  "h('div', { style: reasoningStyles.body, 'data-dsws-reasoning': 'true' }, item.text)",
  // Native-follow wiring: deleting the subscription, the effect, the click
  // sync, or the prop injection silently disables the feature while the pure
  // decision-module tests stay green.
  'useSyncExternalStore(subscribeCurrentKey, readCurrentKey)',
  'if (activeSessionId) syncNative(activeSessionId, true)',
  'if (id) syncNative(id)',
  '__uiWorkspace: uiWorkspaceRef',
  '__keepSplit: keepSplit',
  "'uiWorkspace',",
  "archivedReady: wsState?.phase === 'ready'",
  // Pending-interaction service: 0.2.3 gates uiSession.sessionStatus behind
  // inject, so it is resolved through session-status.js and provided per
  // instance; a module global or a direct uiSession read crashes the tile.
  'createSessionStatusGetter(ctx, uiSessionRef)',
  'SessionStatusContext.Provider',
  // Picking a grid from the sidebar picker opens the split view when it is
  // closed; dropping the toggle leaves the choice applying to a hidden panel.
  'if (window.__dswsInSplit !== true) {',
  // Main-draft mirror + per-Session text draft persistence (single source of
  // truth in `draft-store.js`): `conversation` is threaded as a prop, the cell
  // subscribes to the main draft, and push (cell -> main) goes through
  // requestDraftInitialization (never setDraft).
  'const getConversation = props.__getConversation',
  '__getConversation: getConversation',
  'getConversation: props.getConversation',
  'onText: updateText',
  'requestDraftInitialization?.(binding, {',
  // Pull (main -> cell) writes only the local draft via updateText.
  'const pullToCell = useCallback(',
  // Push failure notice clears whenever mainDraft changes or push <-> pull switches.
  'setMirrorNotice((current) => nextMirrorNotice(current, prev, next))',
  // CellView/CellTitle keying + Composer unmount invalidation + sending lock on
  // DraftMirrorBar + revision-guarded text clear/sync across tiles.
  'return h(CellView, { key: sid, sessions, sessionId: sid,',
  'latestSessionRef.current = null',
  'disabled: sending,',
  'clearDraftIfRevision(draftStorage, sessionId, expectedRev)',
  'const readDraftRevision = useCallback(() => captureDraftRevision(sessionId), [sessionId])',
  'clearSentDraft(captureDraftRevision(sessionId))',
  'saveDraftIfCurrent(draftStorage, pending.sessionId, pending.text, pending.rev)',
  'const unsubscribe = subscribeDraft(sessionId, ({ text }) => {',
  'if (!aliveRef.current) return setSending(next) onSendingChange?.(next)',
  'pruneDraftSync(archived, known)',
  // Non-text in-memory draft cache (images, ready/pending uploads, expand) kept
  // across review eviction/restoration without duplicating plain-text storage.
  'if (awaitingResumeRef.current && files === initialFilesRef.current) return',
  'sessionDraftCache.detachPending(sessionId, ownerIdRef.current)',
  'sessionDraftCache.addReadyFile(sessionId, readyEntry, ownerIdRef.current)',
  'sessionDraftCache.removeReadyFile(sessionId, id)',
  "const uploading = files.some((file) => file.status === 'uploading') || sharedPendingCount > 0",
  'expandedRef.current = value setExpanded(value) sessionDraftCache.patch(draftId, { expanded: value })',
  'const mediaSendRev = draftId ? sessionDraftCache.captureRevision(draftId) : 0',
  'onAccepted: () => { textCleared = clearSentDraft ? clearSentDraft(sendRev) : true mediaCleared = draftId ? sessionDraftCache.clearIfRevision(draftId, mediaSendRev) : true },',
  'const created = imageFiles.map((file) => draftImageOf(file))',
  'sessionDraftCache.prune(archived, known)',
  // P1 #1: review mode locks geometry updates, refitGeometry/Settings maxCells,
  // sidebar grid picker, gutters, and display layout persistence.
  'if (!canMutateLayout(mode)) return saveLayout({',
  'open: !locked && pickOpen,',
  'if (locked && drag.current !== null) stop(false)',
  'if (ratios.length < 2) return null if (locked) return null',
  // P1 #2: entering review mode invalidates in-flight createChat generations.
  "if (getMode() === 'review') invalidateDrafts()",
  'if (!canCommitChatCreation(generation, draftGeneration.current[index], getMode())) {',
  // P1 #3: review mode filters archived Sessions from pending and review state.
  'if (pendingOf(statusMap, id) && !isArchivedSession(archived, id)) ids.push(id)',
  'return pruneReviewArchived(prev, filter, now)',
]

describe('split-cell wiring', () => {
  const source = normalize(SOURCE)

  for (const fragment of WIRING) {
    it(`keeps ${fragment} exactly once`, () => {
      assert.equal(
        occurrences(source, fragment),
        1,
        `src/client.js must carry ${JSON.stringify(fragment)} exactly once`,
      )
    })
  }

  it('keeps the reshape hook above the single-track early return', () => {
    const hook = source.indexOf(
      'useEffect(() => { if (drag.current !== null && drag.current.ratios.length !== ratios.length) stop(false)',
    )
    const earlyReturn = source.indexOf('if (ratios.length < 2) return null')
    assert.ok(hook >= 0 && earlyReturn > hook)
  })

  it('keeps reasoning in the process group instead of dropping it', () => {
    // PR #3 merged the contributor's tool-only body. This fails if that step
    // comes back: a reasoning-only group must render, not return null.
    assert.equal(occurrences(source, 'if (toolItems.length === 0) return null'), 0)
    assert.equal(occurrences(source, 'toolItems'), 0)
    assert.ok(source.includes('data-dsws-reasoning-row'))
  })

  it('creates an empty-cell chat only after the explicit action', () => {
    // PR #4 minted a Session as soon as an empty tile rendered. The creation
    // effect, the client-side operation key and the auto-create component must
    // all stay gone.
    assert.equal(occurrences(source, 'creationKey'), 0)
    assert.equal(occurrences(source, 'NewChatCell'), 0)
    assert.equal(occurrences(source, 'useEffect(() => { if (!ready) return undefined'), 0)
    // No occupied-slot early return and no persisted clear: the generation token
    // decides, and the tile keeps its Session until the replacement exists.
    assert.equal(occurrences(source, 'if (current?.id) return prev'), 0)
    assert.equal(
      occurrences(
        source,
        "next[index] = current.t === 'workspace' ? { ...current, id: null } : null",
      ),
      0,
    )
  })

  it('clears a tile on the picker clear instead of creating a chat', () => {
    assert.equal(occurrences(source, 'setCell(i, clearedCell(cell))'), 1)
  })

  it('counts both axis drags instead of storing one boolean', () => {
    const fragment =
      'onDraggingChange: (active) => setDragging((count) => Math.max(0, count + (active ? 1 : -1)))'
    assert.equal(occurrences(source, fragment), 2)
  })

  it('locks both horizontal and vertical gutters in review mode', () => {
    assert.equal(occurrences(source, "locked: mode === 'review', onChange: update"), 2)
  })

  it('guards both updateGeometry and refitGeometry against review-mode layout mutation', () => {
    const layoutStore = normalize(
      readFileSync(
        join(
          import.meta.dirname,
          '..',
          'packages',
          'dsh-workspace-split',
          'src',
          'layout-store.js',
        ),
        'utf8',
      ),
    )
    assert.equal(occurrences(layoutStore, 'if (!canMutateLayout(getMode())) return'), 2)
  })

  it('goes red when the wiring is reverted', () => {
    // Same normalization, one revert: this is the failure the guard exists for.
    const reverted = source.replace('onMouseDown: activate', 'onMouseDown: onActivate')
    assert.equal(occurrences(reverted, 'onMouseDown: activate'), 0)
    // The import line carries the identifier but not the call, so the call-shaped
    // fragment cannot be satisfied by an import alone.
    const withoutCall = source.replace('acknowledgeUnread(uiSession, sid)', '')
    assert.equal(occurrences(withoutCall, 'acknowledgeUnread(uiSession, sid)'), 0)
  })
})
