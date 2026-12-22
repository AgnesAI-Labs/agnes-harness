import { createHash } from 'node:crypto'
import { sanitize, sha256Hex } from '@agnes/core'
import {
  type ActionDispatch,
  checkToolDef,
  type Disposer,
  TOOL_DESCRIPTION_MAX_LENGTH,
  TOOL_PARAMETERS_MAX_BYTES,
  type ToolDef,
  type ToolResult,
} from '@agnes/extension-api'
import { type Context, defineTool } from '@agnes/plugin-runtime'
import {
  inspectJsonData,
  jcs,
  type McpStatus,
  type McpTool,
  validateResourceControlData,
} from '@agnes/protocol'
import { decodeSafeImages, type SafeImage, type SafeImageLimits } from '@agnes/protocol-validation'
import {
  callOutputLimitBytes,
  cutHead,
  guardOutput,
  refBlock,
  spillLocator,
  typedGuard,
} from '../../extensions/tools-core/src/guards/output.js'
import { MAX_READ_BYTES } from '../../extensions/tools-core/src/tools/read.js'
import { normalizeRemoteInputSchema, remoteInputSchema } from '../mcp-json-schema.js'
import { McpCallError } from './call-error.js'
import { type McpServerConfig, mcpErrorText, mcpSecretValues, redactMcpSecrets } from './config.js'
import type { ToolIndexRow } from './index-table.js'
import { mcpPublicToolName, mcpStablePrefix } from './naming.js'
import { admitMcpResourceTools, bindMcpResourceServer } from './resources.js'

export type McpRemoteTool = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean }
}
export type McpRemoteResource = Readonly<{
  uri: string
  name: string
  description?: string
  mimeType?: string
}>
export type McpRemoteResourceTemplate = Readonly<{
  uriTemplate: string
  name: string
  description?: string
  mimeType?: string
}>
export type McpResourceContent = Readonly<
  { uri: string; mimeType?: string; text: string } | { uri: string; mimeType?: string; blob: string }
>
export type McpResourceCallOptions = Readonly<{
  cursor?: string
  signal?: AbortSignal
  timeoutMs?: number
}>
type RemoteContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }

export type { ToolIndexRow as RemoteToolIndexRow } from './index-table.js'
/** A remote tool left out of registration, and why; `name` only when it is a usable remote name. */
export type McpSkippedTool = NonNullable<McpStatus['skippedTools']>[number]
/** A remote tool the model is shown under a changed name: its remote `name`, offered `as`. */
export type McpRenamedTool = Readonly<{ name: string; as: string }>
export type McpCheckedCatalog = Readonly<{
  tools: readonly McpRemoteTool[]
  skipped: readonly McpSkippedTool[]
}>

/**
 * All limits are mandatory when media is enabled. Production evidence has not frozen the limits, so an
 * omitted policy disables MCP images instead of silently installing guessed defaults.
 * `maxBlocks` counts the provider-facing pair emitted for every selected image: one untrusted label
 * plus one image block. It is deliberately distinct from `maxImages`.
 */
export type McpMediaLimits = SafeImageLimits &
  Readonly<{
    maxImages: number
    maxBlocks: number
  }>
/** Resource catalogue work must be bounded before it becomes a Host generation. */
export const MAX_MCP_CATALOG_TOOLS = 1_000
/** Byte budgets cannot bound empty blocks, so remote result shape has independent cardinality caps. */
export const MAX_MCP_REMOTE_CONTENT_BLOCKS = 256
export const MAX_MCP_TEXT_BLOCKS = 128

export type McpConnection = {
  id: string
  listTools(options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<McpRemoteTool[]>
  /**
   * Rejects with `McpCallError` when the failure is known not to have run the tool: the request never
   * left, or the server answered it with an error. Any other rejection may have reached the server.
   */
  callTool(
    name: string,
    args: unknown,
    opts: {
      signal: AbortSignal
      timeoutMs?: number
      actionDispatch?: ActionDispatch
      assertCurrent?: () => void
    },
  ): Promise<{ content: RemoteContent[]; isError?: boolean }>
  close(): Promise<void>
  /** True only when the server's initialize result advertised the `resources` capability. */
  supportsResources?: boolean
  listResources?(
    options?: McpResourceCallOptions,
  ): Promise<{ resources: McpRemoteResource[]; nextCursor?: string }>
  listResourceTemplates?(
    options?: McpResourceCallOptions,
  ): Promise<{ resourceTemplates: McpRemoteResourceTemplate[]; nextCursor?: string }>
  readResource?(uri: string, options?: McpResourceCallOptions): Promise<{ contents: McpResourceContent[] }>
  /** Reports an unexpected transport close/error; disposal stops the subscription. */
  onClose?(listener: () => void): () => void
  /** Reports the server's `notifications/tools/list_changed`; disposal stops the subscription. */
  onToolsChanged?(listener: () => void): () => void
  /** Reports the server's `notifications/resources/list_changed`; disposal stops the subscription. */
  onResourcesChanged?(listener: () => void): () => void
}

const redactSecrets = redactMcpSecrets
const errorText = mcpErrorText

function allocatePublicName(serverId: string, remoteName: string, taken: ReadonlySet<string>): string {
  const name = mcpPublicToolName(serverId, remoteName, taken)
  if (!name || taken.has(name)) throw new Error(`remote tool name collision: ${name || remoteName}`)
  return name
}

function positiveLimit(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new TypeError(`${name} must be a positive safe integer`)
  return value
}

function resolveMediaLimits(input?: McpMediaLimits): McpMediaLimits | undefined {
  if (input === undefined) return undefined
  return Object.freeze({
    maxBytesPerImage: positiveLimit(input.maxBytesPerImage, 'maxBytesPerImage'),
    maxPixelsPerImage: positiveLimit(input.maxPixelsPerImage, 'maxPixelsPerImage'),
    maxAggregateBytes: positiveLimit(input.maxAggregateBytes, 'maxAggregateBytes'),
    maxAggregatePixels: positiveLimit(input.maxAggregatePixels, 'maxAggregatePixels'),
    maxImages: positiveLimit(input.maxImages, 'maxImages'),
    maxBlocks: positiveLimit(input.maxBlocks, 'maxBlocks'),
  })
}

type PreparedContent =
  | Readonly<{ kind: 'text'; text: string }>
  | Readonly<{ kind: 'image'; image: SafeImage }>

type OutputPiece =
  | Readonly<{ kind: 'text'; blocks: ToolResult['content'] }>
  | Readonly<{ kind: 'image'; block: ToolResult['content'][number] }>

type RefBlock = ReturnType<typeof refBlock>

function includePersistedRefs(
  content: ToolResult['content'],
  persisted: ReadonlyMap<string, RefBlock>,
): void {
  const reachable = new Set(
    content.flatMap((block) => (block.type === 'ref' || block.type === 'image' ? [block.ref.sha256] : [])),
  )
  for (const [sha256, block] of persisted) {
    if (reachable.has(sha256)) continue
    content.push(block)
    reachable.add(sha256)
  }
}

function guardedArtifactContext(
  ctx: Parameters<typeof guardOutput>[0],
  cfg: McpServerConfig,
  persisted: Map<string, RefBlock>,
): Parameters<typeof guardOutput>[0] {
  const artifacts = Object.create(ctx.artifacts) as typeof ctx.artifacts
  Object.defineProperty(artifacts, 'put', {
    enumerable: true,
    async value(
      bytes: Parameters<typeof ctx.artifacts.put>[0],
      meta: Parameters<typeof ctx.artifacts.put>[1],
    ) {
      try {
        const ref = await ctx.artifacts.put(bytes, meta)
        persisted.set(ref.sha256, refBlock(ref, meta?.mime))
        return ref
      } catch (error) {
        // guardOutput truncates backend messages before returning them. Redact here first so a
        // configured secret longer than that truncation cannot survive as an unmatched prefix.
        throw new Error(errorText(error, cfg))
      }
    },
  })
  const guarded = Object.create(ctx) as Parameters<typeof guardOutput>[0]
  Object.defineProperty(guarded, 'artifacts', { enumerable: true, value: artifacts })
  return guarded
}

function prepareContent(
  content: readonly RemoteContent[],
  cfg: McpServerConfig,
  limits: McpMediaLimits | undefined,
): readonly PreparedContent[] {
  if (content.length > MAX_MCP_REMOTE_CONTENT_BLOCKS)
    throw new Error('content block count exceeds remote result limit')
  const images: Array<{ data: string; mimeType: string }> = []
  const kinds: Array<{ kind: 'text'; text: string } | { kind: 'image' }> = []
  let textBlocks = 0
  for (const item of content) {
    if (item?.type === 'text' && typeof item.text === 'string') {
      textBlocks++
      if (textBlocks > MAX_MCP_TEXT_BLOCKS) throw new Error('text block count exceeds remote result limit')
      kinds.push({ kind: 'text', text: redactSecrets(item.text, cfg) })
    } else if (item?.type === 'image' && typeof item.data === 'string' && typeof item.mimeType === 'string') {
      images.push({ data: item.data, mimeType: item.mimeType })
      kinds.push({ kind: 'image' })
    } else throw new Error('unsupported content block')
  }
  if (images.length > 0 && limits === undefined)
    throw new Error('image content is disabled until explicit media limits are configured')
  if (!limits) return kinds as readonly PreparedContent[]
  if (images.length > limits.maxImages) throw new Error('image count exceeds media limit')
  if (images.length > Math.floor(limits.maxBlocks / 2))
    throw new Error('image label and data blocks exceed media block limit')
  const decoded = decodeSafeImages(images, limits)
  let imageIndex = 0
  return kinds.map((item): PreparedContent => {
    if (item.kind === 'text') return item
    const image = decoded[imageIndex++]
    if (!image) throw new Error('decoded image count mismatch')
    return { kind: 'image', image }
  })
}

// The most text of one MCP call that is kept, stored or shown. `read` and `grep` take at most
// MAX_READ_BYTES of a stored output, so bytes stored past that could never be read back. It is above
// the largest per-call model budget (the 1 MiB maximum of `tools.output_max_bytes`), so it never cuts
// a result the model could have been shown whole.
// The SDK has already read the whole response into memory by the time a result gets here and this
// cannot undo that; it bounds what is copied, stored and persisted from it.
const MAX_KEPT_MCP_TEXT_BYTES = MAX_READ_BYTES

type TextCut = Readonly<{ total: number; kept: number; dropped: number }>

// Keeps the first `cap` UTF-8 bytes of a call's text blocks, in order. A block that straddles the
// cap is cut at a character boundary and every text block after it is dropped, so what is left is a
// prefix of what the server sent. Runs after secrets are redacted: a cut before redaction could
// leave the front half of a secret at the end of the kept text, where nothing would match it.
function capPreparedText(
  prepared: readonly PreparedContent[],
  cap: number,
): Readonly<{ prepared: readonly PreparedContent[]; cut?: TextCut }> {
  let total = 0
  for (const item of prepared) if (item.kind === 'text') total += Buffer.byteLength(item.text, 'utf8')
  if (total <= cap) return { prepared }
  let remaining = cap
  let dropped = 0
  const kept: PreparedContent[] = []
  for (const item of prepared) {
    if (item.kind !== 'text') {
      kept.push(item)
      continue
    }
    const size = Buffer.byteLength(item.text, 'utf8')
    if (size <= remaining) {
      kept.push(item)
      remaining -= size
    } else if (remaining > 0) {
      // A UTF-16 unit is at least one byte, so the first `remaining` units hold at least `remaining`
      // bytes; slicing first keeps the encode inside cutHead proportional to the cap, not the input.
      kept.push({ kind: 'text', text: cutHead(item.text.slice(0, remaining), remaining) })
      remaining = 0
    } else dropped++
  }
  let keptBytes = 0
  for (const item of kept) if (item.kind === 'text') keptBytes += Buffer.byteLength(item.text, 'utf8')
  return { prepared: kept, cut: { total, kept: keptBytes, dropped } }
}

/** The message of an error that says the server needs the user to sign in, else undefined. */
function signInText(error: unknown): string | undefined {
  try {
    if (!(error instanceof Error) || (error as { code?: unknown }).code !== 'MCP_OAUTH_NEEDS_RECONNECT')
      return undefined
    return typeof error.message === 'string' ? error.message : undefined
  } catch {
    // Untrusted error objects, including their accessors.
    return undefined
  }
}

const cutNote = (serverId: string, cut: TextCut): string =>
  `\n[mcp server ${serverId} returned ${cut.total} bytes of text, over the ${MAX_KEPT_MCP_TEXT_BYTES}-byte limit on what is kept; only the first ${cut.kept} bytes were kept${
    cut.dropped > 0 ? ` (${cut.dropped} text blocks after that point were dropped)` : ''
  }. The rest was not stored and cannot be read back]\n`

// The call's whole kept text as one plain-text artifact, a marker line before each block. Plain text
// rather than a JSON array because that is what `read` pages through and `grep` searches by line: a
// JSON array puts every block on one line, so a match could only be reported at the block's start
// and a page of `read` would be wrapped, escaped fragments.
async function storeOmittedTextSet(
  ctx: Parameters<typeof guardOutput>[0],
  texts: readonly string[],
): Promise<Readonly<{ note: string; ref?: ReturnType<typeof refBlock> }>> {
  try {
    const set = texts
      .map(
        (text, i) =>
          `=== text block ${i + 1} of ${texts.length} (${Buffer.byteLength(text, 'utf8')} bytes) ===\n${text}`,
      )
      .join('\n')
    const artifact = await ctx.artifacts.put(new TextEncoder().encode(set), { mime: 'text/plain' })
    return {
      note: `full text set stored at ${spillLocator(artifact)}. To read it, call read with that full path, ?size= included, and an offset/limit, or grep that full path to search it; each block follows a "=== text block N of M ===" line`,
      ref: refBlock(artifact),
    }
  } catch {
    return { note: 'full text set could not be stored' }
  }
}

function remoteDefinition(
  conn: McpConnection,
  cfg: McpServerConfig,
  remote: McpRemoteTool,
  mediaLimits: McpMediaLimits | undefined,
  name: string,
  reviewed?: Readonly<{ digest: string; readOnly: boolean; isCurrent(): boolean }>,
): ToolDef {
  // Treat missing or contradictory write hints conservatively.
  const destructive =
    reviewed === undefined
      ? (remote.annotations?.destructiveHint ?? remote.annotations?.readOnlyHint !== true)
      : !reviewed.readOnly
  const readOnly = reviewed?.readOnly ?? (remote.annotations?.readOnlyHint === true && !destructive)
  const idempotent = reviewed === undefined && remote.annotations?.idempotentHint === true
  const assertCurrent =
    reviewed &&
    (() => {
      if (!reviewed.isCurrent())
        throw new McpCallError('not_sent', 'MCP tool review is no longer current. Rediscover the tool.')
    })
  return defineTool({
    name,
    description: redactSecrets(remote.description || remote.name, cfg),
    parameters: remoteInputSchema(remote.inputSchema),
    ...(reviewed
      ? {
          policyVersion: `mcp-review:${Buffer.from(reviewed.digest, 'hex').toString('base64url')}:${readOnly ? 'r' : 'w'}`,
          classify: () => ({
            isReadOnly: readOnly,
            isDestructive: destructive,
            replay: readOnly ? ('safe' as const) : ('never' as const),
            requiresApproval: readOnly ? ('never' as const) : ('always' as const),
            approvalScopes: [],
          }),
        }
      : {}),
    meta: {
      isReadOnly: readOnly,
      isDestructive: destructive,
      isConcurrencySafe: false,
      isOpenWorld: true,
      replay: readOnly ? 'safe' : idempotent ? 'idempotent' : 'never',
      costHint: {},
      deferLoading: cfg.defer,
      ...(cfg.discoveryGroup === undefined ? {} : { discoveryGroup: cfg.discoveryGroup }),
      requiresApproval: destructive || (!readOnly && !idempotent) ? 'always' : undefined,
    },
    async execute(args, ctx): Promise<ToolResult> {
      let result: Awaited<ReturnType<McpConnection['callTool']>>
      try {
        assertCurrent?.()
        // Core's deadline, not the SDK's 60 s default, so a slow call is not cut off as a failure
        // while Core still counts it as running.
        result = await conn.callTool(remote.name, args, {
          signal: ctx.signal,
          timeoutMs: ctx.timeoutMs,
          ...(ctx.actionDispatch ? { actionDispatch: ctx.actionDispatch } : {}),
          ...(assertCurrent ? { assertCurrent } : {}),
        })
      } catch (error) {
        // The server needs the user to sign in: the request was either never sent or refused by
        // the server, so even a tool that changes things did not run. Its message tells the model
        // what to ask the user.
        const signIn = signInText(error)
        if (signIn !== undefined) return { content: [{ type: 'text', text: signIn }], isError: true }
        // A timeout or a dropped connection after the request left says nothing about what the
        // tool did. A tool that changes things throws, so Core records the outcome as unknown
        // instead of the model reading a failure and calling it again; reads and idempotent calls
        // are safe to repeat, and a call refused or answered with an error did not run.
        if (!(error instanceof McpCallError) && !readOnly && !idempotent)
          throw new Error(`mcp server ${cfg.id} did not answer the call: ${errorText(error, cfg)}`)
        const failure =
          error instanceof McpCallError && error.stage === 'answered' ? 'returned an error' : 'unavailable'
        return {
          content: [{ type: 'text', text: `mcp server ${cfg.id} ${failure}: ${errorText(error, cfg)}` }],
          isError: true,
        }
      }
      const persistedRefs = new Map<string, RefBlock>()
      const guardedCtx = guardedArtifactContext(ctx, cfg, persistedRefs)
      try {
        if (!Array.isArray(result.content)) throw new Error('content is not an array')
        // Validate the entire untrusted media set before the first artifact write. A valid leading
        // image followed by a malformed/bomb image must fail closed without publishing a partial set.
        const { prepared, cut } = capPreparedText(
          prepareContent(result.content, cfg, mediaLimits),
          MAX_KEPT_MCP_TEXT_BYTES,
        )
        const pieces: OutputPiece[] = []
        const allTexts = prepared.flatMap((item) => (item.kind === 'text' ? [item.text] : []))
        // Text and media have independent budgets. Do not predict Core's resource-link rendering
        // here: that would duplicate a cross-package wire contract and can drift silently.
        const callLimit = callOutputLimitBytes(ctx)
        // The cut note is text the model reads, so it is paid for out of the same budget up front.
        const cutText = cut === undefined ? undefined : cutNote(cfg.id, cut)
        const textBudget = callLimit - (cutText === undefined ? 0 : Buffer.byteLength(cutText, 'utf8'))
        const textBytes = allTexts.reduce((n, text) => n + Buffer.byteLength(text, 'utf8'), 0)
        let omittedNote: Readonly<{ text: string; ref?: ReturnType<typeof refBlock> }> | undefined
        const stageImage = Reflect.get(ctx, Symbol.for('agnes.context.stageResultImage')) as
          | ((bytes: Uint8Array, mime: string) => import('@agnes/extension-api').ArtifactRef)
          | undefined
        const showImage = async (image: SafeImage) => {
          if (!stageImage) throw new Error('private result image stage unavailable')
          const ref = stageImage(image.bytes, image.mime)
          pieces.push({ kind: 'image', block: { type: 'image', ref, mime: image.mime } })
        }
        const guard = typedGuard(ctx)
        if (guard) {
          const blocks: ToolResult['content'] = []
          const media: [string, number][] = []
          const images = new Map<string, SafeImage>()
          for (const item of prepared) {
            if (item.kind === 'text') blocks.push({ type: 'text', text: item.text })
            else {
              const ref = {
                sha256: sha256Hex(item.image.bytes),
                size: item.image.bytes.length,
                mime: item.image.mime,
              }
              images.set(ref.sha256, item.image)
              blocks.push({ type: 'image', ref, mime: item.image.mime })
              media.push([ref.sha256, item.image.bytes.length])
            }
          }
          const view = await guard(blocks, false, {
            media,
            ...(cutText ? { notice: cutText, captureLimitBytes: MAX_KEPT_MCP_TEXT_BYTES } : {}),
          })
          for (const block of view.content) {
            if (block.type !== 'image') continue
            const image = images.get(block.ref.sha256)
            if (!image) continue
            if (!stageImage) throw new Error('private result image stage unavailable')
            const stored = stageImage(image.bytes, image.mime)
            if (stored.sha256 !== block.ref.sha256 || stored.size !== block.ref.size)
              throw new Error('invalid image artifact identity')
            images.delete(block.ref.sha256)
          }
          return { content: view.content, ...(result.isError === true ? { isError: true } : {}) }
        }
        if (textBytes <= textBudget || allTexts.length === 1) {
          // Within the call budget a block is cut only by the guard's line limit; a lone block over it
          // gets the guard's head, tail and stored copy, inside what the cut note leaves of the budget.
          const limited = Object.create(guardedCtx) as typeof guardedCtx
          Object.defineProperty(limited, 'outputMaxBytes', { enumerable: true, value: textBudget })
          for (const item of prepared) {
            if (item.kind === 'image') {
              await showImage(item.image)
              continue
            }
            // guardOutput can include an artifact backend failure in its fallback text, so redact
            // again after it returns.
            const guarded = await guardOutput(limited, item.text)
            const blocks: ToolResult['content'] = [{ type: 'text', text: redactSecrets(guarded.text, cfg) }]
            if (guarded.ref) blocks.push(refBlock(guarded.ref))
            pieces.push({ kind: 'text', blocks })
          }
        } else {
          // Over the call budget, the whole text set is stored once and the model sees whole blocks
          // from the start, then the note. When not even the first block fits whole, its head is shown
          // instead of nothing; no block is stored on its own, so nothing is stored twice.
          const stored = await storeOmittedTextSet(guardedCtx, allTexts)
          const note = (omitted: number, cut: string) =>
            `\n[omitted ${omitted} of ${allTexts.length} text content blocks${cut}: over the ${callLimit}-byte call limit; ${stored.note}]\n`
          // The longest the note can be, so the blocks shown never leave too little room for it.
          const noteBytes = Buffer.byteLength(
            note(allTexts.length, ` (block 1 cut after its first ${textBytes} bytes)`),
            'utf8',
          )
          let remaining = textBudget - noteBytes
          let shown = 0
          let cut = ''
          let full = true
          for (const item of prepared) {
            if (item.kind === 'image') {
              await showImage(item.image)
              continue
            }
            if (!full) continue
            const size = Buffer.byteLength(item.text, 'utf8')
            if (size <= remaining) {
              pieces.push({ kind: 'text', blocks: [{ type: 'text', text: item.text }] })
              remaining -= size
              shown++
              continue
            }
            full = false
            if (shown > 0 || remaining <= 0) continue
            const head = cutHead(item.text.slice(0, remaining), remaining)
            pieces.push({ kind: 'text', blocks: [{ type: 'text', text: head }] })
            cut = ` (block 1 cut after its first ${Buffer.byteLength(head, 'utf8')} bytes)`
          }
          const omitted = allTexts.length - shown - (cut ? 1 : 0)
          omittedNote = { text: note(omitted, cut), ...(stored.ref ? { ref: stored.ref } : {}) }
        }
        const content: ToolResult['content'] = []
        // First, so the guard notes that follow ("truncated: N bytes") read against the true size.
        if (cutText !== undefined) content.push({ type: 'text', text: cutText })
        for (const piece of pieces)
          if (piece.kind === 'text') content.push(...piece.blocks)
          else content.push(piece.block)
        if (omittedNote) {
          content.push({ type: 'text', text: omittedNote.text })
          if (omittedNote.ref) content.push(omittedNote.ref)
        }
        includePersistedRefs(content, persistedRefs)
        return result.isError === true ? { content, isError: true } : { content }
      } catch (error) {
        // The server has answered, so the call ran whatever its content looks like. For a tool that
        // changes things, report it the way the server did: an error here would invite a repeat.
        const ran = !readOnly && !idempotent
        const content: ToolResult['content'] = [
          {
            type: 'text',
            text: ran
              ? `mcp server ${cfg.id} ${result.isError === true ? 'reported an error' : 'completed the call'} but returned content that cannot be shown: ${errorText(error, cfg)}`
              : `mcp server ${cfg.id} returned invalid content: ${errorText(error, cfg)}`,
          },
        ]
        includePersistedRefs(content, persistedRefs)
        return ran && result.isError !== true ? { content } : { content, isError: true }
      }
    },
  })
}

/**
 * Why one remote tool cannot be shown to a model, or undefined when it can. An admitted tool passes
 * the checks Core's registry and the protocol `McpTool` shape apply, so registering it cannot fail.
 */
function mcpToolProblem(
  conn: McpConnection,
  cfg: McpServerConfig,
  tool: McpRemoteTool,
): McpSkippedTool['code'] | undefined {
  if (typeof tool?.name !== 'string' || !tool.name || typeof tool.description !== 'string') return 'malformed'
  if (tool.name.length > 256) return 'invalid-name'
  const inspected = inspectJsonData(tool.inputSchema, TOOL_PARAMETERS_MAX_BYTES)
  if (!inspected.ok) return inspected.reason.startsWith('size ') ? 'schema-too-large' : 'invalid-schema'
  let definition: ToolDef
  try {
    definition = remoteDefinition(conn, cfg, tool, undefined, mcpPublicToolName(cfg.id, tool.name))
  } catch {
    return 'invalid-schema'
  }
  const checked = checkToolDef(definition, { prefix: mcpStablePrefix(cfg.id) })
  const problems = checked.ok ? [] : checked.problems
  if (problems.some((p) => p.startsWith('parameters: serialized size'))) return 'schema-too-large'
  if (problems.some((p) => p.startsWith('parameters:'))) return 'invalid-schema'
  if (
    tool.description.length > TOOL_DESCRIPTION_MAX_LENGTH ||
    problems.some((p) => p.startsWith('description:')) ||
    sanitize(definition.description).length > TOOL_DESCRIPTION_MAX_LENGTH
  )
    return 'description-too-long'
  if (problems.length) return 'malformed'
  const shape = { name: tool.name, description: tool.description, inputSchema: tool.inputSchema }
  return validateResourceControlData('McpTool', shape).ok ? undefined : 'invalid-schema'
}

// Retain the literal declaration structure needed to explain a bad type. Free-form schema
// annotations, examples and reference URLs may carry private server data.
function diagnosticShape(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const schema = value as Record<string, unknown>
  const identifier = (part: unknown): part is string =>
    typeof part === 'string' && /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(part)
  const evidence: Record<string, unknown> = {}
  if (identifier(schema.type)) evidence.type = schema.type
  if (Array.isArray(schema.type) && schema.type.every(identifier)) evidence.type = schema.type
  if (schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties))
    evidence.properties = Object.fromEntries(
      Object.entries(schema.properties)
        .filter(([key]) => identifier(key))
        .map(([key, child]) => [key, diagnosticShape(child) ?? {}]),
    )
  if (Array.isArray(schema.required) && schema.required.every(identifier)) evidence.required = schema.required
  const items = diagnosticShape(schema.items)
  if (items) evidence.items = items
  return Object.keys(evidence).length ? evidence : undefined
}

function diagnosticSchema(schema: unknown, cfg: McpServerConfig): { schemaJson?: string } {
  const inspected = inspectJsonData(schema, 4096)
  if (!inspected.ok) return {}
  const json = JSON.stringify(diagnosticShape(inspected.value))
  if (!json || mcpSecretValues(cfg).some((secret) => json.includes(JSON.stringify(secret).slice(1, -1))))
    return {}
  return { schemaJson: json }
}

/** Names for which an unqualified executor or builtin would be an ambiguous recommendation. */
const nativeNames = new Set([
  'bash',
  'exec',
  'exec_command',
  'terminal',
  'shell',
  'read',
  'write',
  'edit',
  'tool_search',
  'tool_describe',
  'skill_read',
  'grep',
  'find',
  'ls',
])

/**
 * Splits a catalog already obtained during Host candidate health checks into the tools a model can be
 * shown and the ones skipped with a reason. Only catalog-level faults throw: a connection id that
 * does not match, too many tools, or two admitted tools sharing a local name.
 */
export function validateRemoteCatalog(
  conn: McpConnection,
  cfg: McpServerConfig,
  remote: readonly McpRemoteTool[],
): McpCheckedCatalog {
  if (conn.id !== cfg.id) throw new Error(`connection id ${conn.id} does not match config id ${cfg.id}`)
  if (remote.length > MAX_MCP_CATALOG_TOOLS) throw new Error('MCP tool catalog exceeds Host limit')
  const allowed = cfg.allowedTools === undefined ? undefined : new Set(cfg.allowedTools)
  const winner = new Map<string, number>()
  for (const [index, tool] of remote.entries())
    if (typeof tool?.name === 'string') winner.set(tool.name, index)
  const taken = new Set<string>()
  const tools: McpRemoteTool[] = []
  const skipped: McpSkippedTool[] = []
  for (const [index, original] of remote.entries()) {
    if (allowed && !allowed.has(original?.name)) continue
    const last = winner.get(original?.name)
    if (last !== undefined && last !== index && original.name && original.name.length <= 256) {
      skipped.push({
        name: original.name,
        code: 'superseded',
        declarationIndex: index,
        winnerIndex: last,
        ...diagnosticSchema(original.inputSchema, cfg),
      })
      continue
    }
    let tool = original
    try {
      tool = { ...original, inputSchema: normalizeRemoteInputSchema(original.inputSchema) }
    } catch {
      // Keep the original for the bounded per-tool refusal classification below.
    }
    const code = mcpToolProblem(conn, cfg, tool)
    if (code) {
      const name: unknown = tool?.name
      skipped.push({
        code,
        ...(typeof name === 'string' && name && name.length <= 256 ? { name } : {}),
        ...(code === 'invalid-schema' ? diagnosticSchema(original.inputSchema, cfg) : {}),
      })
      continue
    }
    taken.add(allocatePublicName(cfg.id, tool.name, taken))
    tools.push(tool)
  }
  return Object.freeze({ tools: Object.freeze(tools), skipped: Object.freeze(skipped) })
}

/**
 * Performs the same strict catalog validation used for registration. Host lifecycle code calls this
 * before activation so a failed candidate is observable instead of becoming an empty disposer.
 */
export async function inspectRemoteCatalog(
  conn: McpConnection,
  cfg: McpServerConfig,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<McpCheckedCatalog> {
  const remote = await conn.listTools(options)
  if (!Array.isArray(remote)) throw new Error('tool catalog is not an array')
  return validateRemoteCatalog(conn, cfg, remote)
}

/**
 * Strict registration: every connection/catalog/duplicate failure rejects after undoing partial
 * registration and closing its connection when this extension owns it.
 */
export async function registerRemoteToolsStrict(
  host: Pick<Context, 'tools' | 'resources' | 'self'>,
  conn: McpConnection,
  cfg: McpServerConfig,
  opts: {
    onCatalog?: (rows: ToolIndexRow[]) => void
    /** The admitted (`allowedTools`-filtered) remote catalog and the tools skipped from it,
     *  unconditionally - unlike `onCatalog`, never gated by `cfg.defer`. Lets a caller compute
     *  status/health info independent of whether this server's tools are eagerly disclosed or
     *  deferred to `tool_search`. */
    onRemoteCatalog?: (
      remote: readonly (McpRemoteTool & Pick<McpTool, 'review'>)[],
      skipped: readonly McpSkippedTool[],
      published?: number,
    ) => void
    isCurrent?: () => boolean
    /** After names are allocated: the skipped tools, and each tool whose model-facing name is not
     *  the plain `mcp__<server>__<tool>` spelling (a hash was added). */
    onAdjusted?: (skipped: readonly McpSkippedTool[], renamed: readonly McpRenamedTool[]) => void
    claimedNames?: Set<string>
    catalog?: readonly McpRemoteTool[]
    /**
     * A Host resource manager owns its connection generation. Registration only owns registry
     * disposers in that mode: a failed new extension generation must never close either the
     * candidate connection or an old generation retained by the Host.
     */
    ownsConnection?: boolean
    /** Explicit trusted policy; omission safely disables media until production evidence freezes the caps. */
    mediaLimits?: McpMediaLimits
  } = {},
): Promise<Disposer> {
  const disposers: Disposer[] = []
  try {
    const { tools: remote, skipped } =
      opts.catalog === undefined
        ? await inspectRemoteCatalog(conn, cfg)
        : validateRemoteCatalog(conn, cfg, opts.catalog)
    if (cfg.toolReview && opts.isCurrent?.() === false) return () => undefined
    const mediaLimits = resolveMediaLimits(opts.mediaLimits)
    const external = opts.claimedNames ?? new Set<string>()
    const reserved = new Set<string>(external)
    const allocated: { tool: McpRemoteTool; name: string }[] = []
    for (const tool of remote) {
      const stable = mcpPublicToolName(cfg.id, tool.name)
      const name = mcpPublicToolName(cfg.id, tool.name, reserved)
      if (!name || reserved.has(name)) {
        throw new Error(
          external.has(stable) || external.has(name)
            ? `duplicate MCP tool name: ${name || tool.name}`
            : `remote tool name collision: ${name || tool.name}`,
        )
      }
      reserved.add(name)
      allocated.push({ tool, name })
    }
    const review = cfg.toolReview
    const current = opts.isCurrent
    if (review && !current) throw new Error('MCP tool review requires an active catalog')
    let live = true
    disposers.push(() => {
      live = false
    })
    const decisions = new Map(review?.decisions.map((entry) => [entry.digest, entry]))
    const candidates: (McpRemoteTool & Pick<McpTool, 'review'>)[] = []
    const definitions: ToolDef[] = []
    for (const { tool, name } of allocated) {
      if (!review || !current) {
        definitions.push(remoteDefinition(conn, cfg, tool, mediaLimits, name))
        candidates.push(tool)
        continue
      }
      const digest = createHash('sha256')
        .update(jcs([review.source, name, tool]))
        .digest('hex')
      const decision = decisions.get(digest)
      candidates.push({
        ...tool,
        review: {
          digest,
          state: decision?.decision ?? 'pending',
          publicName: name,
          ...(tool.annotations ? { annotations: tool.annotations } : {}),
          ...(decision ? { reason: decision.reason } : {}),
        },
      })
      if (decision?.decision === 'approved')
        definitions.push(
          remoteDefinition(conn, cfg, tool, mediaLimits, name, {
            digest,
            readOnly: decision.readOnly === true,
            isCurrent: () =>
              live && current() && (review.isCurrent?.(digest, decision.readOnly === true) ?? true),
          }),
        )
    }
    const admitted = admitMcpResourceTools(conn, cfg, reserved, (name) =>
      host.self.log.warn('MCP resource tool name conflicts with a registered tool', { id: cfg.id, name }),
    )
    const resourceTools = admitted.tools
    const remoteNames = new Map(allocated.map((row) => [row.name, row.tool.name]))
    const catalog = [...definitions, ...resourceTools].map((definition) => {
      const remoteName = remoteNames.get(definition.name)
      return {
        ...(remoteName ? { remoteName } : {}),
        name: definition.name,
        description: definition.description,
        schema: JSON.stringify(definition.parameters),
      }
    })
    const resourceNote =
      conn.supportsResources === true
        ? `, ${resourceTools.length} resource tools${
            admitted.conflicts > 0 ? `, ${admitted.conflicts} omitted for name conflict` : ''
          }`
        : ''
    disposers.push(
      host.resources.register({
        id: cfg.id,
        kind: 'mcp',
        name: cfg.id,
        description: `MCP server ${cfg.id} (${definitions.length} tools${resourceNote})`,
      }),
    )
    disposers.push(bindMcpResourceServer(cfg.id, conn, cfg))
    for (const definition of [...definitions, ...resourceTools])
      disposers.push(host.tools.register(definition))
    const published = new Set(definitions.map((definition) => definition.name))
    const renamed = allocated
      .filter(
        (row) =>
          (!review || published.has(row.name)) &&
          (nativeNames.has(row.tool.name.toLowerCase()) ||
            row.name !== `${mcpStablePrefix(cfg.id)}${row.tool.name}`),
      )
      .map((row) => ({ name: row.tool.name, as: row.name }))
    opts.onCatalog?.(catalog)
    opts.onAdjusted?.(skipped, renamed)
    opts.onRemoteCatalog?.(candidates, skipped, review ? definitions.length : undefined)
    for (const definition of [...definitions, ...resourceTools]) opts.claimedNames?.add(definition.name)
  } catch (error) {
    for (const dispose of disposers.reverse()) dispose()
    if (opts.ownsConnection !== false) await conn.close().catch(() => undefined)
    throw error
  }
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const dispose of disposers.reverse()) dispose()
    if (opts.ownsConnection !== false)
      void conn.close().catch((error) =>
        host.self.log.warn('MCP connection did not close cleanly', {
          id: cfg.id,
          message: errorText(error, cfg),
        }),
      )
  }
}
