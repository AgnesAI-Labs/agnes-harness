import { lstatSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { directory, executable, idle, moveExclusive, name, present, requireSafe, stage } from './files.js'
import { supportDirectory } from './lock.js'
import { type MacPayload, paired, sha, verifyApp } from './pair.js'
import {
  type Copy,
  type MacOwner,
  mutate,
  ownerRef,
  type RecordState,
  readRegistry,
  rootId,
} from './registry.js'
import { activate, recover } from './switch.js'

export { type MacPayload, macArchitecture } from './pair.js'

export type VerifiedMac = ReturnType<ReturnType<typeof macInstaller>['verify']>

function checked<T>(operation: () => T): T {
  try {
    return operation()
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error
    if (error instanceof Error && /^[A-Z_]+$/.test(error.message)) throw error
    throw new Error('INSTALL_FAILED')
  }
}

type Removal = {
  installationId: string
  owner: string
  revision: number
  otherOwners: number
  build: string
  expires: number
}

export function macInstaller(payload: MacPayload, home: string, scope: MacOwner) {
  const embedded = { ...payload }
  const channel = embedded.channel ?? 'debug'
  const debugIdentity =
    embedded.channel === 'release' || embedded.channel === 'local' ? undefined : embedded.debugIdentity
  const owner = ownerRef(scope)
  const folders = ['Agnes Harness', 'Computer Use']
  const filename = channel === 'debug' ? 'AGH Computer Use Dev.app' : name
  const app = join(home, 'Library', 'Application Support', ...folders, filename)

  function installed() {
    return !!supportDirectory(home, false, ...folders) && present(app)
  }

  function checker(target: ReturnType<typeof paired>) {
    const pairs = new Map([[target.digest, target]])
    return (path: string, copy: Copy) => {
      // Debug builds rotate their manifest keys. Validate retired files against
      // the recorded hashes and the incoming build's pinned leaf, never an old key.
      requireSafe(copy.debug?.identity === debugIdentity)
      if (debugIdentity && copy.digest !== target.digest) {
        requireSafe(copy.debug && verifyApp(path, target, copy.debug.files) === copy.root)
        return target.tree
      }
      let bundle = pairs.get(copy.digest)
      if (!bundle) {
        requireSafe(copy.source)
        bundle = paired(embedded, { source: copy.source, digest: copy.digest })
        pairs.set(copy.digest, bundle)
      }
      requireSafe(
        copy.build === bundle.manifest.helperBuild &&
          copy.sequence === bundle.manifest.releaseSequence &&
          isDeepStrictEqual(copy.debug, bundle.debug) &&
          verifyApp(path, bundle) === copy.root,
      )
      return bundle.tree
    }
  }

  function registration(state: RecordState) {
    if (!state.owners.includes(owner)) throw new Error('DENIED')
    if (state.pending) throw new Error('UPDATE_DEFERRED')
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
      if (!installed()) throw new Error('NOT_INSTALLED')
      const target = paired(embedded)
      const { tree, manifest, digest } = target
      const binary = tree.get(executable)
      requireSafe(binary)
      const root = verifyApp(app, target)
      const state = readRegistry(home, channel)
      if (state) {
        registration(state)
        requireSafe(
          state.current?.digest === digest &&
            state.current.root === root &&
            state.current.sequence === manifest.releaseSequence &&
            state.current.build === manifest.helperBuild &&
            isDeepStrictEqual(state.current.debug, target.debug),
        )
      } else {
        // Only ad hoc debug builds predate the owner registry.
        requireSafe(channel === 'debug' && manifest.identity.publisher === 'adhoc')
      }
      return {
        app,
        helperBuild: manifest.helperBuild,
        capabilitySet: manifest.capabilitySet,
        ...(target.debug && { debugIdentity: target.debug.identity }),
        contractSha256: manifest.contractSha256,
        manifestDigest: digest,
        executableSha256: sha(binary),
        ...(embedded.channel === 'local'
          ? { channel: 'local' as const, certificate: embedded.certificate }
          : {}),
        ...(embedded.channel === 'release' ? { channel: 'release' as const, teamId: embedded.teamId } : {}),
      }
    })
  }

  function install(signal?: AbortSignal) {
    checked(() => {
      signal?.throwIfAborted()
      const target = paired(embedded)
      const { manifest, digest, debug } = target
      const sequence = manifest.releaseSequence
      const check = checker(target)
      installed()
      mutate(home, channel, (dir, initial, save) => {
        const state = recover(dir, app, initial, save, check)
        const { current, owners, highWater } = state
        const revision = state.revision + 1
        if (highWater?.debugIdentity && highWater.debugIdentity !== debugIdentity)
          throw new Error('SIGNING_IDENTITY_CHANGED')
        if (highWater && (channel !== 'debug' || highWater.debugIdentity)) {
          if (sequence < highWater.sequence) throw new Error('DOWNGRADE_REFUSED')
          if (sequence === highWater.sequence && digest !== highWater.digest)
            throw new Error('RELEASE_CONFLICT')
        }
        // Preserve the registered inode when upgrading an idle ~/Applications copy.
        // Older development builds also used the production filename.
        supportDirectory(home, true, ...folders)
        const legacy = join(home, 'Applications')
        if (current && !present(app) && present(legacy)) {
          directory(legacy)
          for (const oldName of new Set([filename, name])) {
            const old = join(legacy, oldName)
            if (!present(old) || rootId(old) !== current.root) continue
            if (!owners.includes(owner) || owners.length !== 1) throw new Error('UPDATE_DEFERRED')
            check(old, current)
            idle(old)
            moveExclusive(old, app)
            break
          }
        }
        const repair = !!current && !installed()
        if (repair) {
          if (!owners.includes(owner)) throw new Error('DENIED')
          if (current.digest !== digest) throw new Error('UPDATE_DEFERRED')
        } else if (current) {
          check(app, current)
          if (current.digest === digest) {
            if (!owners.includes(owner)) save({ ...state, revision, owners: [...owners, owner] })
            return
          }
          if (!owners.includes(owner) || owners.length !== 1) throw new Error('UPDATE_DEFERRED')
          requireSafe(channel !== 'debug' || debugIdentity)
          idle(app)
        }
        const source =
          channel !== 'debug'
            ? { manifest: embedded.manifest, archive: embedded.archive, signature: embedded.signature }
            : null
        const next = (root: string): RecordState => ({
          ...state,
          revision,
          owners: repair ? owners : [owner],
          highWater: { sequence, digest, ...(debugIdentity ? { debugIdentity } : {}) },
          current: {
            root,
            digest,
            sequence,
            source,
            build: manifest.helperBuild,
            ...(debug ? { debug } : {}),
          },
        })
        if (!current && installed()) {
          requireSafe(channel === 'debug' && !highWater)
          save(next(verifyApp(app, target)))
          return
        }
        const candidate = stage(dir, target.tree, (path) => verifyApp(path, target))
        activate(dir, app, state, save, check, candidate, next(rootId(candidate)), signal, repair)
      })
    })
  }

  function removal() {
    return checked(() => {
      verify()
      const state = readRegistry(home, channel)
      if (!state) throw new Error('DENIED')
      return registration(state)
    })
  }

  // Invalidate only this installation owner's history, including pending tickets.
  // A later install creates a fresh random epoch even if Desktop is still running.
  function retireHistory() {
    const path = join(scope.home, 'desktop-history-' + owner + '.epoch')
    if (!present(path)) return
    directory(scope.home)
    const file = lstatSync(path)
    requireSafe(
      file.isFile() &&
        file.size === 32 &&
        file.uid === process.getuid?.() &&
        file.nlink === 1 &&
        !(file.mode & 0o7077),
    )
    unlinkSync(path)
  }

  function uninstall(proof?: Removal) {
    return checked(() => {
      installed()
      const target = paired(embedded)
      const check = checker(target)
      return mutate(home, channel, (dir, initial, save) => {
        const state = recover(dir, app, initial, save, check)
        if (!state.current && !installed()) return 'absent'
        requireSafe(state.current && state.current.digest === target.digest)
        check(app, state.current)
        const scope = registration(state)
        if (
          proof &&
          (proof.installationId !== scope.installationId ||
            proof.owner !== owner ||
            proof.revision !== scope.revision ||
            !(proof.expires > Date.now()))
        )
          throw new Error('STALE_REVISION')
        const owners = state.owners.filter((id) => id !== owner)
        const next = { ...state, revision: state.revision + 1, owners }
        if (owners.length) {
          retireHistory()
          save(next)
          return 'retained'
        }
        idle(app)
        retireHistory()
        activate(dir, app, state, save, check, undefined, { ...next, current: null })
        return 'removed'
      })
    })
  }
  return { app, install, verify, removal, uninstall }
}
