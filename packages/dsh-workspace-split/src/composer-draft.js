/**
 * Composer draft pure helpers and per-instance draft identity counters.
 *
 * Extracted from `client.js` so attachment encoding, error formatting,
 * drag/caret utilities, and per-instance draft entry ID generators are
 * independently testable and never leak counters across plugin lifecycles.
 */

import { IMAGE_INTAKE_LIMITS, dataUrlPayload, filePart } from './composer-images.js'

/** Debounce interval for flushing typed text drafts to browser storage. */
export const DRAFT_SAVE_DEBOUNCE_MS = 250

/** Precheck cap for generic attachments; the Host still owns the real budget. */
export const FILE_INTAKE_MAX = 20

/**
 * Read one image File as canonical base64 (no `data:` prefix).
 *
 * FileReader's data URL is the browser's native encoder; decoding the bytes by
 * hand would put a large image's byte loop on the main thread.
 * @param file - browser File.
 * @returns base64 payload for the prompt part.
 */
export function readFileBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      try {
        resolve(dataUrlPayload(reader.result))
      } catch (failure) {
        reject(failure)
      }
    }
    reader.onerror = () => reject(reader.error ?? new Error('image read failed'))
    reader.readAsDataURL(file)
  })
}

/**
 * One readable line for a RemoteFailure.
 *
 * The RPC answers `{ ok: false, error: { code, message } }`; the old code
 * swallowed that result entirely, so a refused prompt looked like a sent one.
 * Both halves are shown: the code is what a reader can quote in a bug report,
 * the message is what says why.
 * @param error - RemoteFailure, or undefined.
 * @returns `code: message`, whichever halves exist.
 */
export function remoteFailureText(error) {
  if (error === undefined || error === null) return ''
  if (typeof error === 'string') return error
  const code = error.code === undefined ? '' : String(error.code)
  const message = error.message === undefined ? '' : String(error.message)
  if (code === '' && message === '') return String(error)
  return message === '' ? code : `${code === '' ? '' : `${code}: `}${message}`
}

/** Message of a thrown value, for a composer error line. */
export function thrownText(failure) {
  return failure instanceof Error ? failure.message : String(failure)
}

/** Revoke one draft preview URL (a no-op for the missing-URL fallback). */
export function releaseDraftImage(image) {
  if (typeof image?.url === 'string' && image.url.startsWith('blob:')) {
    URL.revokeObjectURL(image.url)
  }
}

/**
 * Local copy for a file the intake refused.
 *
 * A refused drop must explain itself: silently ignoring a file is what made the
 * missing image support look like a broken picker. Bytes and pixels are not
 * checked here — the Host owns those limits and its refusal is shown verbatim.
 * @param rejection - `{ reason, name }` from `intakeImages`.
 * @param t - i18n lookup function.
 * @returns the message the composer shows.
 */
export function imageRejectText(rejection, t) {
  if (rejection?.reason === 'too-many') {
    return t('composer.image.tooMany', { count: IMAGE_INTAKE_LIMITS.maxImages })
  }
  return t('composer.image.unsupported', { name: rejection?.name ?? '' })
}

/** Whether a drag carries files, so a session drag keeps its own drop effect. */
export function hasFilePayload(dataTransfer) {
  if (dataTransfer === null || dataTransfer === undefined) return false
  if (dataTransfer.types === undefined) return true
  return Array.from(dataTransfer.types).includes('Files')
}

/**
 * Write pasted text at the caret after image intake claimed the paste event.
 *
 * The browser's default paste is prevented when the clipboard also held images,
 * so the text half must be written by hand or it would be dropped. The caret is
 * restored on the next frame because React rewrites the textarea's value.
 * @param area - the textarea element.
 * @param text - pasted plain text.
 * @param onChange - draft text setter.
 */
export function insertAtCaret(area, text, onChange) {
  if (area === null || area === undefined) return
  const start = area.selectionStart ?? area.value.length
  const end = area.selectionEnd ?? start
  onChange(`${area.value.slice(0, start)}${text}${area.value.slice(end)}`)
  requestAnimationFrame(() => {
    const at = start + text.length
    try {
      area.setSelectionRange(at, at)
    } catch {}
  })
}

/** Abort every in-flight upload controller tracked for one composer. */
export function abortDraftControllers(controllersMap) {
  for (const controller of controllersMap.values()) controller.abort()
  controllersMap.clear()
}

/** Promote one uploading draft file row into a ready receipt entry. */
export function toReadyDraftEntry(entry, result) {
  return {
    ...entry,
    status: 'ready',
    receiptId: result.value.receiptId,
    progress: result.value.file?.bytes ?? entry.size,
  }
}

/** Convert ready draft file rows into Host prompt file parts. */
export function readyFileParts(files) {
  return files
    .filter((file) => file.status === 'ready')
    .map((file) => filePart(file.receiptId))
    .filter((part) => part !== null)
}

/** Human-readable byte count for a draft file row. */
export function formatFileSize(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value <= 0) return '0 B'
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`
  return `${(value / (1024 * 1024)).toFixed(1)} MiB`
}

/** Upload state of one generic-file draft row. */
export function fileMetaText(file, t) {
  if (file.status === 'error') return t('composer.file.failed')
  if (file.status === 'uploading') {
    return t('composer.file.progress', {
      loaded: formatFileSize(file.progress),
      total: formatFileSize(file.total || file.size),
    })
  }
  return formatFileSize(file.size)
}

/**
 * Per-instance monotonic ID generators for draft images, file rows, and tile
 * upload owners (replacing module-level mutable counters).
 */
export function createDraftIdCounters() {
  let draftImageSeq = 0
  let draftFileSeq = 0
  let draftOwnerSeq = 0

  /**
   * Draft entry for one accepted image file.
   *
   * The preview URL is created once, when the file joins the draft: a `blob:`
   * URL stays alive until revoked, so its owner must be the entry that gets
   * removed (or the unmount cleanup) rather than a render function that runs
   * again.
   * @param file - browser File.
   * @returns draft image record.
   */
  const draftImageOf = (file) => {
    draftImageSeq += 1
    let url = ''
    if (typeof URL.createObjectURL === 'function') {
      try {
        url = URL.createObjectURL(file)
      } catch {
        url = ''
      }
    }
    return {
      id: `draft-image-${draftImageSeq}`,
      file,
      name: typeof file.name === 'string' ? file.name : '',
      url,
    }
  }

  const nextDraftOwnerId = () => {
    draftOwnerSeq += 1
    return `draft-owner-${draftOwnerSeq}`
  }

  const createDraftFileEntries = (accepted, controllersMap) =>
    accepted.map((file) => {
      draftFileSeq += 1
      const controller = new AbortController()
      const entry = {
        id: `draft-file-${draftFileSeq}`,
        file,
        name: typeof file.name === 'string' && file.name !== '' ? file.name : 'file',
        size: Number(file.size) || 0,
        status: 'uploading',
        progress: 0,
        total: Number(file.size) || 0,
        receiptId: '',
        error: '',
        controller,
      }
      controllersMap.set(entry.id, controller)
      return entry
    })

  return { draftImageOf, nextDraftOwnerId, createDraftFileEntries }
}
