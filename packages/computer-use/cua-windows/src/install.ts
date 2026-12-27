import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type OwnerScope, ownerRef } from '@agnes/cua/owner'
import { executable, requireSafe } from './files.js'
import {
  type FileRecord,
  paired,
  sha,
  type Tree,
  verifyTree,
  type WindowsPayload,
  windowsArchitecture,
} from './pair.js'

export { type WindowsPayload, windowsArchitecture } from './pair.js'

export type VerifiedWindows = ReturnType<ReturnType<typeof windowsInstaller>['verify']>

type Copy = {
  digest: string
  build: string
  sequence: number
  debug?: { identity: string; files: FileRecord }
}

type RecordState = {
  schema: 1
  channel: 'debug' | 'release'
  installationId: string
  revision: number
  owners: string[]
  current: Copy | null
  highWater: { sequence: number; digest: string; debugIdentity?: string } | null
}

const product = 'Agnes Harness'

function checked<T>(operation: () => T): T {
  try {
    return operation()
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error
    if (error instanceof Error && /^[A-Z_]+$/.test(error.message)) throw error
    throw new Error('INSTALL_FAILED')
  }
}

function directory(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  requireSafe(stat?.isDirectory() && !stat.isSymbolicLink())
  return stat
}

function present(path: string) {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined
}

function management(localAppData: string, create: boolean) {
  directory(localAppData)
  let dir = localAppData
  for (const part of [product, '.agh-computer-use']) {
    dir = join(dir, part)
    if (!present(dir)) {
      if (!create) return
      mkdirSync(dir, { mode: 0o700 })
    }
    directory(dir)
  }
  return dir
}

function withLock<T>(localAppData: string, exclusive: boolean, operation: () => T): T {
  const dir = management(localAppData, true)
  requireSafe(dir)
  const path = join(dir, 'installation.lock')
  const db = new DatabaseSync(path)
  try {
    try {
      requireSafe(db.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode === 'delete')
      db.exec(exclusive ? 'BEGIN EXCLUSIVE' : 'BEGIN; SELECT count(*) FROM sqlite_schema')
    } catch {
      throw new Error('HELPER_RUNNING')
    }
    return operation()
  } finally {
    db.close()
  }
}

function registryPath(dir: string, channel: 'debug' | 'release') {
  return join(dir, `registry-${channel}.json`)
}

function readState(localAppData: string, channel: 'debug' | 'release') {
  const dir = management(localAppData, false)
  if (!dir) return { dir: undefined, state: undefined }
  const path = registryPath(dir, channel)
  if (!present(path)) return { dir, state: undefined }
  const stat = lstatSync(path)
  requireSafe(stat.isFile() && !stat.isSymbolicLink() && stat.size <= 256 * 1024 * 1024)
  const state = JSON.parse(readFileSync(path, 'utf8')) as RecordState
  requireSafe(
    state.schema === 1 &&
      state.channel === channel &&
      typeof state.installationId === 'string' &&
      /^[a-f0-9-]{36}$/.test(state.installationId) &&
      Number.isSafeInteger(state.revision) &&
      state.revision >= 0 &&
      Array.isArray(state.owners) &&
      state.owners.every((owner) => /^[a-f0-9]{64}$/.test(owner)) &&
      new Set(state.owners).size === state.owners.length,
  )
  return { dir, state }
}

function saveState(dir: string, channel: 'debug' | 'release', state: RecordState) {
  const path = registryPath(dir, channel)
  const temp = join(dir, randomUUID())
  try {
    writeFileSync(temp, JSON.stringify(state), { flag: 'wx', mode: 0o600, flush: true })
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

function health(bin: string) {
  const result = spawnSync(bin, ['--self-test'], {
    env: {},
    timeout: 5000,
    maxBuffer: 1024,
    windowsHide: true,
  })
  if (result.status !== 0 || result.stdout?.toString().trim() !== 'agh-cu-v2')
    throw new Error('HEALTH_CHECK_FAILED')
}

function writeTree(root: string, tree: Tree) {
  for (const [key, bytes] of tree) {
    if (!key) continue
    const path = join(root, ...key.split('/'))
    if (bytes === null) {
      mkdirSync(path, { recursive: true, mode: 0o700 })
      continue
    }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 })
  }
}

function removeTree(root: string) {
  rmSync(root, { recursive: true, force: true })
}

type Removal = {
  installationId: string
  owner: string
  revision: number
  otherOwners: number
  build: string
  expires: number
}

export function windowsInstaller(
  payload: WindowsPayload,
  scope: OwnerScope,
  env: NodeJS.ProcessEnv = process.env,
) {
  const localAppData = env.LOCALAPPDATA ?? ''
  requireSafe(localAppData && isAbsolute(localAppData))
  const embedded = { ...payload }
  const channel = embedded.channel === 'release' ? 'release' : 'debug'
  const debugIdentity =
    channel === 'release' ? undefined : 'debugIdentity' in embedded ? embedded.debugIdentity : undefined
  const owner = ownerRef(scope)
  const root = join(localAppData, product, 'Computer Use')
  let cached: ReturnType<typeof paired> | undefined

  function target() {
    cached ??= paired(embedded)
    return cached
  }

  function generation() {
    const { digest } = target()
    requireSafe(/^[a-f0-9]{64}$/.test(digest))
    return join(root, digest)
  }

  function registration(state: RecordState): Removal {
    requireSafe(state.owners.includes(owner))
    requireSafe(state.current)
    return {
      installationId: state.installationId,
      owner,
      revision: state.revision,
      otherOwners: state.owners.length - 1,
      build: state.current.build,
      expires: Date.now() + 60_000,
    }
  }

  function verify() {
    return checked(() => {
      const { state } = readState(localAppData, channel)
      if (!present(root)) throw new Error('NOT_INSTALLED')
      directory(root)
      const app = generation()
      if (!present(app)) throw new Error('NOT_INSTALLED')
      const bundle = target()
      verifyTree(app, bundle)
      if (!state?.current || state.current.digest !== bundle.digest) throw new Error('NOT_INSTALLED')
      requireSafe(
        state.current.sequence === bundle.manifest.releaseSequence &&
          state.current.build === bundle.manifest.helperBuild &&
          (state.highWater?.debugIdentity ?? undefined) === debugIdentity,
      )
      const bytes = readFileSync(join(app, executable))
      return {
        app,
        helperBuild: bundle.manifest.helperBuild,
        capabilitySet: bundle.manifest.capabilitySet,
        ...(bundle.debug && { debugIdentity: bundle.debug.identity }),
        contractSha256: bundle.manifest.contractSha256,
        manifestDigest: bundle.digest,
        executableSha256: sha(bytes),
        ...(embedded.channel === 'release' && { channel: 'release' as const }),
      }
    })
  }

  function install(signal?: AbortSignal) {
    checked(() => {
      signal?.throwIfAborted()
      windowsArchitecture()
      const bundle = target()
      withLock(localAppData, true, () => {
        const dir = management(localAppData, true)
        requireSafe(dir)
        const { state: existing } = readState(localAppData, channel)
        if (!present(root)) mkdirSync(root, { mode: 0o700 })
        directory(root)
        const app = generation()
        const owners = existing?.owners.includes(owner)
          ? existing.owners
          : [...(existing?.owners ?? []), owner]
        const next: RecordState = existing ?? {
          schema: 1,
          channel,
          installationId: randomUUID(),
          revision: 0,
          owners: [],
          current: null,
          highWater: null,
        }
        if (existing?.current?.digest === bundle.digest && present(app)) {
          verify()
          if (!existing.owners.includes(owner))
            saveState(dir, channel, { ...existing, revision: existing.revision + 1, owners })
          return
        }
        if (existing?.current && existing.owners.some((id) => id !== owner))
          throw new Error('UPDATE_DEFERRED')
        if (existing?.current && !existing.owners.includes(owner)) throw new Error('DENIED')
        const watermark = existing?.highWater
        if (
          watermark &&
          (bundle.manifest.releaseSequence < watermark.sequence ||
            (channel === 'release' &&
              bundle.manifest.releaseSequence === watermark.sequence &&
              bundle.digest !== watermark.digest))
        )
          throw new Error('DOWNGRADE_REFUSED')
        // Publish immutable files before committing the registry. A retry after a crash
        // may reuse only the exact staged directory and must recheck its complete tree.
        const pending = join(dir, `pending-${channel}-${bundle.digest}`)
        const identity = (path: string) => {
          const stat = lstatSync(path, { bigint: true })
          requireSafe(stat.isDirectory() && stat.ino !== 0n)
          return `${stat.dev}:${stat.ino}`
        }
        if (present(app)) {
          requireSafe(present(pending))
          const record = lstatSync(pending)
          requireSafe(record.isFile() && record.nlink === 1 && record.size <= 128)
          requireSafe(readFileSync(pending, 'utf8') === identity(app))
        } else {
          const stage = mkdtempSync(join(dir, 'stage-'))
          try {
            writeTree(stage, bundle.tree)
            verifyTree(stage, bundle)
            health(join(stage, executable))
            signal?.throwIfAborted()
            const receipt = join(dir, randomUUID())
            try {
              writeFileSync(receipt, identity(stage), { flag: 'wx', mode: 0o600, flush: true })
              renameSync(receipt, pending)
            } finally {
              rmSync(receipt, { force: true })
            }
            requireSafe(!present(app))
            renameSync(stage, app)
          } finally {
            removeTree(stage)
          }
        }
        verifyTree(app, bundle)
        health(join(app, executable))
        verifyTree(app, bundle)
        signal?.throwIfAborted()
        const current: Copy = {
          digest: bundle.digest,
          build: bundle.manifest.helperBuild,
          sequence: bundle.manifest.releaseSequence,
          ...(bundle.debug ? { debug: bundle.debug } : {}),
        }
        saveState(dir, channel, {
          ...next,
          revision: next.revision + 1,
          owners,
          current,
          highWater: {
            sequence: bundle.manifest.releaseSequence,
            digest: bundle.digest,
            ...(debugIdentity ? { debugIdentity } : {}),
          },
        })
        // The registration is already durable. Receipt cleanup cannot undo it.
        try {
          rmSync(pending, { force: true })
        } catch {
          // A registered generation never consults the pending receipt.
        }
      })
    })
  }

  function removal() {
    return checked(() => {
      verify()
      const { state } = readState(localAppData, channel)
      requireSafe(state)
      return registration(state)
    })
  }

  function uninstall(proof?: Removal) {
    return checked(() => {
      verify()
      const bundle = target()
      return withLock(localAppData, true, () => {
        const dir = management(localAppData, true)
        requireSafe(dir)
        const { state } = readState(localAppData, channel)
        requireSafe(state?.current)
        const scope = registration(state)
        if (
          proof &&
          (proof.installationId !== scope.installationId ||
            proof.owner !== owner ||
            proof.revision !== scope.revision ||
            !(proof.expires > Date.now()))
        )
          throw new Error('STALE_REVISION')
        if (state.current.digest !== bundle.digest) throw new Error('UPDATE_DEFERRED')
        const owners = state.owners.filter((id) => id !== owner)
        if (owners.length) {
          saveState(dir, channel, { ...state, revision: state.revision + 1, owners })
          return 'retained'
        }
        const app = verify().app
        removeTree(app)
        saveState(dir, channel, { ...state, revision: state.revision + 1, owners: [], current: null })
        return 'removed'
      })
    })
  }

  return {
    // Explicit removal retains the channel registry, including its rollback protection.
    firstInstall: () => checked(() => !readState(localAppData, channel).state),
    get app() {
      return generation()
    },
    install,
    verify,
    removal,
    uninstall,
  }
}
