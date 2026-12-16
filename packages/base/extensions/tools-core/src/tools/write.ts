import { type Bytes, supportsBoundCreate, type ToolResult } from '@agnes/extension-api'
import { defineTool } from '@agnes/plugin-runtime'
import type { LspSessions } from '../../../lsp/src/registry.js'
import type { FileChangeRecorder } from '../file-change.js'
import { fsFailure, notObservedText, shellWritePreview } from '../guards/feedback.js'
import { withFileLock } from '../guards/mutation-queue.js'
import { ABSENT, observe, observedVersion, UNKNOWN_VERSION, versionOf } from '../guards/observed.js'
import { osWriteFailure } from '../guards/os-write-errors.js'
import { looksTruncated } from '../guards/truncation.js'
import { usesCrlf, writeContent } from '../line-endings.js'
import { normalizeWorkspacePath } from '../paths.js'
import { isAttestedPreEffect } from './hidden-paragraphs.js'
import { withLspNote } from './lsp-note.js'
import { MAX_READ_BYTES } from './read.js'
import { WriteParams } from './schemas.js'

const dec = new TextDecoder('utf-8', { ignoreBOM: true })
const enc = new TextEncoder()

const WRITE_HEAD = 'Create or overwrite a file with the given content. '
// Bench build only: the Group A ablation (arm D) measures the tool without this advice
// (`tools.eval_tweaks: [no-write-chunk-advice]`).
const WRITE_CHUNK_ADVICE =
  'For large generated files, first write a small valid scaffold with unique section markers, then fill the sections with multiple edit calls. Aim for at most 8 KiB of generated content per call to avoid model output truncation; do not generate a whole large file in one call. '
const WRITE_TAIL =
  'Read a nonempty file in this session before overwriting it, or use edit with a unique search string. Overwriting an existing file is destructive, and content that looks like a partial copy of what is already there is refused rather than written.'

export function createWriteTool(record?: FileChangeRecorder, lsp?: LspSessions, noChunkAdvice = false) {
  return defineTool({
    name: 'write',
    description: `${WRITE_HEAD}${noChunkAdvice ? '' : WRITE_CHUNK_ADVICE}${WRITE_TAIL}`,
    parameters: WriteParams,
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
      // Keyed on the resolved path rather than on the argument: `a.ts` and `/work/proj/a.ts` are one
      // file, and two spellings taking two locks is the same as taking no lock at all.
      const resource = await ctx.fs.resolveResource?.(args.path)
      const abs = resource ?? normalizeWorkspacePath(args.path, ctx.cwd).abs
      const target = resource ?? args.path
      const wrote: { text?: string } = {}
      const result = await withFileLock<ToolResult>(abs, async () => {
        let old = ''
        let oldBytes: Bytes = new Uint8Array()
        let currentVersion: string | undefined
        let writtenVersion: string
        let existed = true
        try {
          const read = await ctx.fs.readVersioned?.(target)
          currentVersion = read?.version
          oldBytes = read?.bytes ?? (await ctx.fs.read(target))
          old = dec.decode(oldBytes)
        } catch (e) {
          if (e instanceof TypeError) throw e
          // Only "the file is not there" means a new file. A permission error, a directory, or a
          // refusal from the sandbox arriving here as "no previous content" would switch the
          // truncation guard off on precisely the reads that failed for a reason, and the overwrite
          // would go ahead against a file nobody could look at. Anything else is a failed call.
          if ((e as { code?: string }).code !== 'ENOENT')
            return fsFailure(ctx, 'write before writing', args.path, e)
          existed = false
        }
        const seen = observedVersion(ctx.session.key, abs)
        if (existed && oldBytes.length > 0 && seen === undefined)
          return {
            content: [
              {
                type: 'text',
                text: notObservedText('write', args.path),
              },
            ],
            isError: true,
            details: { code: 'FS_NOT_OBSERVED', path: args.path },
          }
        if (seen !== undefined) {
          const now = existed
            ? seen.startsWith('sha256:')
              ? await versionOf(ctx, target, oldBytes, MAX_READ_BYTES)
              : (currentVersion ?? (await versionOf(ctx, target, oldBytes, MAX_READ_BYTES)))
            : ABSENT
          if (seen === UNKNOWN_VERSION || now === undefined || now !== seen) {
            const preview =
              seen !== UNKNOWN_VERSION && existed
                ? shellWritePreview(ctx, oldBytes, old, currentVersion)
                : undefined
            return {
              content: [
                {
                  type: 'text',
                  text: preview
                    ? `write refused (stale read): the file changed. Nothing was written. A shell ran recently in this session. Read the file again before submitting merged content. Current file (JSON string):`
                    : `write refused (stale read): ${args.path} ${seen === UNKNOWN_VERSION || now === undefined ? 'could not be verified since you last read it' : 'changed after you last read it'} - another session, a shell command or an external process modified it, and writing now would discard those changes. Read the file again, merge your intended change into the current content, then write; or use edit to change only the part you mean to.`,
                },
                ...(preview ? [{ type: 'text' as const, text: preview }] : []),
              ],
              isError: true,
              details: { code: 'FS_STALE_VERSION', path: args.path },
            }
          }
        }
        const content = writeContent(target, args.content, old)
        const after = enc.encode(content)
        const t = looksTruncated(old, content, { allowShrink: args.allowShrink === true, path: target })
        if (t.truncated)
          return {
            content: [
              {
                type: 'text',
                // Only a size refusal can be confirmed; an unbalanced rewrite is not made whole by
                // saying it was meant, so its message does not offer the flag.
                text:
                  t.kind === 'shrink'
                    ? `write refused (truncation guard): ${t.reason}. Nothing was written. If the file is meant to shrink this much (a section deleted, a merge conflict resolved), resend the same write with allowShrink: true. If the rest of the file should stay, re-emit the full intended content, or use edit to change only the part you mean to.`
                    : `write refused (truncation guard): ${t.reason}, which the original did not leave open - this is what a cut-off rewrite looks like. Nothing was written. Re-emit the full intended content, or use edit to change only the part you mean to.`,
              },
            ],
            isError: true,
            details: { code: 'FS_TRUNCATION_GUARD' },
          }
        try {
          if (!ctx.fs.writeVersioned || (existed && currentVersion === undefined))
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: 'Verified write unavailable on this filesystem. Read the file again using a provider that supports conditional writes.',
                },
              ],
              details: { code: 'FS_STALE_VERSION', path: args.path },
            }
          writtenVersion =
            !existed && resource !== undefined && supportsBoundCreate(ctx.fs)
              ? await ctx.fs.writeVersioned(target, after, null, args.path)
              : await ctx.fs.writeVersioned(existed ? target : args.path, after, currentVersion ?? null)
        } catch (e) {
          const code = (e as { code?: string } | null)?.code
          const uncertain = ['ESTALE', 'EEXIST', 'ENOENT', 'FS_WRITE_OUTCOME_UNKNOWN'].includes(code ?? '')
          if (uncertain) observe(ctx.session.key, abs, UNKNOWN_VERSION)
          if (ctx.signal.aborted || e instanceof TypeError) throw e
          if (code === 'FS_STALE_VERSION')
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: 'File changed during write admission. Read the file again and merge the current content.',
                },
              ],
              details: { code: 'FS_STALE_VERSION', path: args.path },
            }
          if (uncertain) {
            const cause = (e as { cause?: { code?: unknown } }).cause?.code
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: 'Write outcome unknown. Verify file state and any renamed file before retrying.',
                },
              ],
              details: {
                code: 'FS_WRITE_OUTCOME_UNKNOWN',
                path: args.path,
                ...(typeof cause === 'string' && /^E[A-Z0-9_]{1,32}$/.test(cause) ? { errno: cause } : {}),
              },
            }
          }
          const refused = osWriteFailure(e, args.path)
          if (refused) return refused
          // A file the fence lets the model read but not replace fails here, not at the read above.
          // Left to propagate, a refusal that wrote nothing would reach the model as a call whose
          // outcome is unknown, and nothing in it would say the policy said no.
          if (!isAttestedPreEffect(e) || (e as { code?: string }).code !== 'E_FS_DENIED') throw e
          return fsFailure(ctx, 'write before writing', args.path, e)
        }
        if (record)
          try {
            await record(
              {
                operation: 'write',
                path: target,
                before: oldBytes,
                after,
                existed,
              },
              ctx,
            )
          } catch {
            // A completed write stays completed if a bounded review receipt cannot be recorded.
            ctx.log.warn('File review receipt unavailable', { operation: 'write' })
          }
        // What was just written is what this session now knows of the file.
        observe(ctx.session.key, abs, (await versionOf(ctx, target, after, MAX_READ_BYTES)) ?? writtenVersion)
        wrote.text = content
        return {
          content: [
            {
              type: 'text',
              text: `${existed ? 'overwrote' : 'created'} ${args.path} (${content.length} chars${usesCrlf(content) ? ', CRLF line endings' : ''})`,
            },
          ],
          details: { path: args.path, bytes: after.byteLength },
        }
      })
      return wrote.text === undefined ? result : withLspNote(lsp, ctx, abs, wrote.text, result)
    },
  })
}
export const writeTool = createWriteTool()
