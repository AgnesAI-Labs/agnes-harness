import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import {
  directory,
  executable,
  idle,
  moveExclusive,
  name,
  present,
  remove,
  requireSafe,
  stage,
  type Tree,
} from './files.js'
import { type paired, verifyApp } from './pair.js'
import { type Copy, type RecordState, rootId, type Save } from './registry.js'

type Verify = (path: string, copy: Copy) => Tree

function health(app: string) {
  const result = spawnSync(join(app, executable), ['--self-test'], {
    env: {},
    timeout: 5000,
    maxBuffer: 1024,
  })
  if (result.status !== 0 || result.stdout?.toString().trim() !== 'agh-cu-v2')
    throw new Error('HEALTH_CHECK_FAILED')
}

// A crash between publication and registry commit can leave an unregistered
// generation. Reuse it only after verifying the entire incoming signed tree.
export function publishGeneration(
  dir: string,
  app: string,
  target: ReturnType<typeof paired>,
  signal?: AbortSignal,
) {
  if (present(app)) {
    const root = verifyApp(app, target)
    health(app)
    signal?.throwIfAborted()
    requireSafe(verifyApp(app, target) === root)
    return root
  }
  const candidate = stage(dir, target.tree, (path) => verifyApp(path, target))
  const root = rootId(candidate)
  try {
    health(candidate)
    signal?.throwIfAborted()
    requireSafe(verifyApp(candidate, target) === root)
    moveExclusive(candidate, app)
  } catch (error) {
    if (present(candidate) && verifyApp(candidate, target) === root) remove(candidate, target.tree)
    throw error
  } finally {
    rmdirSync(dirname(candidate))
  }
  requireSafe(verifyApp(app, target) === root)
  return root
}

function location(path: string) {
  return present(path) ? rootId(path) : null
}

// Restore only the exact pair prepared by the interrupted transaction. Neither
// an unexpected app nor an unknown retired directory is a recovery candidate.
export function recover(dir: string, app: string, state: RecordState, save: Save, verify: Verify) {
  if (!state.pending) return state
  const {
    pending: { temp, other, repair },
  } = state
  // A repair preserves the prior owner registry but had no bundle at the
  // destination. Rollback must never search for or move the missing copy.
  const current = repair ? null : state.current
  const folder = join(dir, temp)
  const backup = join(folder, name)
  if (present(folder)) directory(folder)
  const live = location(app)
  const saved = location(backup)
  if (live !== (current?.root ?? null)) {
    requireSafe(live === (other?.root ?? null) && saved === (current?.root ?? null))
    if (current) {
      verify(backup, current)
      idle(backup)
    }
    if (other) {
      verify(app, other)
      idle(app)
    }
    if (current) moveExclusive(backup, app, !!other)
    else moveExclusive(app, backup)
  }
  if (current) verify(app, current)
  else requireSafe(!present(app))
  if (present(backup)) {
    requireSafe(other)
    const tree = verify(backup, other)
    idle(backup)
    remove(backup, tree)
  }
  if (present(folder)) rmdirSync(folder)
  const clean = { ...state, pending: null }
  save(clean)
  return clean
}

export function activate(
  dir: string,
  app: string,
  state: RecordState,
  save: Save,
  verify: Verify,
  candidate: string | undefined,
  next: RecordState,
  signal?: AbortSignal,
  repair = false,
) {
  const current = repair ? null : state.current
  const folder = candidate ? dirname(candidate) : mkdtempSync(join(dir, '.agh-cu-'))
  const backup = join(folder, name)
  const temp = basename(folder)
  const prepared = {
    ...state,
    pending: { temp, other: next.current, ...(repair ? { repair: true as const } : {}) },
  }
  const committed = { ...next, pending: { temp, other: current } }
  try {
    save(prepared)
  } catch (error) {
    if (candidate && next.current) remove(candidate, verify(candidate, next.current))
    rmdirSync(folder)
    throw error
  }
  try {
    signal?.throwIfAborted()
    if (current) {
      verify(app, current)
      idle(app)
    }
    if (candidate && next.current) {
      verify(candidate, next.current)
      moveExclusive(candidate, app, !!current)
    } else moveExclusive(app, backup)
    if (current) {
      verify(backup, current)
      idle(backup)
    }
    if (next.current) {
      verify(app, next.current)
      health(app)
      verify(app, next.current)
    }
    signal?.throwIfAborted()
  } catch (error) {
    recover(dir, app, prepared, save, verify)
    throw error
  }
  // The durable decision precedes any cleanup. On an ambiguous I/O failure
  // leave both versions intact and resolve from the journal on the next entry.
  save(committed)
  recover(dir, app, committed, save, verify)
}
