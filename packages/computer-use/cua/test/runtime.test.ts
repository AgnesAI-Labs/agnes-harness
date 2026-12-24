import { createRuntime } from '@agnes/cua'
import { syntheticCall as call, proof, syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it } from 'vitest'

const signal = new AbortController().signal
const window = { appHandle: 'app', windowId: 'window' }
const read = { method: 'getState', params: window }
const write = { method: 'invoke', params: { ...window, snapshotId: 'obs', elementId: 'submit' } }

it.each(['darwin', 'win32'] as const)(
  'keeps pending waits and stop local to their lease on %s',
  async (platform) => {
    const backend = platform === 'darwin' ? 'macos' : 'windows'
    const { helper, ports, state } = syntheticDesktop(call, { platform, backend })
    const service = createRuntime(ports, helper, undefined, undefined, { platform, backends: [backend] })
    const other = { ...call, session: 'other' }
    ports.readGrant = async () => ({ ...state.grant, term: { lifetime: 'persistent' } })
    const entered = Promise.withResolvers<void>()
    const { operate } = helper
    const leases = new Set<string>()
    helper.operate = async (lease, method, abort) => {
      leases.add(lease.id)
      const result = await operate(lease, method, abort)
      if (JSON.parse(method.request).method !== 'wait') return result
      entered.resolve()
      return new Promise((_, reject) =>
        abort.addEventListener('abort', () => reject(Error('CANCELLED')), { once: true }),
      )
    }
    const run = async (owner: typeof call, input: unknown) => {
      const ready = await service.prepare(owner, input, signal)
      if (!('reviewId' in ready)) throw Error(JSON.stringify(ready))
      return service.invokeOnce(owner, proof(ready, owner), signal)
    }
    const wait = { method: 'wait', params: { ...window, after: 'obs', condition: 'tree', timeoutMs: 5000 } }
    const pending = run(call, wait)
    const stopped = pending.catch((error) => error)
    try {
      await Promise.race([entered.promise, pending])
      await expect(run(other, read)).resolves.toMatchObject({ windowId: 'window' })
      await expect(run({ ...other, toolUseId: 'write' }, write)).resolves.toEqual({ dispatched: true })
      expect(state.operations).toEqual([wait, read, write])
      expect(leases.size).toBe(2)
      await expect(service.control(call.session, 'stop', signal)).resolves.toMatchObject({ cleanup: 'clear' })
      expect(await stopped).toMatchObject({ code: 'CANCELLED' })
      await expect(run(other, read)).resolves.toMatchObject({ windowId: 'window' })
      expect(state.opens).toBe(2)
    } finally {
      await service.close()
    }
  },
)

it('refuses a stale cancellation acknowledgement even when the close receipt is clear', async () => {
  const { helper, service, prepare } = fixture()
  await service.invokeOnce(call, proof(await prepare(read)), signal)
  helper.interrupt = async () => ({ epoch: call.cancelEpoch, inFlight: [], cleanup: 'clear' })
  expect(await service.control(call.session, 'pause', signal)).toMatchObject({ cleanup: 'unknown' })
  await expect(service.control(call.session, 'resume', signal)).rejects.toThrow()
  await expect(service.close()).rejects.toThrow('CLEANUP_FAILED')
})

function fixture() {
  const f = syntheticDesktop()
  const service = createRuntime(f.ports, f.helper, undefined, f.clock.now)
  async function prepare(input: unknown = write) {
    const ready = await service.prepare(call, input, signal)
    if (!('reviewId' in ready)) throw Error(JSON.stringify(ready))
    return ready
  }
  return { ...f, service, prepare }
}
it.each([read, write])('dispatches the original immutable %j exactly once', async (input) => {
  const { state, service, prepare } = fixture()
  const op = structuredClone(input)
  const ready = await prepare(op)
  op.params.windowId = 'other'
  expect(await service.recheck(call, ready.reviewId, signal)).toEqual(ready)
  const execute = () => service.invokeOnce(call, proof(ready), signal)
  const both = await Promise.allSettled([execute(), execute()])
  expect(both.filter((x) => x.status === 'fulfilled')).toHaveLength(1)
  expect(state.operations).toEqual([input])
  expect(state.opens).toBe(1)
  await service.close()
  expect(state.stopped).toBe(true)
})
it.each([
  'actor',
  'session',
  'generation',
  'profile',
  'lane',
  'device',
  'desktop',
  'rootId',
  'toolUseId',
  'definitionFingerprint',
  'permissionMode',
  'cancelEpoch',
])('refuses cross-owner %s', async (key) => {
  const { state, service, prepare } = fixture()
  const ready = await prepare()
  const foreign = { ...call, [key]: 'foreign' }
  await expect(service.recheck(foreign, ready.reviewId, signal)).rejects.toThrow()
  await expect(service.invokeOnce(foreign, proof(ready), signal)).rejects.toThrow()
  expect(state.opens).toBe(0)
  await service.close()
})
it.each([
  'attempt',
  'permit',
  'intentSeq',
  'effectId',
  'actionId',
  'subjectRevision',
  'cancelEpoch',
  'generation',
  'operationId',
  'decisionId',
])('consumes invalid proof with changed %s', async (key) => {
  const { state, service, prepare } = fixture()
  const ready = await prepare()
  await expect(service.invokeOnce(call, { ...proof(ready), [key]: undefined }, signal)).rejects.toThrow()
  await expect(service.invokeOnce(call, proof(ready), signal)).rejects.toThrow()
  expect(state.opens).toBe(0)
  await service.close()
})
it.each([
  'revision',
  'session',
  'capabilityRevision',
  'helperBuild',
  'platform',
  'backend',
  'identity',
  'targetDigest',
  'locked',
  'enabled',
  'way',
  'maxWay',
  'admitted',
  'grant',
  'subject',
  'effects',
  'expiry',
  'deadline',
  'view',
])('rechecks %s immediately before dispatch', async (change) => {
  const { state, service, prepare, clock } = fixture()
  const ready = await prepare()
  await service.recheck(call, ready.reviewId, signal)
  switch (change) {
    case 'revision':
      state.grant = { ...state.grant, revision: state.grant.revision + 1 }
      break
    case 'session':
    case 'grant':
      Object.assign(
        state.grant,
        change === 'session' ? { term: { lifetime: 'session', session: 'other' } } : { access: 'denied' },
      )
      break
    case 'subject':
      state.subject.scopeDigest = 'other'
      break
    case 'effects':
      state.subject.effects.push('press')
      break
    case 'expiry':
      Object.assign(state.facts, { validUntilTick: 0 })
      break
    case 'deadline':
      clock.advance(30000)
      break
    case 'locked':
      state.facts.locked = true
      break
    case 'enabled':
      state.facts.enabled = false
      break
    case 'admitted':
      state.facts.admitted = []
      break
    case 'view':
      Object.assign(state.facts, { view: 'text' })
      break
    default:
      Object.assign(state.facts, { [change]: 'changed' })
  }
  await expect(service.invokeOnce(call, proof(ready), signal)).rejects.toThrow()
  expect(state.operations).toEqual([])
  await service.close()
})
it.each(['ambiguous', 'sensitive', 'unverified'])('withholds a write on %s evidence', async (kind) => {
  const { service, ports, state } = fixture()
  Object.assign(ports, { verifySubject: async () => ({ kind }) })
  expect(await service.prepare(call, write, signal)).toMatchObject({ kind: 'deny' })
  expect(state.opens).toBe(0)
  await service.close()
})
it.each(['before', 'open', 'dispatch', 'publication'])('stops on revocation during %s', async (phase) => {
  const { service, ports, helper, state, prepare } = fixture()
  const ready = await prepare(phase === 'publication' ? read : write)
  const revoke = () => {
    state.grant = { access: 'denied', revision: 2 }
  }
  const { operate, open } = helper
  if (phase === 'before') ports.verifyCommit = async () => revoke()
  if (phase === 'open')
    helper.open = async (...args) => {
      revoke()
      return open(...args)
    }
  if (['dispatch', 'publication'].includes(phase))
    helper.operate = async (...args) => {
      const value = await operate(...args)
      revoke()
      return value
    }
  await expect(service.invokeOnce(call, proof(ready), signal)).rejects.toMatchObject({ code: 'DENIED' })
  expect(state.operations).toHaveLength(['before', 'open'].includes(phase) ? 0 : 1)
  await service.close()
})
it.each(['clear', 'failed', 'unknown'] as const)(
  'isolates unresolved cleanup on pause (%s)',
  async (cleanup) => {
    const { service, state, prepare } = fixture()
    await service.invokeOnce(call, proof(await prepare(read)), signal)
    const pending = await prepare()
    state.cleanup = cleanup
    const control = (cmd: 'pause' | 'resume' | 'stop') => service.control(call.session, cmd, signal)
    expect(await control('pause')).toMatchObject({ cleanup, epoch: 1 })
    await expect(service.invokeOnce(call, proof(pending), signal)).rejects.toThrow()
    if (cleanup === 'clear') {
      await control('resume')
      expect(await service.prepare(call, read, signal)).toMatchObject({ kind: 'deny' })
      expect(await service.prepare({ ...call, cancelEpoch: 1 }, read, signal)).toMatchObject({ kind: 'read' })
      await control('stop')
      await expect(control('resume')).rejects.toThrow()
      await service.close()
    } else {
      await expect(control('resume')).rejects.toThrow()
      await expect(service.close()).rejects.toThrow('CLEANUP_FAILED')
    }
    expect(state.stopped).toBe(true)
  },
)
it.each(['listApps', 'findApps', 'handoff'])('retains %s in the Host', async (method) => {
  const { service, state, prepare } = fixture()
  state.facts.admitted.push(method)
  const ready = await prepare({
    method,
    params:
      method === 'handoff' ? { ...window, reason: 'login' } : method === 'findApps' ? { query: null } : {},
  })
  const answer = await service.invokeOnce(call, proof(ready), signal)
  if (method === 'handoff') expect(answer).toMatchObject({ state: 'waiting_for_user' })
  else expect(answer).toEqual([])
  expect(state.opens).toBe(0)
  await service.close()
})

it('derives capabilities locally and re-evaluates the view for each call', async () => {
  const { service, prepare, state, ports } = fixture()
  ports.catalog = async () => {
    throw Error('Unexpected catalog lookup')
  }
  state.facts.allowClipboard = true
  state.facts.readModes.push('vision', 'readPixels', 'publishModel')
  async function summary() {
    const ready = await prepare({ method: 'getCapabilities', params: {} })
    const value = await service.invokeOnce(call, proof(ready), signal)
    if (!('methods' in value)) throw Error('Expected capabilities')
    return value
  }
  const full = await summary()
  expect(full.methods).toHaveLength(32)
  expect(full.methods).toContain('screenshot')
  expect(full.systemInput).toBe(false)
  Object.assign(state.facts, { view: 'text' })
  expect((await summary()).methods).toEqual(full.methods.filter((method) => method !== 'screenshot'))
  expect(state.opens).toBe(0)
  expect(state.operations).toEqual([])
  await service.close()
})

it('denies a call when an admitted method lacks live support', async () => {
  const { service, state, probe } = fixture()
  state.facts.allowClipboard = true
  probe.live.features = probe.live.features.filter((feature) => feature !== 'html')
  const paste = { method: 'paste', params: { ...window, text: 'sample', format: 'html' } }
  expect(await service.prepare(call, paste, signal)).toMatchObject({ kind: 'deny', code: 'UNSUPPORTED' })
  expect(
    await service.prepare(call, { ...paste, params: { ...window, text: 'sample' } }, signal),
  ).toMatchObject({ kind: 'write', approval: 'human_once' })
  expect(state.opens).toBe(0)
  await service.close()
})

it.each([
  'disconnect',
  'connection',
  'manifest',
  'build',
  'set',
  'revision',
  'permission',
  'isolation',
  'lease',
])('invalidates a reviewed write on a live %s change during lease acquisition', async (change) => {
  const { service, prepare, probe, helper, state } = fixture()
  const ready = await prepare()
  const { open } = helper
  helper.open = async (...args) => {
    const lease = await open(...args)
    const { spec } = probe.peer
    switch (change) {
      case 'disconnect':
        probe.disconnect()
        break
      case 'connection':
        probe.change({ connection: 'other' })
        break
      case 'manifest':
        probe.change({ spec: { ...spec, manifestDigest: '1'.repeat(64) } })
        break
      case 'build':
        probe.change({ spec: { ...spec, helperBuild: 'upgrade' } })
        break
      case 'set':
        probe.live.capabilitySet = 'unknown'
        break
      case 'revision':
        probe.change({ capabilityRevision: 2 })
        state.facts.capabilityRevision = 2
        break
      case 'permission':
        probe.change({ permissions: { accessibility: false, screenRecording: true } })
        break
      case 'isolation':
        probe.change({ inputIsolated: null })
        break
      case 'lease':
        return { ...lease, connection: 'other' }
    }
    return lease
  }
  await expect(service.invokeOnce(call, proof(ready), signal)).rejects.toThrow()
  await expect(service.invokeOnce(call, proof(ready), signal)).rejects.toThrow()
  expect(state.operations).toEqual([])
  await service.close()
})

it.each(['view', 'permissions'])('drops a frame after a late %s change', async (change) => {
  const { state, helper, service, prepare, probe } = fixture()
  state.facts.readModes.push('vision', 'readPixels', 'publishModel')
  state.result = {
    windowId: window.windowId,
    pixelWidth: 1,
    pixelHeight: 1,
    mimeType: 'image/png',
    data: 'AQ==',
    bounds: { x: 0, y: 0, width: 1, height: 1 },
    coordinateSpace: 'screenshot-pixels',
  }
  const capture = { method: 'screenshot', params: window }
  const ready = await prepare(capture)
  const { operate } = helper
  helper.operate = async (...args) => {
    const result = await operate(...args)
    if (change === 'view') Object.assign(state.facts, { view: 'text' })
    else probe.change({ permissions: { accessibility: true, screenRecording: false } })
    return result
  }
  await expect(service.invokeOnce(call, proof(ready), signal)).rejects.toThrow()
  expect(state.operations).toEqual([capture])
  await service.close()
})
