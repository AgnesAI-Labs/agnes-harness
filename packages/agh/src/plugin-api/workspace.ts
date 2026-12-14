/**
 * capability: sdk_export:workspaceDirectory
 *
 * 能力名：workspaceDirectory
 * 它做什么：解析当前会话工作区，并提供 confined 的创建、读取、写入和原子发布助手，防止路径逃逸。
 *   插件用 ensure(agent, signal) 取工作区根，再用 readFile/writeFile/ensureDirectory/publishFile/publishDirectory
 *   安全地创建、读取和发布 PPTD 工程与 PPTX 成品。
 * 源码里的调用形态：
 *   const root = await ctx.workingDirectory.ensure(agent, signal)
 *   await ctx.workingDirectory.publishFile(root, 'deck/output.pptx', bytes, { replace: false })
 * 为什么现有插件面替代不了：AGH 工具没有解析当前会话工作区的标准接口，
 *   插件无法安全隔离 PPTD 工程和成品目录。
 */
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  link,
  lstat,
  mkdir,
  open,
  readFile as fsReadFile,
  realpath,
  rename,
  rm,
  unlink
} from 'node:fs/promises'
import path from 'node:path'

export interface AgentLike {
  readonly id: string
  readonly session?: unknown
  readonly ctx?: unknown
}

export interface WorkingDirectoryHost {
  ensure(agent: AgentLike, signal?: AbortSignal): Promise<string>
}

export interface WorkspaceReadOptions {
  maxBytes?: number
}

export interface WorkspaceWriteOptions {
  mode?: number
  replace?: boolean
}

export type WorkspaceDirectoryWriter = (stagingDirectory: string) => Promise<void>

export interface WorkingDirectoryService {
  ensure(agent: AgentLike, signal?: AbortSignal): Promise<string>
  resolve(root: string, relative: string): string
  readFile(root: string, relative: string, options?: WorkspaceReadOptions): Promise<Buffer>
  writeFile(root: string, relative: string, data: Uint8Array | string, options?: WorkspaceWriteOptions): Promise<string>
  ensureDirectory(root: string, relative: string): Promise<string>
  publishFile(root: string, relative: string, data: Uint8Array, options?: WorkspaceWriteOptions): Promise<string>
  publishDirectory(
    root: string,
    relative: string,
    writer: WorkspaceDirectoryWriter,
    options?: WorkspaceWriteOptions
  ): Promise<string>
}

const BACKSLASH = String.fromCharCode(92)
const NUL = String.fromCharCode(0)

function safeRelative(relative: string, label = 'path'): string {
  if (typeof relative !== 'string' || relative === '' || relative.includes(NUL) || relative.includes(BACKSLASH)) {
    throw new Error(`${label} must be a workspace-relative path`)
  }
  if (path.posix.isAbsolute(relative)) throw new Error(`${label} must stay inside the workspace`)
  const normalized = path.posix.normalize(relative)
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`${label} must stay inside the workspace`)
  }
  return normalized
}

function inside(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${path.sep}`)
}

async function canonicalRoot(root: string): Promise<string> {
  const target = await realpath(root)
  const info = await lstat(target)
  if (!info.isDirectory()) throw new Error('workspace root must be a directory')
  return target
}

function lexicalPath(root: string, relative: string, label?: string): string {
  const safe = safeRelative(relative, label)
  const target = path.resolve(root, ...safe.split('/'))
  if (target === root || !inside(root, target)) {
    throw new Error(`${label ?? 'path'} must stay inside the workspace`)
  }
  return target
}

async function canonicalParent(base: string, target: string): Promise<string> {
  const parent = path.dirname(target)
  await mkdir(parent, { recursive: true })
  const canonical = await realpath(parent)
  if (!inside(base, canonical)) throw new Error('path escapes the workspace')
  return canonical
}

async function readWorkspaceFile(
  root: string,
  relative: string,
  options: WorkspaceReadOptions = {}
): Promise<Buffer> {
  const base = await canonicalRoot(root)
  const lexical = lexicalPath(base, relative)
  const info = await lstat(lexical)
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('path must be a regular workspace file')
  if (options.maxBytes !== undefined && info.size > options.maxBytes) {
    throw new Error('workspace file exceeds the byte limit')
  }
  const target = await realpath(lexical)
  if (!inside(base, target)) throw new Error('path escapes the workspace')
  return fsReadFile(target)
}

async function writeWorkspaceFile(
  root: string,
  relative: string,
  data: Uint8Array | string,
  options: WorkspaceWriteOptions = {}
): Promise<string> {
  const base = await canonicalRoot(root)
  const lexical = lexicalPath(base, relative)
  const parent = await canonicalParent(base, lexical)
  const target = path.join(parent, path.basename(lexical))
  const handle = await open(
    target,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0),
    options.mode ?? 0o600
  )
  try {
    await handle.writeFile(data)
    await handle.sync()
  } finally {
    await handle.close()
  }
  return target
}

async function ensureWorkspaceDirectory(root: string, relative: string): Promise<string> {
  const base = await canonicalRoot(root)
  const lexical = lexicalPath(base, relative)
  await mkdir(lexical, { recursive: true })
  const target = await realpath(lexical)
  if (target === base || !inside(base, target)) throw new Error('path escapes the workspace')
  const info = await lstat(target)
  if (!info.isDirectory()) throw new Error('path must be a workspace directory')
  return target
}

async function publishWorkspaceFile(
  root: string,
  relative: string,
  data: Uint8Array,
  options: WorkspaceWriteOptions = {}
): Promise<string> {
  const base = await canonicalRoot(root)
  const lexical = lexicalPath(base, relative)
  const parent = await canonicalParent(base, lexical)
  const target = path.join(parent, path.basename(lexical))
  const temporary = path.join(parent, `.${path.basename(target)}.${randomUUID()}.tmp`)
  const handle = await open(temporary, 'wx', options.mode ?? 0o600)
  try {
    await handle.writeFile(data)
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    if (options.replace === true) {
      await rename(temporary, target)
    } else {
      try {
        await link(temporary, target)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new Error(`output already exists: ${relative}`)
        }
        throw error
      }
      await unlink(temporary)
    }
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
  return target
}

async function publishWorkspaceDirectory(
  root: string,
  relative: string,
  writer: WorkspaceDirectoryWriter,
  options: WorkspaceWriteOptions = {}
): Promise<string> {
  if (typeof writer !== 'function') throw new Error('publishDirectory writer must be a function')
  const base = await canonicalRoot(root)
  const lexical = lexicalPath(base, relative)
  const parent = await canonicalParent(base, lexical)
  const target = path.join(parent, path.basename(lexical))
  const staging = path.join(parent, `.${path.basename(target)}.${randomUUID()}.stage`)
  const backup = path.join(parent, `.${path.basename(target)}.${randomUUID()}.backup`)
  await mkdir(staging, { recursive: false, mode: 0o700 })
  try {
    await writer(staging)
    if (options.replace === true) {
      let existing = false
      try {
        const info = await lstat(target)
        if (!info.isDirectory() || info.isSymbolicLink()) {
          throw new Error('replace target must be a directory')
        }
        await rename(target, backup)
        existing = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      try {
        await rename(staging, target)
      } catch (error) {
        if (existing) await rename(backup, target).catch(() => {})
        throw error
      }
      if (existing) await rm(backup, { recursive: true, force: true }).catch(() => {})
    } else {
      try {
        await rename(staging, target)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EEXIST' || code === 'ENOTEMPTY') {
          throw new Error(`output directory already exists: ${relative}`)
        }
        throw error
      }
    }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
  return target
}

export function createWorkingDirectoryService(host: WorkingDirectoryHost): WorkingDirectoryService {
  return {
    ensure(agent, signal) {
      if (!agent || typeof agent.id !== 'string' || agent.id === '') {
        throw new Error('workingDirectory.ensure requires an agent with an id')
      }
      return host.ensure(agent, signal)
    },
    resolve(root, relative) {
      return lexicalPath(path.resolve(root), relative)
    },
    readFile: readWorkspaceFile,
    writeFile: writeWorkspaceFile,
    ensureDirectory: ensureWorkspaceDirectory,
    publishFile: publishWorkspaceFile,
    publishDirectory: publishWorkspaceDirectory
  }
}
