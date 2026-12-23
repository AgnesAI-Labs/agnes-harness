import { type BigIntStats, lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { HostSession } from '@agnes/host'
import {
  rpcError,
  type SessionWorkspaceListBatchParams,
  type SessionWorkspaceListBatchResult,
  validateMethod,
} from '@agnes/protocol'
import {
  collectWorkspaceList,
  ignoredBy,
  ignoreFiles,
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

function requireBatch(
  sessionKey: string,
  params: unknown,
  overallSignal: AbortSignal,
  itemSignals: readonly AbortSignal[],
) {
  const invalid = () => rpcError('INVALID_PARAMS')
  if (!validateMethod(method, 'params', params).ok) throw invalid()
  const { sessionId, items } = params as SessionWorkspaceListBatchParams
  if (
    sessionId !== sessionKey ||
    Reflect.ownKeys(params as object).length !== 2 ||
    items.some((item) => Reflect.ownKeys(item).length !== 2) ||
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
  if (
    new Set(snapshot.map(({ path }) => path)).size !== items.length ||
    new Set(snapshot.map(({ requestId }) => requestId)).size !== items.length ||
    new Set([overallSignal, ...snapshot.map(({ signal }) => signal)]).size !== items.length + 1
  )
    throw invalid()
  return Object.freeze(snapshot)
}

function checkSessionBinding(session: HostSession, sessionKey: string) {
  const { d, workspaceRoot, yolo, pluginGenerationId } = session
  const { workspaceInvocation, workspacePublication, workspaceIdentity } = d
  if (
    !workspaceInvocation ||
    (workspaceIdentity &&
      (workspaceIdentity.sessionKey !== sessionKey || workspaceIdentity.canonicalRoot !== workspaceRoot))
  )
    throw denied()
  return () => {
    if (
      session.key !== sessionKey ||
      session.d !== d ||
      session.workspaceRoot !== workspaceRoot ||
      session.yolo !== yolo ||
      session.pluginGenerationId !== pluginGenerationId ||
      d.workspaceInvocation !== workspaceInvocation ||
      d.workspacePublication !== workspacePublication ||
      d.workspaceIdentity !== workspaceIdentity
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
      items.map(({ path, signal }) =>
        readWorkspaceBatchDirectory(root, path, authority, git.read, AbortSignal.any([overall, signal])),
      ),
    )
    return await Promise.all(items.map(({ signal }, index) => finishDirectory(settled[index], index, signal)))
  } finally {
    git.release()
  }
}

async function finishDirectory(
  read: PromiseSettledResult<DirectoryRead> | undefined,
  index: number,
  signal: AbortSignal,
): Promise<ItemResult> {
  try {
    signal.throwIfAborted()
    if (!read) throw denied()
    if (read.status === 'rejected') throw read.reason
    // A completed directory can sit behind another directory's I/O.
    await read.value.recheck()
    signal.throwIfAborted()
    return { index, result: read.value.result }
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

/** Worker-private entry point. Only the cancellation registry supplies these independent signals. */
export async function sessionWorkspaceListBatch(
  session: HostSession,
  params: unknown,
  overallSignal: AbortSignal,
  itemSignals: readonly AbortSignal[],
): Promise<SessionWorkspaceListBatchResult> {
  const sessionKey = session.key
  const items = requireBatch(sessionKey, params, overallSignal, itemSignals)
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
          const identity = await authorizeDirectory(root, '', authority, overallSignal)
          rootIdentity = identity
          const completed = await readDirectories(root, items, authority, overallSignal)
          if ((await authorizeDirectory(root, '', authority, overallSignal)) !== identity) throw denied()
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
    assertBinding()
    overallSignal.throwIfAborted()
    if (rootIdentity !== undefined) {
      const root = session.workspaceRoot
      if (
        realpathSync(root) !== root ||
        directoryIdentity(lstatSync(root, { bigint: true })) !== rootIdentity
      )
        throw denied()
    }
  } catch {
    if (overallSignal.aborted) throw rpcError('SEMANTIC_REJECTED', { code: cancelled })
    throw denied()
  }
  // Lease cleanup can outlive the invocation callback and its last directory check.
  return batchReply(items, outcomes)
}
