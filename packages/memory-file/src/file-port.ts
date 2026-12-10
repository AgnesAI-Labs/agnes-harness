import { createHash } from 'node:crypto'
import { basename, join, resolve } from 'node:path'
import type {
  MemoryApprovalResult,
  MemoryEffectAdmission,
  MemoryFile,
  MemoryFilePort,
  MemoryProposal,
  MemorySettings,
  MemorySource,
} from '@agnes/extension-api'
import { checkProposalGuards, commitHooks, type VerifyCommitView } from './commit-hooks.js'
import { formatLifecycleOmission } from './consistency.js'
import { diff, fault, file, hash, MemoryFault, validateContent } from './content.js'
import type { MetaStore } from './meta.js'
import type { TurnReadState } from './overlay.js'
import { markerLines, markerSet, paragraphTexts, parseParagraphs } from './paragraphs.js'
import { canonical, inside, isCaseInsensitivePath, isMemoryName, type roots, safe } from './paths.js'
import type { CommitIntent, MemoryClock, MemoryPipeline, ViewContext } from './pipeline.js'
import { memoryBlocks } from './provenance.js'
import { liveDocuments } from './recall.js'
import type { MemoryStore } from './store.js'
import { buildView, replaceInMemoryView, retainedEditRanges } from './view.js'

const preEffectRefusals = new WeakMap<object, MemorySource>()

function markPreEffectRefusal(error: unknown, source: MemorySource): never {
  if (!(error instanceof MemoryFault) || error.code === 'MEMORY_COMMITTED_METADATA_FAILED') throw error
  // Issue a fresh error so a reused guard or cancellation error cannot carry another call's proof.
  const refusal = Object.freeze(Object.assign(fault(error.code), { message: error.message }))
  preEffectRefusals.set(refusal, { ...source })
  throw refusal
}

export function isMemoryPreEffectRefusal(
  error: unknown,
  source: Pick<MemorySource, 'sessionKey' | 'turn' | 'toolUseId'>,
): boolean {
  const bound = typeof error === 'object' && error !== null ? preEffectRefusals.get(error) : undefined
  return (
    !!bound &&
    typeof source.toolUseId === 'string' &&
    bound.sessionKey === source.sessionKey &&
    bound.turn === source.turn &&
    bound.toolUseId === source.toolUseId
  )
}

type FileChange = { before: MemoryFile; candidate: MemoryFile; verifyView: VerifyCommitView }

export type FilePortDeps<TTurn extends TurnReadState = TurnReadState> = Readonly<{
  fallback: MemoryFilePort
  source: MemorySource
  signal: AbortSignal
  approve: (proposal: MemoryProposal) => Promise<MemoryApprovalResult>
  workspaceRoot: string
  paths: ReturnType<typeof roots>
  store: MemoryStore
  user: MemoryStore
  meta: MetaStore
  userMeta: MetaStore
  pipeline: MemoryPipeline
  clock: MemoryClock
  capture: (turn: number) => TTurn
  resolvedFor: (turn: TTurn) => TurnReadState
  target: (path: string) => string | undefined
  active: () => MemorySettings & { mode: 'ask' | 'auto' }
  viewCtx: (now: number, config?: MemorySettings, allowOverCount?: boolean) => ViewContext
  userValidity: ViewContext['validity']
}>

/** Build the agent-facing `MemoryFilePort` bound to a single turn, source, and pipeline. */
export function createFilePort<TTurn extends TurnReadState>(deps: FilePortDeps<TTurn>): MemoryFilePort {
  const {
    fallback,
    signal,
    approve,
    workspaceRoot,
    paths,
    store,
    meta,
    userMeta,
    pipeline,
    clock,
    capture,
    resolvedFor,
    target,
    active,
    viewCtx,
    userValidity,
  } = deps
  const source = Object.freeze({ ...deps.source })
  const get = (path: string): { shown: MemoryFile; state: TurnReadState } => {
    active()
    signal.throwIfAborted()
    const state = resolvedFor(capture(source.turn))
    const entry = state.files.find((item) => item.path === path)
    if (!entry) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    if (path === 'MEMORY.md' && state.invalidIndexLimits)
      validateContent(entry, state.invalidIndexLimits, true)
    validateContent(entry, store.configuration(), path === 'MEMORY.md')
    return { shown: state.agent.get(path) ?? entry, state }
  }
  const submit = (
    leaf: string,
    prepare: (turn: TTurn) => FileChange,
    operation: 'write' | 'delete' = 'write',
  ) => {
    return reviewAndCommit(
      { store, pipeline, clock, root: paths.root, source, signal, approve, active, viewCtx },
      leaf,
      () => {
        const turn = capture(source.turn)
        if (operation === 'write' && (turn.deleted.has(leaf) || turn.deletedFolded.has(leaf.toLowerCase())))
          throw Object.assign(fault('MEMORY_CONFLICT'), {
            message:
              'MEMORY_CONFLICT: This memory topic was deleted in this turn. Recreate it in the next turn, or use write/edit instead of memory_delete to replace content in place.',
          })
        const change = prepare(turn)
        const caseInsensitive = operation === 'delete' && isCaseInsensitivePath(paths.root, leaf)
        return {
          ...change,
          committed() {
            if (operation === 'delete') {
              turn.own.delete(leaf)
              turn.deleted.add(leaf)
              if (caseInsensitive) turn.deletedFolded.add(leaf.toLowerCase())
            } else turn.own.set(leaf, change.candidate)
            resolvedFor(turn)
          },
        }
      },
      operation,
    )
  }

  const changeFile = (leaf: string, content: string | Uint8Array, operation: 'write' | 'delete') =>
    submit(
      leaf,
      (turn) => {
        const state = resolvedFor(turn)
        const effective = state.files.find((entry) => entry.path === leaf)
        if (operation === 'delete') {
          if (store.fileSize(leaf) === undefined) throw fault('MEMORY_NOT_FOUND')
          if (!effective || !state.readViews.has(leaf)) throw fault('MEMORY_CONFLICT')
        }
        const before =
          operation === 'delete'
            ? effective!
            : (turn.own.get(leaf) ?? turn.files.find((entry) => entry.path === leaf) ?? file(leaf, ''))
        if (store.read(leaf).hash !== before.hash) throw fault('MEMORY_CONFLICT')
        // A whole file written from a view that leaves text out would silently drop that text.
        if (turn.readViews.get(leaf)?.hidden || state.readViews.get(leaf)?.hidden) {
          throw fault('MEMORY_HIDDEN_PARAGRAPHS')
        }
        const candidate = file(
          leaf,
          typeof content === 'string' ? content : Buffer.from(content).toString('utf8'),
        )
        if (operation === 'delete') {
          if (markerLines(before.content).length) throw fault('MEMORY_MARKER_CHANGED')
          if (!memoryBlocks(before.content).length) throw fault('MEMORY_HUMAN_EDITED')
        }
        if (
          markerSet(candidate.content) !== markerSet(before.content) ||
          (leaf === 'MEMORY.md' && parseParagraphs(candidate.content).anomalies.length)
        )
          throw fault('MEMORY_MARKER_CHANGED')
        // A managed paragraph's text changes only by exact replacement or the paragraph port.
        if (leaf === 'MEMORY.md' && paragraphTexts(candidate.content) !== paragraphTexts(before.content))
          throw fault('MEMORY_PARAGRAPH_TEXT_CHANGED')
        return {
          before,
          candidate,
          verifyView(current, ctx) {
            const view = buildView(
              current,
              pipeline.collectHideRanges(current, ctx),
              'read',
              formatLifecycleOmission,
            )
            if (view.hidden || resolvedFor(turn).readViews.get(leaf)?.hidden)
              throw fault('MEMORY_HIDDEN_PARAGRAPHS')
          },
        }
      },
      operation,
    )

  return Object.freeze<MemoryFilePort>({
    async resolveResource(path, access) {
      const actual = access === 'remove' && isMemoryName(path) ? join(paths.root, path) : path
      const leaf = target(actual)
      return leaf === undefined ? fallback.resolveResource?.(path) : join(paths.root, leaf)
    },
    async read(path, options) {
      const leaf = target(path)
      if (leaf === undefined) return fallback.read(path, options)
      const { shown } = get(leaf)
      const bytes = Buffer.from(shown.content)
      const offset = options?.offset ?? 0
      return bytes.subarray(offset, options?.limit === undefined ? undefined : offset + options.limit)
    },
    async readVersioned(path, limit) {
      const leaf = target(path)
      if (leaf === undefined) {
        if (fallback.readVersioned) return fallback.readVersioned(path, limit)
        const bytes = await fallback.read(path, limit === undefined ? undefined : { offset: 0, limit })
        return { bytes, version: createHash('sha256').update(bytes).digest('hex') }
      }
      const { shown } = get(leaf)
      return { bytes: Buffer.from(shown.content).subarray(0, limit), version: shown.hash }
    },
    async writeVersioned(path, data, expected, lexicalPath) {
      const leaf = target(path)
      if (leaf === undefined) {
        if (!fallback.writeVersioned)
          throw Object.assign(new Error('Verified workspace write unavailable'), { code: 'FS_STALE_VERSION' })
        return fallback.writeVersioned(path, data, expected, lexicalPath)
      }
      if (expected === null && lexicalPath !== undefined) {
        try {
          if (target(lexicalPath) !== leaf) throw fault('MEMORY_SCOPE_DENIED')
          safe(paths.root, resolve(workspaceRoot, lexicalPath))
        } catch (error) {
          markPreEffectRefusal(error, source)
        }
      }
      const observed = resolvedFor(capture(source.turn)).files.find((entry) => entry.path === leaf)
      if (
        (observed ? get(leaf).shown.hash : null) !== expected ||
        (expected === null && store.fileSize(leaf) !== undefined)
      )
        throw fault('MEMORY_CONFLICT')
      await changeFile(leaf, data, 'write')
      return get(leaf).shown.hash
    },
    async revision(path) {
      const leaf = target(path)
      if (leaf === undefined) return fallback.revision?.(path)
      const { state } = get(leaf)
      return state.revision
    },
    async stat(path) {
      const leaf = target(path)
      if (leaf === undefined) return fallback.stat(path)
      const { shown } = get(leaf)
      return { size: shown.bytes, mtimeMs: 0, kind: 'file' }
    },
    async list(path) {
      const absolute = canonical(resolve(workspaceRoot, path))
      if (!inside(paths.protectedRoot, absolute)) return fallback.list(path)
      active()
      if (absolute !== paths.root) throw fault('MEMORY_SCOPE_DENIED')
      return resolvedFor(capture(source.turn)).files.map((entry) => ({
        name: entry.path,
        kind: 'file' as const,
      }))
    },
    async write(path, content) {
      const leaf = target(path)
      if (leaf === undefined) return fallback.write(path, content)
      return changeFile(leaf, content, 'write')
    },
    async remove(path) {
      let leaf: string
      try {
        const absolute = isMemoryName(path) ? join(paths.root, path) : resolve(workspaceRoot, path)
        safe(paths.protectedRoot, absolute)
        const resolved = target(absolute)
        if (resolved !== basename(absolute) || resolved.toLowerCase() === 'memory.md')
          throw fault('MEMORY_SCOPE_DENIED')
        leaf = resolved
      } catch (error) {
        return markPreEffectRefusal(error, source)
      }
      return changeFile(leaf, '', 'delete')
    },
    async replaceExact(path, oldText, newText) {
      const leaf = target(path)
      if (leaf === undefined) {
        if (fallback.replaceExact) return fallback.replaceExact(path, oldText, newText)
        throw fault('MEMORY_SCOPE_DENIED')
      }
      return submit(leaf, (turn) => {
        const state = resolvedFor(turn)
        const before = store.read(leaf)
        const prior = state.files.find((entry) => entry.path === leaf)
        if (leaf === 'MEMORY.md' && state.invalidIndexLimits && prior)
          validateContent(prior, state.invalidIndexLimits, true)
        if (!prior?.bytes && before.bytes) throw fault('MEMORY_REPLACE_NOT_FOUND')
        if (prior && before.hash !== prior.hash) throw fault('MEMORY_CONFLICT')
        const replace = (current: MemoryFile, ctx: ViewContext, readState: TurnReadState) => {
          const omitted = new Set(readState.readViews.get(leaf)?.omitted)
          const ranges = pipeline.collectHideRanges(current, {
            ...ctx,
            validity: (id) => (omitted.has(id) ? 'expired' : ctx.validity(id)),
          })
          for (const { start, end, reason } of retainedEditRanges(
            prior?.content ?? '',
            current.content,
            readState.baseRanges.get(leaf) ?? [],
          )) {
            ranges.push({ start, end, reason, appliesTo: 'read' })
          }
          const view = buildView(current, ranges, 'read', formatLifecycleOmission)
          return replaceInMemoryView(
            current.content,
            view,
            markerLines(current.content),
            oldText,
            newText,
            markerSet,
          )
        }
        const candidate = file(leaf, replace(before, viewCtx(clock()), state))
        return {
          before,
          candidate,
          verifyView(current, ctx) {
            if (replace(current, ctx, resolvedFor(turn)) !== candidate.content) throw fault('MEMORY_CONFLICT')
          },
        }
      })
    },
    ...(pipeline.recall
      ? {
          async recall(query) {
            const settings = active()
            signal.throwIfAborted()
            const state = resolvedFor(capture(source.turn))
            return pipeline.recall!(query, {
              revision: state.revision,
              liveDocs(layer) {
                if (layer === 'workspace')
                  return liveDocuments(pipeline, viewCtx(clock(), settings), settings)
                const files = deps.user.files()
                return liveDocuments(
                  pipeline,
                  {
                    layer,
                    files,
                    userFiles: files,
                    userEnabled: settings.userEnabled,
                    now: clock(),
                    validity: userValidity,
                    meta: userMeta,
                  },
                  settings,
                )
              },
              workspaceViews: state.readViews,
              workspaceRanges: state.baseRanges,
              workspaceFiles: state.files,
              userViews: state.userReadViews,
              userRanges: state.userBaseRanges,
              userFiles: state.userFiles,
              userEnabled: state.userEnabled,
              meta,
              userMeta,
              now: clock(),
            })
          },
        }
      : {}),
  })
}

/** The shared agent write path: validate, pre-approval guards, review under ask, then CAS commit. */
async function reviewAndCommit(
  context: {
    store: MemoryStore
    pipeline: MemoryPipeline
    clock: MemoryClock
    root: string
    source: MemorySource
    signal: AbortSignal
    approve: (proposal: MemoryProposal) => Promise<MemoryApprovalResult>
    active: () => MemorySettings & { mode: 'ask' | 'auto' }
    viewCtx: (now: number, config?: MemorySettings, allowOverCount?: boolean) => ViewContext
  },
  leaf: string,
  prepare: () => FileChange & { committed: () => void },
  operation: 'write' | 'delete',
): Promise<void> {
  const { store, pipeline, clock, source, signal, approve, active, viewCtx } = context
  const prepareProposal = async () => {
    const config = active()
    signal.throwIfAborted()
    const { before, candidate, verifyView, committed } = prepare()
    validateContent(candidate, config, leaf === 'MEMORY.md')
    const actor = source.toolUseId
      ? `agent:${source.sessionKey}:${source.toolUseId}`
      : `agent:${source.sessionKey}`
    const intent: CommitIntent = {
      origin: 'agent',
      actor,
      path: leaf,
      before,
      candidate,
      via: 'file',
      layer: 'workspace',
      source,
    }
    const guardNow = clock()
    await checkProposalGuards(pipeline, intent, viewCtx(guardNow, config, operation === 'delete'), signal)
    const proposal: MemoryProposal = Object.freeze({
      path: join(context.root, leaf),
      baseHash: before.hash,
      ...(operation === 'delete' ? { operation } : {}),
      newHash: operation === 'delete' ? hash('delete:' + before.hash) : candidate.hash,
      diff: diff(before.content, candidate.content),
      source,
    })
    return { config, intent, proposal, verifyView, committed }
  }
  const refuse = (error: unknown): never => {
    if (signal.aborted) throw error
    return markPreEffectRefusal(error, source)
  }
  const { config, intent, proposal, verifyView, committed } = await prepareProposal().catch(refuse)
  const { before, candidate } = intent
  let admission: MemoryEffectAdmission | undefined
  if (config.mode === 'ask') {
    let result: MemoryApprovalResult
    try {
      result = await approve(proposal)
    } catch (error) {
      // Approval is external to file validation and may have performed other work.
      if (typeof error === 'object' && error !== null) preEffectRefusals.delete(error)
      throw error
    }
    if (result.status === 'approved') admission = result.admission
    if (result.status === 'rejected') throw fault('MEMORY_APPROVAL_REJECTED')
    if (result.status !== 'approved')
      throw Object.assign(fault('MEMORY_APPROVAL_UNANSWERED'), {
        reason: result.reason,
        message: `MEMORY_APPROVAL_UNANSWERED: ${result.reason}`,
      })
  }
  try {
    const hooks = commitHooks(
      pipeline,
      intent,
      (now) => viewCtx(now, undefined, operation === 'delete'),
      clock,
      verifyView,
      operation,
    )
    if (operation === 'delete')
      await store.deleteFile(leaf, before.hash, source, config.mode, hooks, signal, admission, refuse)
    else await store.commit(candidate, before.hash, source, config.mode, signal, admission, hooks, refuse)
  } catch (error) {
    if (error instanceof MemoryFault && error.code === 'MEMORY_COMMITTED_METADATA_FAILED') committed()
    throw error
  }
  committed()
}
