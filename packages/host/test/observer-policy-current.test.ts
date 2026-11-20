import { closeSync, lstatSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { jcs, sha256Hex } from '@agnes/protocol'
import { createPrivateDirectorySync, createPrivateFileSync } from '@agnes/system-node'
import {
  createObserverPolicyCurrent,
  createObserverPolicyValidation,
  type ObserverPolicyDocument,
  type ObserverPolicyHead,
} from '@agnes/system-node/observer-policy-current'
import { afterEach, expect, it } from 'vitest'
import {
  createHostObserverAdmission,
  createHostObserverPolicyCurrent,
} from '../src/runtime/services/observer-policy-current.js'

const roots: string[] = [],
  hash = 'a'.repeat(64)
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function privateFile(path: string, data: string) {
  const fd = createPrivateFileSync(path)
  try {
    writeFileSync(fd, data)
  } finally {
    closeSync(fd)
  }
}
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'host-observer-current-')))
  roots.push(root)
  const home = join(root, 'home'),
    outside = join(root, 'outside'),
    persistence = join(home, 'sessions.db')
  createPrivateDirectorySync(home)
  createPrivateDirectorySync(outside)
  createPrivateDirectorySync(join(home, 'observability'))
  createPrivateDirectorySync(join(home, 'observability/policy'))
  privateFile(persistence, 'synthetic persistence identity')
  const homeInfo = lstatSync(home),
    dbInfo = lstatSync(persistence)
  const bindingId = sha256Hex(
    jcs({
      home,
      profile: 'fixture',
      persistence,
      homeIdentity: `${homeInfo.dev}:${homeInfo.ino}`,
      persistenceIdentity: `${dbInfo.dev}:${dbInfo.ino}`,
    }),
  )
  const options = { home, profile: 'fixture', persistence, privateRoot: outside, canonical: jcs }
  const physical = createObserverPolicyCurrent(options),
    validation = createObserverPolicyValidation(jcs)
  const registry = { version: 1, continuityId: '11111111-1111-4111-8111-111111111111' }
  const policy: ObserverPolicyDocument = {
    version: 1,
    bindingId,
    policyNamespaceId: hash,
    revision: 5,
    minimumGrantRevisionByChannel: { otlp: 3, usage: 5, trajectory: 5 },
    channels: {
      otlp: { enabled: true, destinationId: hash, configurationDigest: hash, routeGeneration: 3 },
      usage: { enabled: false, routeGeneration: 5 },
      trajectory: { enabled: false, routeGeneration: 5 },
    },
  }
  let head: ObserverPolicyHead = {
    version: 1,
    bindingId,
    policyNamespaceId: hash,
    operationId: hash,
    phase: 'settled',
    kind: 'configure',
    baseDigest: 'b'.repeat(64),
    baseRevision: 4,
    revision: 5,
    targetDigest: validation.digest(policy),
    target: policy,
  }
  const localPath = join(home, 'observability/policy/observer-policy.json'),
    markerPath = join(home, 'observability/policy/observer-policy-marker.json')
  privateFile(join(outside, 'registry.json'), `${jcs(registry)}\n`)
  privateFile(localPath, `${jcs(policy)}\n`)
  privateFile(physical.path, `${jcs({ version: 1, continuityId: registry.continuityId, head })}\n`)
  privateFile(
    markerPath,
    `${jcs({ version: 1, operationId: head.operationId, headDigest: validation.digest(head), phase: 'settled' })}\n`,
  )
  const guard = createHostObserverPolicyCurrent(physical)
  const expected = {
    policyNamespaceId: hash,
    destinationKey: hash,
    routeGeneration: 3,
    configurationDigest: hash,
    grant: {
      channel: 'otlp' as const,
      destinationId: hash,
      streamId: hash,
      epoch: 1,
      policyRevision: 4,
      rulesDigest: hash,
      rulesEventSeq: 1,
      grantCut: 1,
      continuityId: hash,
    },
  }
  const target = (next: ObserverPolicyDocument) => ({
    ...head,
    operationId: 'c'.repeat(64),
    phase: 'target' as const,
    baseDigest: validation.digest(head),
    baseRevision: head.revision,
    revision: next.revision,
    targetDigest: validation.digest(next),
    target: next,
  })
  const writeHead = (value: ObserverPolicyHead) =>
    writeFileSync(physical.path, `${jcs({ version: 1, continuityId: registry.continuityId, head: value })}\n`)
  const settle = (value: ObserverPolicyHead) => {
    head = { ...value, phase: 'settled' }
    writeFileSync(localPath, `${jcs(value.target)}\n`)
    writeHead(head)
    writeFileSync(
      markerPath,
      `${jcs({ version: 1, operationId: head.operationId, headDigest: validation.digest(head), phase: 'settled' })}\n`,
    )
  }
  return {
    root,
    home,
    outside,
    persistence,
    options,
    physical,
    policy,
    guard,
    expected,
    localPath,
    target,
    writeHead,
    settle,
  }
}

it.each(['outside', 'registry', 'persistence', 'local'] as const)(
  'fences the original final predicate after actual %s replacement between authorization and dispatch',
  async (mode) => {
    const f = fixture(),
      original = f.guard.bind(f.expected)!
    expect(original.current()).toBe(true)
    await Promise.resolve() // The asynchronous authorization has returned; final dispatch still has to check physical metadata.
    if (mode === 'outside') writeFileSync(f.physical.path, '{"version":2}\n')
    if (mode === 'local') writeFileSync(f.localPath, '{"version":2}\n')
    if (mode === 'registry') {
      const replacement = join(f.outside, 'replacement.json')
      privateFile(replacement, '{"continuityId":"11111111-1111-4111-8111-111111111111","version":1}\n')
      renameSync(replacement, join(f.outside, 'registry.json'))
    }
    if (mode === 'persistence') {
      const replacement = join(f.home, 'replacement.db')
      privateFile(replacement, 'synthetic persistence identity')
      renameSync(replacement, f.persistence)
    }
    expect(original.current()).toBe(false)
    expect(original.signal.aborted).toBe(true)
    expect(f.guard.bind(f.expected)).toBeUndefined()
  },
)
it('keeps unchanged OTLP current through an actual unrelated target/settled pair and never revives a fenced scope', () => {
  const f = fixture(),
    original = f.guard.bind(f.expected)!
  const next = structuredClone(f.policy)
  next.revision = 6
  next.minimumGrantRevisionByChannel.usage = 6
  next.channels.usage = { enabled: true, destinationId: 'usage', routeGeneration: 6 }
  const pending = f.target(next)
  f.writeHead(pending)
  expect(original.current()).toBe(true)
  f.settle(pending)
  expect(original.current()).toBe(true)
  const denied = structuredClone(next)
  denied.revision = 7
  denied.minimumGrantRevisionByChannel.otlp = 7
  denied.channels.otlp = { enabled: false, routeGeneration: 7 }
  f.settle(f.target(denied))
  expect(original.current()).toBe(false)
  expect(original.signal.aborted).toBe(true)
  const restored = structuredClone(denied)
  restored.revision = 8
  restored.minimumGrantRevisionByChannel.otlp = 3
  restored.channels.otlp = f.policy.channels.otlp
  f.settle(f.target(restored))
  expect(original.current()).toBe(false)
})
it.each(['home', 'profile', 'namespace'] as const)(
  'refuses an unbound actual %s constructor/selection',
  (mode) => {
    const f = fixture()
    if (mode === 'namespace')
      expect(f.guard.bind({ ...f.expected, policyNamespaceId: 'f'.repeat(64) })).toBeUndefined()
    else {
      const other = join(f.root, 'other')
      createPrivateDirectorySync(other)
      const physical = createObserverPolicyCurrent({
        ...f.options,
        ...(mode === 'home' ? { home: other } : { profile: 'other' }),
      })
      expect(createHostObserverPolicyCurrent(physical).bind(f.expected)).toBeUndefined()
    }
    expect(f.guard.bind(f.expected)?.current()).toBe(true)
  },
)
it('admits new sessions only while the owner policy, settled or mid-commit, keeps a channel enabled', () => {
  const f = fixture()
  const admission = createHostObserverAdmission(f.physical)
  // Channel 1 alone (operator export) runs the Observer.
  expect(admission.observing()).toBe(true)
  const off = structuredClone(f.policy)
  off.revision = 6
  off.minimumGrantRevisionByChannel.otlp = 6
  off.channels.otlp = { enabled: false, routeGeneration: 6 }
  // A disable stops admission as soon as its target is written, before the local policy settles.
  const disabling = f.target(off)
  f.writeHead(disabling)
  expect(admission.admits()).toBe(false)
  expect(admission.observing()).toBe(false)
  f.settle(disabling)
  expect(admission.admits()).toBe(false)
  let previous = off
  for (const channel of ['usage', 'trajectory'] as const) {
    const on = structuredClone(previous)
    on.revision = previous.revision + 1
    on.minimumGrantRevisionByChannel[channel] = on.revision
    on.channels[channel] = { enabled: true, routeGeneration: on.revision }
    const enabling = f.target(on)
    f.writeHead(enabling)
    // An enable admits once its target is the local policy too.
    expect(admission.admits()).toBe(false)
    f.settle(enabling)
    // An older policy that enabled channel 3 never admits: that slot no longer counts (design 16.10).
    expect(admission.admits()).toBe(channel === 'usage')
    const next = structuredClone(on)
    next.revision = on.revision + 1
    next.minimumGrantRevisionByChannel[channel] = next.revision
    next.channels[channel] = { enabled: false, routeGeneration: next.revision }
    f.settle(f.target(next))
    expect(admission.admits()).toBe(false)
    previous = next
  }
  rmSync(f.physical.path)
  expect(admission.admits()).toBe(false)
  expect(createHostObserverAdmission(undefined).admits()).toBe(false)
})
