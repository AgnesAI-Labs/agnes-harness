import { type ValidationError, validateAgainst } from '@agnes/protocol-validation'
import {
  type SessionWorkspaceChangeSummaryParams,
  SessionWorkspaceChangeSummaryResult,
  SessionWorkspaceChangesResult,
} from '../gen/ts/agnes-v1.js'

type Mode = SessionWorkspaceChangeSummaryParams['mode']
type SummaryCheck =
  | { ok: true; result: SessionWorkspaceChangeSummaryResult }
  | { ok: false; errors?: ValidationError[] }

const encoder = new TextEncoder()
const maxWorkspaceChangesBytes = 750 * 1024

function hasUniqueWorkspacePaths(files: readonly { path: string }[]): boolean {
  const paths = new Set<string>()
  for (const file of files) {
    if (!file) return false
    const { path } = file
    // The Worker retains only canonical relative paths and measures length in UTF-16.
    if (
      paths.has(path) ||
      path.length > 4096 ||
      path.includes('\\') ||
      path.includes('\0') ||
      /^[A-Za-z]:/.test(path) ||
      path.split('/').some((part) => part === '' || part === '.' || part === '..')
    )
      return false
    paths.add(path)
  }
  return true
}

export function validateWorkspaceChangeSummary(reply: unknown, mode: Mode): SummaryCheck {
  const validation = validateAgainst<SessionWorkspaceChangeSummaryResult>(
    SessionWorkspaceChangeSummaryResult,
    reply,
  )
  if (!validation.ok) return validation
  const result = validation.value
  if (
    result.mode !== mode ||
    (result.mode === 'marks' &&
      (result.count !== result.files.length || !hasUniqueWorkspacePaths(result.files)))
  )
    return { ok: false }
  return { ok: true, result }
}

/** Only project a response to a known unfiltered session changes request. */
export function projectWorkspaceChangeSummary(reply: unknown, mode: Mode): SummaryCheck {
  const validation = validateAgainst<SessionWorkspaceChangesResult>(SessionWorkspaceChangesResult, reply)
  if (!validation.ok) return validation
  const result = validation.value
  const { files, fromSeq, toSeq, truncated, unrecorded, revision } = result
  if (
    result.scope !== 'session' ||
    'selected' in result ||
    (fromSeq > toSeq && !(unrecorded && files.length === 0 && fromSeq === toSeq + 1)) ||
    !hasUniqueWorkspacePaths(files)
  )
    return { ok: false }
  for (const { basis, effects } of files) {
    if (basis === 'turn' || effects.length === 0) return { ok: false }
    // The Worker can fetch the call separately when it falls before the scanned receipt window.
    for (const effect of effects) {
      if (!effect) return { ok: false }
      const { callSeq, receiptSeq, resultSeq } = effect
      if (callSeq >= receiptSeq || receiptSeq >= resultSeq || receiptSeq < fromSeq || resultSeq > toSeq)
        return { ok: false }
    }
  }
  // The Worker budgets UTF-8 JSON with an empty revision and reserves 128 bytes when clipping.
  // It retains the last file, whose final payload still has to fit the overall response limit.
  if (revision.length !== 64) return { ok: false }
  const bytesBeforeRevision = encoder.encode(JSON.stringify({ ...result, revision: '' })).byteLength
  if (
    bytesBeforeRevision + revision.length > maxWorkspaceChangesBytes ||
    (files.length !== 1 && bytesBeforeRevision > maxWorkspaceChangesBytes - 128)
  )
    return { ok: false }

  const coverage = { count: files.length, truncated, unrecorded }
  if (mode === 'count') return { ok: true, result: { mode, ...coverage } }
  const marks = files.map(({ path, kind, added, removed }) => ({
    path,
    kind,
    ...(added === undefined ? {} : { added }),
    ...(removed === undefined ? {} : { removed }),
  }))
  return { ok: true, result: { mode, ...coverage, files: marks } }
}
