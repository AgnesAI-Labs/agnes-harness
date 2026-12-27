import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createPlatform } from '@agnes/host-infrastructure/adapters/platform'
import { createPrivateDirectorySync, createPrivateFileSync, renameWriteThroughSync } from '@agnes/system-node'

export function ensureDirectory(path: string): void {
  if (!existsSync(path)) createPrivateDirectorySync(path)
  const stat = lstatSync(path)
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (process.getuid !== undefined && stat.uid !== process.getuid()) ||
    (createPlatform().os !== 'win32' && (stat.mode & 0o077) !== 0)
  )
    throw new Error('Computer Use driver directory is not private')
}

export function readPrivate(path: string, maximum: number): string {
  const stat = lstatSync(path)
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    (process.getuid !== undefined && stat.uid !== process.getuid()) ||
    (createPlatform().os !== 'win32' && (stat.mode & 0o077) !== 0) ||
    stat.size > maximum
  )
    throw new Error('Computer Use private state file is unsafe')
  return readFileSync(path, 'utf8')
}

export function writePrivate(path: string, bytes: Uint8Array): void {
  const temporary = `${path}.${randomUUID()}.tmp`
  const fd = createPrivateFileSync(temporary)
  let committed = false
  try {
    try {
      writeFileSync(fd, bytes)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameWriteThroughSync(temporary, path)
    committed = true
  } finally {
    if (!committed) rmSync(temporary, { force: true })
  }
}

export async function queueDriverInstall<T>(
  queues: Map<string, Promise<void>>,
  root: string,
  operation: () => Promise<T>,
): Promise<T> {
  const prior = queues.get(root) ?? Promise.resolve()
  let release: () => void = () => undefined
  const next = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = prior.then(() => next)
  queues.set(root, tail)
  await prior
  try {
    return await operation()
  } finally {
    release()
    if (queues.get(root) === tail) queues.delete(root)
  }
}
