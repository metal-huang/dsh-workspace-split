/**
 * Mirror row between the cell draft and the main composer's draft.
 *
 * The split cell and the main conversation are two different composers over the
 * same Session. The native composer owns a richer draft (chips, quotes,
 * attachments) that this cell cannot represent, so the mirror only ever reads
 * the plain-text projection (`state.draft`) and writes to exactly one side per
 * action:
 *
 * - `pull` (A, main -> cell): the main draft is non-empty and the cell does not
 *   already contain it; the row offers to copy the main text into the cell.
 * - `push` (B, cell -> main): the main draft is empty and the cell has text; the
 *   row offers to send the cell text to the main composer, which accepts it only
 *   while its input is empty (so it can never clobber it).
 *
 * Because "main non-empty" and "main empty" are exclusive, at most one action
 * is offered at a time. Pull is also idempotent: once the cell already holds the
 * main text as a whole segment (e.g. after a prior pull), no further pull is
 * offered, so repeat clicks cannot append the same text twice. Keeping these
 * decisions pure lets them be tested without a live Session.
 */

const ELLIPSIS = '…'
const DEFAULT_MAX = 40

/**
 * One-line preview of a draft for the mirror row.
 *
 * Newlines and runs of whitespace collapse to single spaces so a multi-line
 * draft still reads as one caption; the text then truncates to `max` characters
 * with an ellipsis. Anything that is not a non-blank string yields ''.
 * @param text - draft text (any value; non-strings are treated as empty).
 * @param max - maximum characters to keep before the ellipsis.
 * @returns the flattened, truncated preview.
 */
export function previewDraft(text, max = DEFAULT_MAX) {
  if (typeof text !== 'string') return ''
  const flat = text.replace(/\s+/gu, ' ').trim()
  if (flat === '') return ''
  const limit = Number.isInteger(max) && max > 0 ? max : DEFAULT_MAX
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}${ELLIPSIS}`
}

/**
 * Whether the cell draft already contains the main draft as a whole segment.
 *
 * Used to keep pull idempotent. Compared after trimming both sides, so a pull
 * that appended `cell + "\n\n" + main` is recognised on the next call. A bare
 * `endsWith` would also match a coincidental suffix ("abc" ends with "bc"), so
 * the suffix must start at the beginning or right after whitespace — i.e. it is
 * a whole line/paragraph, not a fragment of a word.
 * @param cellDraft - the cell's current text.
 * @param mainDraft - the main composer's plain-text draft.
 * @returns true when the cell already carries the main text as a whole segment.
 */
export function cellContainsMain(cellDraft, mainDraft) {
  const cell = typeof cellDraft === 'string' ? cellDraft.trim() : ''
  const main = typeof mainDraft === 'string' ? mainDraft.trim() : ''
  if (cell === '' || main === '') return false
  if (cell === main) return true
  if (!cell.endsWith(main)) return false
  const before = cell.charAt(cell.length - main.length - 1)
  return before === '' || /\s/u.test(before)
}

/**
 * Which mirror action, if any, the row should offer.
 *
 * Matrix:
 * - main blank and cell blank            -> null   (nothing to mirror)
 * - main non-blank and cell already has it -> null (pull is idempotent)
 * - main non-blank and different         -> 'pull' (main -> cell)
 * - main blank and cell non-blank        -> 'push' (cell -> main)
 *
 * A non-string draft counts as blank. Whitespace-only drafts count as blank so
 * a stray spaces-only draft never offers an action.
 * @param mainDraft - the main composer's plain-text draft.
 * @param cellDraft - the cell's current text.
 * @returns 'pull', 'push', or null.
 */
export function mirrorAction(mainDraft, cellDraft) {
  const main = typeof mainDraft === 'string' ? mainDraft : ''
  const cell = typeof cellDraft === 'string' ? cellDraft : ''
  if (main.trim() !== '') {
    if (cellContainsMain(cell, main)) return null
    return 'pull'
  }
  return cell.trim() !== '' ? 'push' : null
}

/**
 * i18n key for a push result, or null when the push succeeded.
 *
 * The three failure modes are distinct on purpose: a missing/throwing service
 * (`undefined`) is not the same as the main input already holding text
 * (`preserved`), and neither is the same as a busy/blocked input (`blocked`).
 * @param result - DraftInitializationResult, or undefined when unavailable.
 * @returns a translation key, or null for 'applied'.
 */
export function pushOutcomeMessageKey(result) {
  if (result === 'applied') return null
  if (result === 'preserved') return 'composer.mirror.importBlocked'
  if (result === 'blocked') return 'composer.mirror.importBusy'
  return 'composer.mirror.importUnavailable'
}

/**
 * Reconcile a push-failure notice after a draft or mirror-action change.
 *
 * A failure notice describes why one `push` attempt was rejected against the
 * main draft present then. Once `mainDraft` changes or the offered action
 * switches (`push` <-> `pull` / `null`), the notice is stale and must clear so
 * emptying the main composer later never resurrects an old error.
 * @param notice - currently stored failure message, or ''.
 * @param prev - previous `{ mainDraft, action }` observation.
 * @param next - current `{ mainDraft, action }` observation.
 * @returns the notice to keep, or '' once invalidated.
 */
export function nextMirrorNotice(notice, prev, next) {
  if (typeof notice !== 'string' || notice === '') return ''
  if (!prev || !next) return ''
  return prev.mainDraft === next.mainDraft && prev.action === next.action ? notice : ''
}
