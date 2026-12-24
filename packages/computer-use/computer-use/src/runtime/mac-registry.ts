import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, normalize } from 'node:path'
import { directory, type FileRecord, present, requireSafe } from './mac-files.js'
import { acquire, management } from './mac-lock.js'

export type MacOwner = { home: string; profile: string }
export type Source = { manifest: string; signature: string; archive: string }
export type Copy = {
  root: string
  digest: string
  build: string
  sequence: number
  source: Source | null
  debug?: { identity: string; files: FileRecord }
}
type Channel = 'debug' | 'release'

// During a switch, current is always the committed side. The saved inode pairs
// distinguish a crash before rename from a crash after it, even for equal bytes.
export type RecordState = {
  schema: 1
  channel: Channel
  installationId: string
  revision: number
  owners: string[]
  current: Copy | null
  highWater: { sequence: number; digest: string; debugIdentity?: string } | null
  pending: { temp: string; other: Copy | null; repair?: true } | null
}
export type Save = (next: RecordState) => void
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const hex = (s: string) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
const positive = (n: number) => Number.isSafeInteger(n) && n > 0

export function ownerRef({ home, profile }: MacOwner) {
  requireSafe(isAbsolute(home) && profile && !/[/\\\0]/.test(profile) && profile !== '.' && profile !== '..')
  return hash(JSON.stringify([normalize(home).replace(/\/$/, ''), profile]))
}

export function rootId(path: string) {
  const stat = directory(path)
  return `${stat.dev}:${stat.ino}`
}

function validate(state: RecordState, channel: Channel) {
  const { current, owners, highWater, pending } = state
  requireSafe(
    state.schema === 1 &&
      state.channel === channel &&
      typeof state.installationId === 'string' &&
      /^[a-f0-9-]{36}$/.test(state.installationId) &&
      Number.isSafeInteger(state.revision) &&
      state.revision >= 0 &&
      Array.isArray(owners) &&
      owners.every(hex) &&
      new Set(owners).size === owners.length,
  )
  requireSafe(highWater === null || (positive(highWater.sequence) && hex(highWater.digest)))
  if (highWater?.debugIdentity !== undefined)
    requireSafe(channel === 'debug' && /^[A-F0-9]{40}$/.test(highWater.debugIdentity))
  if (current) requireSafe(current.debug?.identity === highWater?.debugIdentity)
  requireSafe(
    current === null
      ? !owners.length
      : owners.length &&
          highWater &&
          current.digest === highWater.digest &&
          current.sequence === highWater.sequence,
  )
  requireSafe(
    pending === null ||
      (typeof pending.temp === 'string' &&
        /^\.agh-cu-[a-zA-Z0-9]{6}$/.test(pending.temp) &&
        (current || pending.other) &&
        (pending.repair === undefined ||
          (pending.repair === true &&
            current &&
            pending.other?.digest === current.digest &&
            pending.other.sequence === current.sequence))),
  )
  for (const copy of [current, pending?.other ?? null]) {
    if (copy === null) continue
    if (copy.debug !== undefined)
      requireSafe(
        channel === 'debug' &&
          /^[A-F0-9]{40}$/.test(copy.debug.identity) &&
          copy.debug.files &&
          Object.values(copy.debug.files).every(
            (file) => positive(file.size) && file.size <= 1024 ** 3 && hex(file.sha256),
          ),
      )
    requireSafe(
      typeof copy.root === 'string' &&
        /^\d+:\d+$/.test(copy.root) &&
        hex(copy.digest) &&
        positive(copy.sequence) &&
        typeof copy.build === 'string' &&
        (channel === 'debug'
          ? copy.source === null
          : typeof copy.source?.manifest === 'string' &&
            typeof copy.source.signature === 'string' &&
            typeof copy.source.archive === 'string'),
    )
  }
}

const pathFor = (dir: string, channel: Channel) => join(dir, `${channel}.json`)

export function readRegistry(home: string, channel: Channel) {
  const dir = management(home, false)
  if (!dir) return
  const path = pathFor(dir, channel)
  if (!present(path)) return
  const file = lstatSync(path)
  requireSafe(
    file.isFile() &&
      file.uid === process.getuid?.() &&
      file.nlink === 1 &&
      (file.mode & 0o7777) === 0o600 &&
      file.size <= 256 * 1024 * 1024,
  )
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd)
    requireSafe(opened.ino === file.ino && opened.dev === file.dev)
    const state: RecordState = JSON.parse(readFileSync(fd, 'utf8'))
    validate(state, channel)
    return state
  } finally {
    closeSync(fd)
  }
}

export function mutate<T>(
  home: string,
  channel: Channel,
  operation: (dir: string, state: RecordState, save: Save) => T,
) {
  const release = acquire(home, true)
  try {
    const dir = management(home, false)
    requireSafe(dir)
    const path = pathFor(dir, channel)
    const state = readRegistry(home, channel) ?? {
      schema: 1,
      channel,
      installationId: randomUUID(),
      revision: 0,
      owners: [],
      current: null,
      highWater: null,
      pending: null,
    }
    const save: Save = (next) => {
      validate(next, channel)
      const tmp = join(dir, randomUUID())
      const bytes = Buffer.from(JSON.stringify(next))
      requireSafe(bytes.length <= 256 * 1024 * 1024)
      const fd = openSync(tmp, 'wx', 0o600)
      try {
        try {
          writeFileSync(fd, bytes)
          fsyncSync(fd)
        } finally {
          closeSync(fd)
        }
        renameSync(tmp, path)
      } catch (error) {
        unlinkSync(tmp)
        throw error
      }
      const parent = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      try {
        fsyncSync(parent)
      } finally {
        closeSync(parent)
      }
    }
    return operation(dir, state, save)
  } finally {
    release()
  }
}
