import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import type {
  Backend,
  Call,
  ConformanceSuite,
  Connection,
  GrantState,
  LaunchSpec,
  Platform,
} from '@agnes/cua-contract'
import { wireMethods } from '@agnes/cua-contract/wire'
import { type DeviceFixture, syntheticDevice, systemMethods } from './capabilities.js'

export { type DeviceFixture, syntheticDevice } from './capabilities.js'
export { createHelperScript, type HelperFault } from './helper-script.js'

export function virtualClock() {
  let tick = 0
  return {
    now: () => tick,
    advance(ms: number) {
      assert(Number.isSafeInteger(ms) && ms >= 0)
      tick += ms
    },
  }
}
export const syntheticCall: Call = {
  actor: 'operator',
  profile: 'test',
  session: 'session',
  lane: 'main',
  generation: 'generation',
  device: 'fixture',
  desktop: 'local',
  rootId: 'root',
  toolUseId: 'call',
  definitionFingerprint: 'fixture-tool',
  cancelEpoch: 0,
  permissionMode: 'step',
}
export function proof(
  ready: { reviewId: string; subjectRevision: string; operationId: string; kind: string },
  call = syntheticCall,
) {
  return {
    reviewId: ready.reviewId,
    subjectRevision: ready.subjectRevision,
    operationId: ready.operationId,
    effectId: randomUUID(),
    intentSeq: '1',
    actionId: randomUUID(),
    cancelEpoch: call.cancelEpoch,
    generation: call.generation,
    attempt: 1,
    permit: randomUUID(),
    ...(ready.kind === 'write' ? { decisionId: 'human' } : {}),
  }
}

export function syntheticDesktop(
  call = syntheticCall,
  profile: { platform: Platform; backend: Backend } = { platform: 'darwin', backend: 'macos' },
  fixture: DeviceFixture = 'full',
) {
  const probe = syntheticDevice(call, profile.platform, fixture)
  const clock = virtualClock()
  const identity = 'signed-editor'
  const state = {
    grant: {
      access: 'granted',
      identity,
      revision: 1,
      term: { lifetime: 'session', session: call.session },
      scope: {
        mode: call.permissionMode,
        operations: call.permissionMode === 'app' ? 'all' : 'ordinary',
        readModes: ['ax', 'vision', 'readPixels', 'publishModel'],
        destinations: ['model'],
      },
    } as GrantState,
    facts: {
      ...profile,
      enabled: true,
      locked: false,
      view: 'vision' as const,
      base: 'allow' as const,
      identity,
      strong: true,
      mayPersist: true,
      readModes: ['ax'],
      destinations: ['model'],
      admitted: ['getCapabilities', 'listApps', 'findApps', 'handoff', ...wireMethods],
      capabilityRevision: 1,
      helperBuild: 'fixture',
      targetDigest: 'target',
      way: 'background' as const,
      maxWay: 'focus' as const,
      allowActivation: true,
      allowWindowRestore: true,
      allowUnhide: true,
      allowClipboard: false,
      allowSystemInput: false,
      c10: systemMethods,
    },
    subject: { scopeDigest: 'scope', targetDigest: 'target', effects: ['invoke'], risk: 'ordinary' as const },
    stopped: false,
    lost: false,
    cleanup: 'clear' as 'clear' | 'unknown' | 'failed',
    opens: 0,
    operations: [] as { method: string; params: Record<string, unknown> }[],
    result: undefined as unknown,
  }
  const ports = {
    async resolveTarget(_call: unknown, op: { method: string }) {
      if (op.method === 'show' || op.method === 'restoreWindow')
        return { ...state.facts, way: 'restore' as const, existingWindowOnly: true }
      if (op.method === 'activate') return { ...state.facts, way: 'focus' as const }
      return state.facts
    },
    async readGrant() {
      return state.grant
    },
    async verifySubject() {
      return { kind: 'matched' as const, subject: state.subject }
    },
    async verifyCommit() {},
    async catalog() {
      return []
    },
    async park() {
      return { handoffId: randomUUID() }
    },
  }
  const stop = (epoch: number) => ({ epoch, cleanup: state.cleanup, inFlight: [] })
  const leases = new Set<string>()
  const seen = new Set<string>()
  const helper: Connection = {
    async open(c, signal) {
      signal.throwIfAborted()
      if (fixture === 'diagnostics' || probe.peer.closed.aborted) throw Error('CONTROL_LOST')
      const id = randomUUID()
      state.opens++
      leases.add(id)
      return { id, connection: probe.peer.connection, epoch: c.cancelEpoch, ttlMs: 15000 }
    },
    async operate(lease, signed, signal) {
      signal.throwIfAborted()
      assert(leases.has(lease.id) && !seen.has(signed.operationId) && signed.cancelEpoch === lease.epoch)
      seen.add(signed.operationId)
      const op = JSON.parse(signed.request)
      state.operations.push(op)
      if (state.lost) throw Error('CONTROL_LOST')
      if (state.result !== undefined) return structuredClone(state.result)
      if (op.method === 'getState')
        return {
          appHandle: 'app',
          windowId: 'window',
          snapshotId: 'obs',
          tree: '',
          windows: [],
          truncated: false,
        }
      if (op.method === 'listWindows') return []
      if (op.method === 'getApp') return { appHandle: 'app', name: 'Editor', running: true }
      return { dispatched: true }
    },
    async interrupt(scope) {
      leases.delete(scope.leaseId)
      return stop(scope.epoch)
    },
    async close(l) {
      leases.delete(l.id)
      return stop(l.epoch)
    },
    async dispose() {
      probe.disconnect()
      leases.clear()
      state.stopped = true
    },
  }
  // The raw transport is also used by platform dial mocks, which own their
  // own launch identity. Only this fixture's runtime binds it to this probe.
  const binding = { peer: probe.peer, device: probe.device, transport: helper }
  const connection = { ...helper, peer: probe.peer, device: probe.device }
  const provider = {
    ...probe.device,
    platform: profile.platform,
    async connect(spec: LaunchSpec, signal: AbortSignal) {
      signal.throwIfAborted()
      if (fixture === 'diagnostics') throw Error('UNSUPPORTED')
      assert.deepEqual(spec, probe.peer.spec)
      return connection
    },
  }
  return { clock, ports: { ...ports, binding }, helper, connection, state, provider, probe }
}

export const runProviderConformanceSuite: ConformanceSuite = async (factory, spec) => {
  const signal = AbortSignal.timeout(5000)
  const provider = factory()
  assert.equal(provider.platform, spec.platform)
  const conn = await provider.connect(spec, signal)
  try {
    if (conn.device) {
      const status = await conn.device.inspect(signal)
      assert.equal(status.kind, 'execution')
      assert.deepEqual(status.spec, spec)
      assert.equal(status.connection, conn.peer?.connection)
      assert.equal(status.capabilities.capabilitySet, conn.device.capabilities.capabilitySet)
    }
    const lease = await conn.open({ ...syntheticCall, device: spec.device, desktop: spec.desktop }, signal)
    try {
      assert(lease.ttlMs > 0 && lease.connection && lease.id)
      if (conn.peer) assert.equal(lease.connection, conn.peer.connection)
      assert.equal(typeof conn.operate, 'function')
    } finally {
      const result = await conn.close(lease, AbortSignal.timeout(3000))
      assert.equal(result.cleanup, 'clear')
      assert.deepEqual(result.inFlight, [])
    }
  } finally {
    await conn.dispose()
  }
}
