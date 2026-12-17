import { createHash } from 'node:crypto'
import type { Disposer, Logger, ToolDef } from '@agnes/extension-api'
import { type Context, defineAgnesPlugin, defineTool } from '@agnes/plugin-runtime'
import { isSkillBundlePath } from '@agnes/protocol'
import { Type } from '@sinclair/typebox'
import type { SeamInitContext } from '../../../src/seam-init.js'
import { isSkillRelativePath } from './assets.js'
import { type CatalogProfile, cachedCatalog } from './catalog-budget.js'
import type { SkillInvocation } from './frontmatter.js'
import { pageText } from './page.js'

type SkillContextReturn = { sections?: Array<{ id: string; order: number; content: string }> }

export type SkillRuntimeActual = Readonly<{
  resourceId: string
  name: string
  description?: string
  revision: string
  sourceIdentity: Readonly<{ scope: string; rootKey: string; sourceId: string }>
  actual: 'ready' | 'disabled' | 'unavailable' | 'preparing' | 'degraded'
}>
export type SkillReadResult =
  | Readonly<{ ok: true; content: string; revision?: string; directory?: string }>
  | Readonly<{
      ok: false
      code: 'DISABLED' | 'UNTRUSTED_REVISION' | 'TRUST_REJECTED' | 'SHADOWED' | 'NOT_FOUND' | 'UNAUTHORIZED'
    }>
export type SkillFileReadResult =
  | Readonly<{ ok: true; content: string; mime: string }>
  | Readonly<{ ok: true; bytes: Uint8Array; mime: string; binary: true }>
  | Readonly<{
      ok: false
      code: 'DISABLED' | 'UNTRUSTED_REVISION' | 'TRUST_REJECTED' | 'SHADOWED' | 'NOT_FOUND' | 'UNAUTHORIZED'
    }>
/** Structural Host input. Base consumes it but never owns discovery, desired state, trust, or authorization. */
export type SkillRuntimeInput = Readonly<{
  list(): readonly SkillRuntimeActual[]
  /** Optional Host statistics. Neither callback receives Skill contents or prompts. */
  catalog?(sessionKey: string, visible: readonly string[]): Promise<CatalogProfile | undefined>
  used?(resourceId: string): Promise<void>
  read(resourceId: string, session: { sessionKey: string }): SkillReadResult
  readFile?(
    resourceId: string,
    expectedRevision: string,
    relativePath: string,
    session: { sessionKey: string },
  ): SkillFileReadResult
  /** Host-owned session lease boundary. Every session-scoped discovery/read must enter it. */
  runInWorkspace<T>(sessionKey: string, invoke: () => Promise<T>): Promise<T>
  /**
   * Document flags for one skill. An omitted function, or an undefined result, leaves every ready
   * skill visible. That keeps runtimes recorded before invocation flags existed unchanged.
   */
  invocation?(resourceId: string): SkillInvocation | undefined
}>
/** Safe discovery view for other bundled extensions; it deliberately has no Skill-body read port. */
export type SkillRuntimeDiscovery = Readonly<
  Pick<SkillRuntimeInput, 'list' | 'runInWorkspace' | 'invocation'>
>

/** Ready skills stay visible when flags were not recorded. A disabled or model-hidden skill does not. */
export function modelVisibleSkill(
  runtime: { invocation?(resourceId: string): SkillInvocation | undefined },
  resourceId: string,
): boolean {
  const flags = runtime.invocation?.(resourceId)
  if (flags === undefined) return true
  return flags.modelInvocable && !flags.disabled
}

const encoder = new TextEncoder()
const READ_MAX_BYTES = 32 * 1024
const meta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
  replay: 'safe' as const,
}

function active(runtime: SkillRuntimeInput): readonly SkillRuntimeActual[] {
  return runtime
    .list()
    .filter((skill) => skill.actual === 'ready' && modelVisibleSkill(runtime, skill.resourceId))
}

function utf8Bytes(text: string): number {
  return encoder.encode(text).byteLength
}

/** Model-visible skill body. The directory line replaces CLAUDE_SKILL_DIR; Agnes does not set that variable. */
export function presentSkillInstructions(
  resourceId: string,
  result: Readonly<{ content: string; revision?: string; directory?: string }>,
  listedRevision?: string,
): string {
  const revision = result.revision ?? listedRevision ?? '-'
  const directory = result.directory && result.directory.length > 0 ? result.directory : '-'
  return `resourceId: ${resourceId}\nrevision: ${revision}\ndirectory: ${directory}\n\n${result.content}`
}

function inWorkspace<T>(
  runtime: SkillRuntimeInput,
  sessionKey: string,
  invoke: () => Promise<T>,
): Promise<T> {
  if (typeof runtime.runInWorkspace !== 'function')
    return Promise.reject(
      Object.assign(new Error('E_WORKSPACE_REQUIRED: Skill runtime has no workspace invocation'), {
        code: 'E_WORKSPACE_REQUIRED',
      }),
    )
  return runtime.runInWorkspace(sessionKey, invoke)
}

/**
 * The catalog is its own prompt section. applyContextResults merges sections by id and writes
 * source from the extension identity, so this return does not replace persona or other hooks.
 * additionalContext stays the shared 8192-byte channel and is not used here.
 */
async function context(runtime: SkillRuntimeInput, key: string, log?: Logger): Promise<SkillContextReturn> {
  try {
    const visible = active(runtime)
    const profile = await runtime
      .catalog?.(
        key,
        visible.map((s) => s.resourceId),
      )
      .catch(() => undefined)
    const text = cachedCatalog(visible, profile, log)
    if (!text) return {}
    return { sections: [{ id: 'skills', order: 160, content: text }] }
  } catch {
    return {}
  }
}

function fileTool(runtime: SkillRuntimeInput): ToolDef {
  return defineTool({
    name: 'skill_read_file',
    description:
      'Read one file from the directory of an enabled, trusted, winner Skill. ' +
      'Pass the exact resourceId, the current revision, and a relative path. The base directory named by skill_read also works with ordinary file tools.',
    parameters: Type.Object(
      {
        resourceId: Type.String({ minLength: 1, maxLength: 256 }),
        expectedRevision: Type.String({ minLength: 64, maxLength: 64, pattern: '^[a-f0-9]{64}$' }),
        relativePath: Type.String({ minLength: 1, maxLength: 512 }),
        offset: Type.Optional(
          Type.Integer({ minimum: 0, description: 'UTF-8 byte offset from the previous part.' }),
        ),
      },
      { additionalProperties: false },
    ),
    meta,
    async execute(args, ctx) {
      return inWorkspace(runtime, ctx.session.key, async () => {
        if (
          (!isSkillRelativePath(args.relativePath) && !isSkillBundlePath(args.relativePath)) ||
          !modelVisibleSkill(runtime, args.resourceId)
        )
          return {
            content: [{ type: 'text', text: 'Skill file is unavailable: NOT_FOUND' }],
            isError: true,
            structured: { resourceId: args.resourceId, relativePath: args.relativePath, code: 'NOT_FOUND' },
          }
        const result = runtime.readFile
          ? runtime.readFile(args.resourceId, args.expectedRevision, args.relativePath, {
              sessionKey: ctx.session.key,
            })
          : { ok: false as const, code: 'NOT_FOUND' as const }
        if (!result.ok)
          return {
            content: [{ type: 'text', text: `Skill file is unavailable: ${result.code}` }],
            isError: true,
            structured: {
              resourceId: args.resourceId,
              relativePath: args.relativePath,
              code: result.code,
            },
          }
        if ('binary' in result && result.binary) {
          const ref = await ctx.artifacts.put(result.bytes, { mime: result.mime, name: args.relativePath })
          return {
            content: [{ type: 'ref', ref, mime: result.mime }],
            structured: { resourceId: args.resourceId, relativePath: args.relativePath, artifact: true },
          }
        }
        const text = 'content' in result ? result.content : ''
        const offset = args.offset ?? 0
        const page = pageText(
          text,
          offset,
          READ_MAX_BYTES,
          (end, total) =>
            `\n[Skill file continues: bytes ${offset}-${end} of ${total} shown. To read the next part call skill_read_file with the same resourceId, expectedRevision and relativePath and "offset":${end}]`,
        )
        if (!page)
          return {
            content: [{ type: 'text', text: 'Skill file is unavailable: INVALID_OFFSET' }],
            isError: true,
            structured: {
              resourceId: args.resourceId,
              relativePath: args.relativePath,
              code: 'INVALID_OFFSET',
            },
          }
        return {
          content: [{ type: 'text', text: page.text }],
          structured: {
            resourceId: args.resourceId,
            relativePath: args.relativePath,
            offset,
            totalBytes: page.totalBytes,
            ...(page.nextOffset === undefined ? {} : { nextOffset: page.nextOffset }),
          },
        }
      })
    },
  })
}

function readTool(runtime: SkillRuntimeInput): ToolDef {
  return defineTool({
    name: 'skill_read',
    description:
      'Read the full instructions for an enabled, trusted Skill using its exact name from available_skills or tool_search. ' +
      'Call this when the user names a Skill or the current task matches that Skill description, before acting on it. ' +
      'Do not use filesystem tools to discover Skills. Use tool_search to find ready Skills by name or description. ' +
      'Long Skills are returned in parts; follow the continuation line at the end of a part.',
    parameters: Type.Object(
      {
        name: Type.String({
          minLength: 1,
          maxLength: 128,
          description: 'Exact skill name from available_skills or tool_search.',
        }),
        offset: Type.Optional(
          Type.Integer({ minimum: 0, description: 'UTF-8 byte offset from the previous part.' }),
        ),
        pageKey: Type.Optional(
          Type.String({
            pattern: '^[a-f0-9]{64}$',
            description: 'Page key from the previous part; required after offset zero.',
          }),
        ),
      },
      { additionalProperties: false },
    ),
    meta,
    async execute(args, ctx) {
      return inWorkspace(runtime, ctx.session.key, async () => {
        const listed = active(runtime).filter((skill) => skill.name === args.name)
        const skill = listed.length === 1 ? listed[0] : undefined
        if (!skill)
          return {
            content: [{ type: 'text', text: 'Skill is unavailable: NOT_FOUND' }],
            isError: true,
            structured: { name: args.name, code: 'NOT_FOUND' },
          }
        const result = runtime.read(skill.resourceId, { sessionKey: ctx.session.key })
        if (!result.ok)
          return {
            content: [{ type: 'text', text: `Skill is unavailable: ${result.code}` }],
            isError: true,
            structured: { name: args.name, code: result.code },
          }
        const offset = args.offset ?? 0
        if (offset > 0 && !args.pageKey)
          return {
            content: [{ type: 'text', text: 'Skill is unavailable: INVALID_ARGUMENT' }],
            isError: true,
            structured: { name: args.name, code: 'INVALID_ARGUMENT' },
          }
        const pageKey = createHash('sha256')
          .update(skill.resourceId)
          .update('\0')
          .update(result.revision ?? skill.revision)
          .update('\0')
          .update(result.content)
          .digest('hex')
        if (args.pageKey !== undefined && args.pageKey !== pageKey)
          return {
            content: [
              { type: 'text', text: 'Skill is unavailable: CHANGED; restart at offset 0 without pageKey' },
            ],
            isError: true,
            structured: { name: args.name, code: 'CHANGED' },
          }
        const header = presentSkillInstructions(skill.resourceId, { ...result, content: '' }, skill.revision)
        const page = pageText(
          result.content,
          offset,
          READ_MAX_BYTES - utf8Bytes(header),
          (end, total) =>
            `\n[Skill text continues: bytes ${offset}-${end} of ${total} shown. To read the next part call skill_read with ${JSON.stringify({ name: args.name, offset: end, pageKey })}]`,
        )
        if (!page)
          return {
            content: [{ type: 'text', text: 'Skill is unavailable: INVALID_OFFSET' }],
            isError: true,
            structured: { name: args.name, code: 'INVALID_OFFSET' },
          }
        if (offset === 0) await runtime.used?.(skill.resourceId).catch(() => undefined)
        return {
          content: [{ type: 'text', text: header + page.text }],
          structured: {
            name: args.name,
            resourceId: skill.resourceId,
            offset,
            totalBytes: page.totalBytes,
            ...(page.nextOffset === undefined ? {} : { nextOffset: page.nextOffset }),
          },
        }
      })
    },
  })
}

export function skillsExtension(init: SeamInitContext) {
  // A package can be present in a legacy Host before the daemon has supplied a resource-control
  // snapshot. Do not add a callable-looking empty `skill_read` tool in that case: it changes the
  // existing tool disclosure contract while offering no resource capability. The managed worker
  // path always supplies this private runtime, including an intentionally empty skill catalogue.
  if (!init.skillResources)
    return defineAgnesPlugin({
      apply() {},
    })
  const runtime = init.skillResources
  return defineAgnesPlugin({
    inject: ['tools', 'hooks'],
    apply(ctx: Context) {
      const disposers: Disposer[] = [
        ctx.tools.register(readTool(runtime)),
        ctx.tools.register(fileTool(runtime)),
        ctx.hooks.register('context', (_payload, hookContext) => {
          if (!hookContext?.session?.key)
            throw Object.assign(new Error('E_WORKSPACE_REQUIRED: Skill context has no session'), {
              code: 'E_WORKSPACE_REQUIRED',
            })
          const key = hookContext.session.key
          return inWorkspace(runtime, key, () => context(runtime, key, hookContext.log))
        }),
      ]
      return () => {
        for (const dispose of disposers.reverse()) dispose()
      }
    },
  })
}
