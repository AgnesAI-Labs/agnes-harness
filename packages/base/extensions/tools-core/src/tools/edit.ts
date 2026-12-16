import type { ToolResult } from '@agnes/extension-api'
import { defineTool } from '@agnes/plugin-runtime'
import type { LspSessions } from '../../../lsp/src/registry.js'
import type { FileChangeRecorder } from '../file-change.js'
import { failureCode, fsFailure } from '../guards/feedback.js'
import { withFileLock } from '../guards/mutation-queue.js'
import { observe, observedVersion, UNKNOWN_VERSION, versionOf } from '../guards/observed.js'
import { osWriteFailure } from '../guards/os-write-errors.js'
import { crlf, usesCrlf } from '../line-endings.js'
import { normalizeWorkspacePath } from '../paths.js'
import { editFailure, mismatchFeedback } from './edit-feedback.js'
import { matchEdit } from './edit-match.js'
import {
  EDIT_UNSUPPORTED_TEXT,
  type ExactOutcome,
  exactFailure,
  isAttestedPreEffect,
  isHiddenParagraphs,
  refusalCode,
  replaceOneByOne,
} from './hidden-paragraphs.js'
import { withLspNote } from './lsp-note.js'
import { isBinary, MAX_READ_BYTES } from './read.js'
import { EditParams, parseEdits } from './schemas.js'

// Keep the BOM in the decoded text so an unrelated edit preserves it on writeback.
const dec = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const enc = new TextEncoder()

const EDIT_HEAD_LOGICAL =
  'Replace unique text in the current file. Exact matches take priority, then whole lines with whitespace or common indentation differences. Use edits with oldText/newText, or old_string/new_string for a single replacement. Put several edits to one file in one call. Edits apply in sequence to the intermediate content: a later edit sees earlier replacements. Combine repeated changes to the same region where possible. Each oldText must identify one location; include enough surrounding lines to make it unique.'
const EDIT_HEAD =
  'Replace unique text in the current file. Exact matches take priority, then whole lines with whitespace or common indentation differences. Use edits with oldText/newText, or old_string/new_string for a single replacement. Each oldText must identify one location in the current file content - include surrounding lines when a short string would match more than once - and the edits are applied in the order given.'
// Bench build only: dropped by `tools.eval_tweaks: [no-write-chunk-advice]` (Group A ablation, arm D).
const EDIT_CHUNK_ADVICE =
  ' Build large generated files incrementally: aim for at most 8 KiB of new content per call, preserve the rest of the file, and split larger additions across multiple calls.'

export function createEditTool(
  record?: FileChangeRecorder,
  lsp?: LspSessions,
  logicalChanges = false,
  noChunkAdvice = false,
) {
  return defineTool({
    name: 'edit',
    description: `${logicalChanges ? EDIT_HEAD_LOGICAL : EDIT_HEAD}${noChunkAdvice ? '' : EDIT_CHUNK_ADVICE}`,
    parameters: EditParams,
    meta: {
      paths: [{ arg: 'path', access: 'write' }],
      isReadOnly: false,
      isDestructive: true,
      isConcurrencySafe: false,
      isOpenWorld: false,
      replay: 'idempotent',
      costHint: {},
      deferLoading: false,
      requiresApproval: 'destructive',
    },
    execute: async (args, ctx): Promise<ToolResult> => {
      const { edits, index } = parseEdits(args)
      if (!edits)
        return editFailure(
          ctx,
          'FS_INVALID_EDIT',
          'invalid_args',
          index,
          false,
          'Supply an edits array or one old_string/new_string pair. Each edit needs one nonempty search string and one replacement.',
        )
      // Keyed on the resolved path rather than on the argument: `a.ts` and `/work/proj/a.ts` are one
      // file, and two spellings taking two locks is the same as taking no lock at all.
      const resource = await ctx.fs.resolveResource?.(args.path)
      const abs = resource ?? normalizeWorkspacePath(args.path, ctx.cwd).abs
      const target = resource ?? args.path
      const wrote: { text?: string } = {}
      const result = await withFileLock<ToolResult>(abs, async () => {
        let bytes: Uint8Array
        let currentVersion: string | undefined
        let writtenVersion: string | undefined
        try {
          const read = await ctx.fs.readVersioned?.(target)
          currentVersion = read?.version
          bytes = read?.bytes ?? (await ctx.fs.read(target))
        } catch (e) {
          if (e instanceof TypeError) throw e
          const result = await fsFailure(ctx, 'edit', args.path, e)
          const feedback = {
            category: 'invalid_args',
            index: null,
            written: false,
            hint: 'Check the requested path and read access before retrying.',
          }
          return {
            ...result,
            content: [...result.content, { type: 'text', text: JSON.stringify(feedback) }],
            structured: feedback,
          }
        }
        // Decoding bytes that are not text and writing the decoded form back replaces every invalid
        // sequence with U+FFFD, which destroys the file while reporting success.
        if (isBinary(bytes))
          return editFailure(
            ctx,
            'FS_BINARY',
            'invalid_args',
            null,
            false,
            `edit refused: binary file (${bytes.byteLength} bytes); use a format-aware tool or ask for a text version.`,
          )
        let original: string
        try {
          original = dec.decode(bytes)
        } catch {
          return editFailure(
            ctx,
            'FS_ENCODING',
            'invalid_args',
            null,
            false,
            'edit failed: file is not valid UTF-8; inspect its encoding with shell and convert a copy to UTF-8 before editing.',
          )
        }
        let text = original
        const planned: { oldText: string; newText: string; at: number }[] = []
        const normalize = usesCrlf(original) ? crlf : (value: string) => value
        for (const [i, e] of edits.entries()) {
          const match = matchEdit(text, normalize(e.oldText), normalize(e.newText))
          const { count: n, lines, oldText, newText, at } = match
          planned.push({ oldText, newText, at })
          if (n === 0) {
            const seen = observedVersion(ctx.session.key, abs)
            const now = seen?.startsWith('sha256:')
              ? await versionOf(ctx, target, bytes, MAX_READ_BYTES)
              : currentVersion
            const stale =
              seen !== undefined && seen !== UNKNOWN_VERSION && now !== undefined && seen !== now
                ? ' File changed since the session last read it; read the current range and merge your change.'
                : ''
            const earlier =
              i > 0 && original.includes(oldText)
                ? ' Text already replaced by an earlier edit in this same call; later edits must target the intermediate content. Candidate excerpts below show that intermediate content, not the on-disk file.'
                : ''
            return editFailure(
              ctx,
              'FS_EDIT_NOT_FOUND',
              'not_found',
              i,
              false,
              `edit ${i + 1}: oldText not found.${stale}${earlier} No edits from this call were written; correct and resend the whole batch.\n${mismatchFeedback(ctx, text, oldText)}`,
            )
          }
          if (n > 1)
            return editFailure(
              ctx,
              'FS_AMBIGUOUS_EDIT',
              'ambiguous',
              i,
              false,
              `edit ${i + 1}: ambiguous (${n} matches); match start lines: ${lines.join(', ')}${n > lines.length ? ' (first 20 shown)' : ''}. Include distinguishing surrounding lines in oldText. No edits from this call were written; resend the whole batch.`,
            )
          text = text.slice(0, at) + newText + text.slice(at + oldText.length)
        }
        let exact: ExactOutcome | undefined
        try {
          if (currentVersion !== undefined && ctx.fs.writeVersioned)
            writtenVersion = await ctx.fs.writeVersioned(target, enc.encode(text), currentVersion)
          else if (observedVersion(ctx.session.key, abs) !== undefined) await ctx.fs.write(target, text)
          else
            return editFailure(
              ctx,
              'FS_NOT_OBSERVED',
              'not_read',
              null,
              false,
              'This provider lacks conditional edits. Read the file in this session before editing.',
            )
        } catch (e) {
          if (ctx.signal.aborted || e instanceof TypeError) throw e
          if (failureCode(e, '') === 'FS_STALE_VERSION')
            return editFailure(
              ctx,
              'FS_STALE_VERSION',
              'write_failed',
              null,
              false,
              'File changed during edit admission. Review the current text and resend the batch.',
            )
          const refused = osWriteFailure(e, args.path)
          if (refused) return refused
          // A memory file that hides paragraphs refuses the whole-file write that would drop them.
          // Every edit has matched the visible content above, so they go through one by one.
          if (isHiddenParagraphs(e)) {
            if (!ctx.fs.replaceExact)
              return editFailure(ctx, refusalCode(e), 'write_failed', null, false, EDIT_UNSUPPORTED_TEXT)
            exact = await replaceOneByOne(ctx, target, planned, bytes)
            if (exact.applied.length === 0) return exactFailure(ctx, exact, planned.length)
            if (exact.failure) {
              text = original
              for (const index of exact.applied) {
                const { oldText, newText, at } = planned[index]!
                text = text.slice(0, at) + newText + text.slice(at + oldText.length)
              }
            }
          } else {
            const code = failureCode(e, 'FS_WRITE_FAILED')
            if (isAttestedPreEffect(e)) {
              if (code !== 'E_FS_DENIED') throw e
              return editFailure(
                ctx,
                code,
                'write_failed',
                null,
                false,
                'edit denied by file policy; choose an allowed path or ask the user to change the workspace/access policy; read the file before retrying.',
              )
            }
            const hint =
              'edit failed while writing the batch; inspect the file with read and check write access before retrying. A backend failure may have written partial content.'
            throw Object.assign(
              new Error(
                `${code}: ${JSON.stringify({ category: 'write_failed', index: null, written: 'unknown', hint })}`,
              ),
              { code },
            )
          }
        }
        if (record)
          try {
            await record(
              { operation: 'edit', path: target, before: bytes, after: enc.encode(text), existed: true },
              ctx,
            )
          } catch {
            // A completed write stays completed if a bounded review receipt cannot be recorded.
            ctx.log.warn('File review receipt unavailable', { operation: 'edit' })
          }
        // An edit is never refused for a file that changed: its oldText must still match, which is
        // the check, and refusing here would make two sessions editing different parts of one file
        // fail each other. It does record what it wrote, so a later `write` of this session compares
        // against the file as this edit left it.
        observe(
          ctx.session.key,
          abs,
          (await versionOf(ctx, target, enc.encode(text), MAX_READ_BYTES)) ??
            writtenVersion ??
            UNKNOWN_VERSION,
        )
        if (exact?.failure) return exactFailure(ctx, exact, planned.length)
        const delta = text.split('\n').length - original.split('\n').length
        wrote.text = text
        return {
          content: [
            {
              type: 'text',
              text: `applied ${edits.length} edit(s) to ${args.path} (${delta >= 0 ? '+' : ''}${delta} lines)`,
            },
          ],
          details: { path: args.path, bytes: enc.encode(text).byteLength },
        }
      })
      return wrote.text === undefined ? result : withLspNote(lsp, ctx, abs, wrote.text, result)
    },
  })
}
export const editTool = createEditTool()
