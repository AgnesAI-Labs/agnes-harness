import { type BigIntStats, lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { HostSession } from '@agnes/host'
import {
  rpcError,
  type SessionWorkspaceListBatchParams,
  type SessionWorkspaceListBatchResult,
  validateMethod,
} from '@agnes/protocol'
import type { SessionCommandFrame } from './frames.js'
import { WorkspaceBatchDirectorySlots } from './workspace-batch-directory-slots.js'
import {
  collectWorkspaceList,
  ignoredBy,
  ignoreFiles,
  normalizeWorkspacePath,
  readWorkspaceListGit,
  resolveInside,
  type WorkspaceAuthority,
  withWorkspaceFilesAccess,
} from './workspace-files.js'
import type { GitStatus } from './workspace-git.js'

const method = '_agnes/v1/session.workspace.listBatch'
const MAX_BATCH_BYTES = 4 * 1024 * 1024
const cancelled = 'SESSION_READ_CANCELLED'
const denied = () => rpcError('SEMANTIC_REJECTED', { code: 'WORKSPACE_PATH_DENIED' })
type ItemResult = SessionWorkspaceListBatchResult['items'][number]
type ItemError = Extract<ItemResult, { error: string }>['error']
type DirectoryRead = Awaited<ReturnType<typeof readWorkspaceBatchDirectory>>
type BatchItem = Readonly<SessionWorkspaceListBatchParams['items'][number] & { signal: AbortSignal }>

export function parseWorkspaceListBatch(sessionKey: string, params: unknown) {
  const invalid = () => rpcError('INVALID_PARAMS')
  if (!validateMethod(method, 'params', params).ok) throw invalid()
  const { sessionId, items } = params as SessionWorkspaceListBatchParams
  if (
    sessionId !== sessionKey ||
    Reflect.ownKeys(params as object).length !== 2 ||
    items.some((item) => Reflect.ownKeys(item).length !== 2) ||
    new Set(items.map(({ path }) => path)).size !== items.length ||
    new Set(items.map(({ requestId }) => requestId)).size !== items.length
  )
    throw invalid()
  for (const { path } of items) {
    try {
      if (normalizeWorkspacePath(path) === path) continue
    } catch {
      // Reject noncanonical spellings before acquiring any authority.
    }
    throw invalid()
  }
  return Object.freeze(items.map(({ path, requestId }) => Object.freeze({ path, requestId })))
}

function bindItemSignals(
  items: ReturnType<typeof parseWorkspaceListBatch>,
  overallSignal: AbortSignal,
  itemSignals: readonly AbortSignal[],
) {
  const invalid = () => rpcError('INVALID_PARAMS')
  if (
    !Array.isArray(itemSignals) ||
    itemSignals.length !== items.length ||
    !(overallSignal instanceof AbortSignal)
  )
    throw invalid()
  const snapshot = items.map(({ path, requestId }, index): BatchItem => {
    const signal = itemSignals[index]
    if (!(signal instanceof AbortSignal)) throw invalid()
    return Object.freeze({ path, requestId, signal })
  })
  if (new Set([overallSignal, ...snapshot.map(({ signal }) => signal)]).size !== items.length + 1)
    throw invalid()
  return Object.freeze(snapshot)
}

function checkSessionBinding(session: HostSession, sessionKey: string) {
  const { d, workspaceRoot, yolo, pluginGenerationId } = session
  const { workspaceInvocation, workspacePublication, workspaceIdentity } = d
  const permission = session.permissionContext
  if (
    !workspaceInvocation ||
    !workspaceIdentity ||
    !workspaceRoot ||
    !workspaceIdentity.workspaceId ||
    !Number.isSafeInteger(workspaceIdentity.authorityRevision) ||
    workspaceIdentity.sessionKey !== sessionKey ||
    workspaceIdentity.canonicalRoot !== workspaceRoot
  )
    throw denied()
  const { workspaceId, authorityRevision } = workspaceIdentity
  return () => {
    const current = session.permissionContext
    if (
      session.key !== sessionKey ||
      session.d !== d ||
      session.workspaceRoot !== workspaceRoot ||
      session.yolo !== yolo ||
      session.pluginGenerationId !== pluginGenerationId ||
      session.closingOrClosed ||
      current.sessionId !== permission.sessionId ||
      current.epoch !== permission.epoch ||
      current.policy !== permission.policy ||
      d.workspaceInvocation !== workspaceInvocation ||
      d.workspacePublication !== workspacePublication ||
      d.workspaceIdentity !== workspaceIdentity ||
      workspaceIdentity.sessionKey !== sessionKey ||
      workspaceIdentity.canonicalRoot !== workspaceRoot ||
      workspaceIdentity.workspaceId !== workspaceId ||
      workspaceIdentity.authorityRevision !== authorityRevision
    )
      throw denied()
  }
}

function sharedGit(
  root: string,
  authority: WorkspaceAuthority,
  overall: AbortSignal,
  items: readonly AbortSignal[],
) {
  const abandoned = new AbortController()
  const check = () => {
    if (items.every((item) => item.aborted)) abandoned.abort()
  }
  for (const item of items) item.addEventListener('abort', check, { once: true })
  check()
  const signal = AbortSignal.any([overall, abandoned.signal])
  let pending: Promise<GitStatus> | undefined
  return {
    read: () => (pending ??= readWorkspaceListGit(root, authority, signal, overall)),
    release() {
      for (const item of items) item.removeEventListener('abort', check)
    },
  }
}

function itemError(error: unknown, signal: AbortSignal): ItemError {
  if (signal.aborted) return cancelled
  if ((error as NodeJS.ErrnoException | undefined | null)?.code === 'ENOENT')
    return 'WORKSPACE_PATH_NOT_FOUND'
  const code = (error as { data?: { code?: unknown } } | null | undefined)?.data?.code
  if (code === 'WORKSPACE_PATH_INVALID' || code === 'WORKSPACE_PATH_NOT_FOUND') return code
  return 'WORKSPACE_PATH_DENIED'
}

function directoryIdentity(info: BigIntStats | undefined): string {
  if (!info) throw rpcError('SEMANTIC_REJECTED', { code: 'WORKSPACE_PATH_NOT_FOUND' })
  if (info.isSymbolicLink()) throw denied()
  if (!info.isDirectory()) throw rpcError('SEMANTIC_REJECTED', { code: 'WORKSPACE_PATH_INVALID' })
  return `${info.dev}:${info.ino}`
}

/** Bind the authorized directory to its filesystem identity across the permission check. */
async function authorizeDirectory(
  root: string,
  rel: string,
  authority: WorkspaceAuthority,
  signal: AbortSignal,
): Promise<string> {
  let before: BigIntStats | undefined
  const expected = rel === '' ? root : join(root, rel)
  const path = await resolveInside(
    root,
    rel,
    {
      ...authority,
      async stat(path) {
        if (path !== expected) throw denied()
        before = lstatSync(path, { bigint: true, throwIfNoEntry: false })
        await authority.stat(path)
      },
    },
    signal,
  )
  if (realpathSync(path) !== expected) throw denied()
  const after = directoryIdentity(lstatSync(path, { bigint: true, throwIfNoEntry: false }))
  if (after !== directoryIdentity(before)) throw denied()
  return after
}

async function readWorkspaceBatchDirectory(
  root: string,
  rel: string,
  authority: WorkspaceAuthority,
  readGit: () => Promise<GitStatus>,
  signal: AbortSignal,
) {
  if (ignoredBy(rel, true, [])) throw denied()
  const identity = await authorizeDirectory(root, rel, authority, signal)
  const files = await ignoreFiles(root, rel, authority, 'batch', signal)
  const checkIdentity = async () => {
    if ((await authorizeDirectory(root, rel, authority, signal)) !== identity) throw denied()
  }
  signal.throwIfAborted()
  const gitState = await readGit()
  signal.throwIfAborted()
  await checkIdentity()
  const dirAbs = rel === '' ? root : join(root, rel)
  const result = await collectWorkspaceList(dirAbs, rel, authority, files, gitState, signal)
  return {
    result,
    async recheck() {
      const current = await ignoreFiles(root, rel, authority, 'batch', signal)
      if (JSON.stringify(current) !== JSON.stringify(files)) throw denied()
      await checkIdentity()
    },
  }
}

async function readDirectories(
  root: string,
  items: readonly BatchItem[],
  authority: WorkspaceAuthority,
  overall: AbortSignal,
  slots: WorkspaceBatchDirectorySlots,
): Promise<ItemResult[]> {
  const git = sharedGit(
    root,
    authority,
    overall,
    items.map(({ signal }) => signal),
  )
  try {
    // Wait for the other directories before starting the last authorization pass. Attach rejection
    // handlers immediately so a fast refusal can never escape while another directory is blocked.
    const settled = await Promise.allSettled(
      items.map(({ path, signal }) => {
        const readSignal = AbortSignal.any([overall, signal])
        // One slot remains occupied until the directory and any Git child it awaits have settled.
        return slots.run(readSignal, () =>
          readWorkspaceBatchDirectory(root, path, authority, git.read, readSignal),
        )
      }),
    )
    return await Promise.all(
      items.map(({ signal }, index) => finishDirectory(settled[index], index, overall, signal, slots)),
    )
  } finally {
    git.release()
  }
}

async function finishDirectory(
  read: PromiseSettledResult<DirectoryRead> | undefined,
  index: number,
  overall: AbortSignal,
  signal: AbortSignal,
  slots: WorkspaceBatchDirectorySlots,
): Promise<ItemResult> {
  try {
    signal.throwIfAborted()
    if (!read) throw denied()
    if (read.status === 'rejected') throw read.reason
    // A completed directory can sit behind another directory's I/O.
    const { result, recheck } = read.value
    await slots.run(AbortSignal.any([overall, signal]), recheck)
    signal.throwIfAborted()
    return { index, result }
  } catch (error) {
    return { index, error: itemError(error, signal) }
  }
}

export function assertWorkspaceListBatchSize(reply: SessionWorkspaceListBatchResult): void {
  if (Buffer.byteLength(JSON.stringify(reply)) > MAX_BATCH_BYTES)
    throw rpcError('INTERNAL_ERROR', { code: 'RESULT_TOO_LARGE' })
}

function batchReply(
  items: readonly BatchItem[],
  outcomes: readonly ItemResult[],
): SessionWorkspaceListBatchResult {
  const reply = {
    items: outcomes.map((item, index) =>
      items[index]?.signal.aborted ? ({ index, error: cancelled } as const) : item,
    ),
  }
  if (
    reply.items.length !== items.length ||
    reply.items.some(
      (item, index) => item.index !== index || ('result' in item && item.result.path !== items[index]?.path),
    ) ||
    !validateMethod(method, 'result', reply).ok
  )
    throw rpcError('INTERNAL_ERROR', { code: 'RESULT_INVALID' })
  assertWorkspaceListBatchSize(reply)
  return reply
}

async function prepareWorkspaceListBatch(
  session: HostSession,
  items: readonly BatchItem[],
  overallSignal: AbortSignal,
  slots: WorkspaceBatchDirectorySlots,
) {
  const sessionKey = session.key
  const assertBinding = checkSessionBinding(session, sessionKey)
  const allCancelled = () => items.every(({ signal }) => signal.aborted)
  const cancelledItems = (): ItemResult[] => items.map((_, index) => ({ index, error: cancelled }))
  let outcomes: ItemResult[]
  let rootIdentity: string | undefined
  try {
    overallSignal.throwIfAborted()
    if (allCancelled()) {
      outcomes = cancelledItems()
    } else {
      outcomes = await withWorkspaceFilesAccess(
        session,
        false,
        overallSignal,
        async (root, authority, scope) => {
          assertBinding()
          if (allCancelled()) return cancelledItems()
          const initialScope = authority.readScope
          if (root !== session.workspaceRoot || initialScope?.root !== root) throw denied()
          const authorizeRoot = () =>
            slots.run(overallSignal, () => authorizeDirectory(root, '', authority, overallSignal))
          const identity = await authorizeRoot()
          rootIdentity = identity
          const completed = await readDirectories(root, items, authority, overallSignal, slots)
          if ((await authorizeRoot()) !== identity) throw denied()
          const current = scope()
          if (
            current.root !== root ||
            current.legacyManagedRoot !== initialScope.legacyManagedRoot ||
            current.legacyDirectoryIdentity !== initialScope.legacyDirectoryIdentity
          )
            throw denied()
          assertBinding()
          return completed
        },
      )
    }
  } catch {
    if (overallSignal.aborted) throw cancelledBatch()
    throw denied()
  }
  return () => {
    if (overallSignal.aborted) throw cancelledBatch()
    // The invocation lease and Host handoff can outlive the last directory check.
    try {
      assertBinding()
      if (rootIdentity !== undefined) {
        const root = session.workspaceRoot
        if (
          realpathSync(root) !== root ||
          directoryIdentity(lstatSync(root, { bigint: true })) !== rootIdentity
        )
          throw denied()
      }
    } catch {
      throw denied()
    }
    return batchReply(items, outcomes)
  }
}

const cancelledBatch = () => rpcError('SEMANTIC_REJECTED', { code: cancelled })

/** Private directory reader also exercised directly by the filesystem tests. */
export async function sessionWorkspaceListBatch(
  session: HostSession,
  params: unknown,
  overallSignal: AbortSignal,
  itemSignals: readonly AbortSignal[],
): Promise<SessionWorkspaceListBatchResult> {
  const items = bindItemSignals(parseWorkspaceListBatch(session.key, params), overallSignal, itemSignals)
  return (
    await prepareWorkspaceListBatch(session, items, overallSignal, new WorkspaceBatchDirectorySlots())
  )()
}

type BatchAccess = {
  items: readonly BatchItem[]
  signal: AbortSignal
  slots: WorkspaceBatchDirectorySlots
  finish?: () => SessionWorkspaceListBatchResult
}
const batches = new WeakMap<object, BatchAccess>()

/** Only the Worker read registry may attach a batch to an admitted command frame. */
export function bindWorkspaceListBatch(
  frame: SessionCommandFrame,
  parsed: ReturnType<typeof parseWorkspaceListBatch>,
  signal: AbortSignal,
  itemSignals: readonly AbortSignal[],
  slots: WorkspaceBatchDirectorySlots,
) {
  const access: BatchAccess = { items: bindItemSignals(parsed, signal, itemSignals), signal, slots }
  batches.set(frame, access)
  return {
    finish() {
      if (!access.finish) throw rpcError('INTERNAL_ERROR', { code: 'RESULT_INVALID' })
      return access.finish()
    },
    release() {
      batches.delete(frame)
    },
  }
}

export async function dispatchWorkspaceListBatch(
  session: HostSession,
  frame: { sessionKey?: string },
  signal?: AbortSignal,
): Promise<void> {
  const access = batches.get(frame)
  if (!access || signal !== access.signal || frame.sessionKey !== session.key)
    throw rpcError('INVALID_PARAMS')
  access.finish = await prepareWorkspaceListBatch(session, access.items, access.signal, access.slots)
}
