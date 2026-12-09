/**
 * capability: ctx.fs
 *
 * 能力名: ctx.fs
 *
 * 做什么:
 *   给插件一个以工作目录为根的受限文件系统：路径解析与遏制（不得越出根目录）、
 *   读字节/读文本、原子写（临时文件 + rename）、mkdirp、枚举目录、删除。
 *   快照备份与还原靠它把版本文件逐字节落盘、并在崩溃后可重跑收敛。
 *
 * 源码里的调用形态:
 *   const abs = ctx.fs.resolve('<dsh home>/rewind-snapshots/x/1')
 *   await ctx.fs.write(abs, bytes, { atomic: true })
 *   await ctx.fs.read(abs)            // Uint8Array
 *   await ctx.fs.stat(abs)            // undefined 表示不存在
 *
 * 为什么现有插件面替代不了:
 *   现有插件面只给了工作区的只读视图与 shell 执行通道：只读视图拿不到备份根目录
 *   （它在工作区之外），shell 拼命令则无法保证原子替换、路径遏制与跨平台一致，
 *   并且无法区分「不存在」与「不可读」，插件只能靠字符串解析输出，安全与完整性都不可控。
 */

import { mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path'

import { randomUUID } from 'node:crypto'

export const capability = 'ctx.fs' as const

export const summary =
  '解决插件无法按工作目录根做受限字节级读写与原子落盘的问题，增加路径遏制、原子写、目录枚举与删除的能力。'

export type FsKind = 'file' | 'dir' | 'symlink' | 'other'

export interface FsStat {
  readonly kind: FsKind
  readonly size: number
  readonly mtimeMs: number
}

export interface FsWriteOptions {
  /** 默认 true：先写同目录临时文件再 rename，避免半写。 */
  readonly atomic?: boolean
  readonly mode?: number
}

export interface FsService {
  root(): string
  resolve(path: string): string
  stat(path: string): Promise<FsStat | undefined>
  read(path: string): Promise<Uint8Array>
  readText(path: string): Promise<string>
  write(path: string, data: Uint8Array | string, options?: FsWriteOptions): Promise<void>
  mkdirp(path: string): Promise<void>
  list(path: string): Promise<readonly string[]>
  remove(path: string): Promise<void>
}

export class PathOutsideRootError extends Error {
  constructor(readonly target: string, readonly root: string) {
    super(`ctx.fs: path escapes root: ${target}`)
    this.name = 'PathOutsideRootError'
  }
}

function withinRoot(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep + '..') && !isAbsolute(rel))
}

export function createFsService(root: string): FsService {
  const base = resolvePath(root)

  const resolve = (path: string): string => {
    const target = isAbsolute(path) ? resolvePath(path) : resolvePath(base, path)
    if (!withinRoot(base, target)) throw new PathOutsideRootError(target, base)
    return target
  }

  const kindOf = (value: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): FsKind =>
    value.isFile() ? 'file' : value.isDirectory() ? 'dir' : value.isSymbolicLink() ? 'symlink' : 'other'

  return {
    root: () => base,

    resolve,

    async stat(path) {
      try {
        const info = await stat(resolve(path))
        return { kind: kindOf(info), size: info.size, mtimeMs: info.mtimeMs }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      }
    },

    async read(path) {
      return new Uint8Array(await readFile(resolve(path)))
    },

    async readText(path) {
      return readFile(resolve(path), 'utf8')
    },

    async write(path, data, options) {
      const target = resolve(path)
      const atomic = options?.atomic ?? true
      await mkdir(dirname(target), { recursive: true })
      if (!atomic) {
        await writeDirect(target, data, options?.mode)
        return
      }
      const temp = join(dirname(target), `.${randomUUID()}.tmp`)
      await writeDirect(temp, data, options?.mode)
      await rename(temp, target)
    },

    async mkdirp(path) {
      await mkdir(resolve(path), { recursive: true })
    },

    async list(path) {
      const entries = await readdir(resolve(path), { withFileTypes: true })
      return entries.map(entry => entry.name)
    },

    async remove(path) {
      await rm(resolve(path), { recursive: true, force: true })
    },
  }
}

async function writeDirect(target: string, data: Uint8Array | string, mode?: number): Promise<void> {
  const handle = await open(target, 'w', mode)
  try {
    if (typeof data === 'string') await handle.writeFile(data, 'utf8')
    else await handle.writeFile(data)
    await handle.sync()
  } finally {
    await handle.close()
  }
}
