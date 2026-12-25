import { localMethods, summarizeCapabilities } from '@agnes/cua'
import { Request } from '@agnes/cua/protocol'
import { expect, it, vi } from 'vitest'
import { macActionCatalog } from '../src/action-schema.js'
import { macDevice } from '../src/capabilities.js'

const stamp = { instance: '1.2.3.4', controlEpoch: 1 }
const status = vi.hoisted(() => ({
  accessibility: true,
  screen: false,
  locked: false,
  inputMonitoring: true,
}))
vi.mock('node:child_process', () => ({
  execFile(_bin: string, _args: string[], _options: object, done: (err: null, result: object) => void) {
    done(null, { stdout: Buffer.from(JSON.stringify(status)) })
  },
  execFileSync: () => Buffer.from(JSON.stringify(stamp)),
}))

function fixture(mode: Parameters<typeof macDevice>[4]) {
  const spec = {
    platform: 'darwin',
    arch: 'arm64',
    device: 'mac',
    desktop: 'console',
    helperBuild: 'test',
    manifestDigest: 'a'.repeat(64),
    protocol: 2,
  } as const
  const signal = new AbortController().signal
  const isolation = new AbortController()
  const peer = { spec, connection: 'test', closed: signal, inputIsolation: isolation.signal }
  const device = macDevice(peer, () => '/fixture', spec.manifestDigest, stamp, mode)
  const declared = device.capabilities
  async function inspect(accessibility: boolean, screen: boolean, locked = false) {
    Object.assign(status, { accessibility, screen, locked })
    const live = await device.inspect(signal)
    if (live.kind !== 'execution') throw Error('missing execution status')
    const summary = summarizeCapabilities(
      declared,
      live,
      {
        platform: 'darwin',
        locked: false,
        view: 'vision',
        readModes: ['ax', 'vision', 'readPixels', 'publishModel'],
        destinations: ['model'],
        admitted: [...localMethods, ...declared.methods],
        allowClipboard: true,
        allowActivation: true,
        allowWindowRestore: true,
        allowUnhide: true,
        allowSystemInput: false,
        maxWay: 'focus',
      },
      macActionCatalog(spec.helperBuild),
    )
    return { live, summary }
  }
  return { declared, inspect, isolation }
}

it.each(['desktop', 'sample', 'model', 'local-user'] as const)(
  'preserves scoped AX operations across screen grant and revocation in %s mode',
  async (mode) => {
    const { declared, inspect } = fixture(mode)
    const cold = await inspect(true, false)
    expect(cold.summary.permissions).toEqual({ accessibility: true, screenRecording: false })
    expect(cold.summary.methods).toEqual(
      expect.arrayContaining(['listWindows', 'getState', 'invoke', 'wait']),
    )
    expect(cold.summary.methods).not.toContain('screenshot')
    expect(cold.live.capabilities.methods).not.toContain('screenshot')
    expect(cold.live.capabilities.features).not.toContain('backgroundScreenshot')
    expect(cold.live.capabilities.features).toContain('semanticClick')
    expect(cold.summary.keyboard).toEqual(declared.keyboard)

    const granted = await inspect(true, true)
    expect(granted.live.capabilities).toEqual(declared)
    expect(granted.summary.methods).toContain('screenshot')
    if (mode === 'desktop') {
      const methods = Request.anyOf.map((branch) => branch.properties.method.const)
      expect(granted.summary.methods).toEqual(methods)
    }
    expect(new Set(cold.summary.methods)).toEqual(
      new Set(granted.summary.methods.filter((m) => m !== 'screenshot')),
    )

    const revoked = await inspect(true, false)
    expect(revoked.summary).toEqual(cold.summary)
    expect(revoked.live.capabilities).toEqual(cold.live.capabilities)
    expect(cold.live.nonPixelRevision).toBeGreaterThan(0)
    expect(granted.live.nonPixelRevision).toBe(cold.live.nonPixelRevision)
    expect(revoked.live.nonPixelRevision).toBe(cold.live.nonPixelRevision)
    if (mode === 'desktop') {
      const methods = granted.summary.methods
      status.inputMonitoring = false
      try {
        const restricted = await inspect(true, true)
        expect(restricted.summary.methods).toEqual(
          methods.filter((method) => !['toggleMouse', 'sendKeyEvent', 'drag'].includes(method)),
        )
      } finally {
        status.inputMonitoring = true
      }
      expect((await inspect(true, true)).summary).toEqual(granted.summary)
    }
    const denied = await inspect(false, false)
    const restored = await inspect(true, false)
    expect(denied.live.nonPixelRevision).not.toBe(cold.live.nonPixelRevision)
    expect(restored.live.nonPixelRevision).not.toBe(cold.live.nonPixelRevision)
    expect(revoked.live.capabilityRevision).toBeGreaterThan(granted.live.capabilityRevision)
    expect(granted.live.capabilityRevision).toBeGreaterThan(cold.live.capabilityRevision)
  },
)

it('keeps AX, lock and input isolation checks independent of screen permission', async () => {
  const { inspect, isolation } = fixture('desktop')
  for (const screen of [false, true]) {
    const denied = await inspect(false, screen)
    expect(denied.live.capabilities.methods).not.toContain('getState')
    expect(denied.live.capabilities.keyboard).toEqual([])
    expect(new Set(denied.summary.methods)).toEqual(new Set(['getCapabilities', 'getActionSchema']))
    expect((await inspect(true, screen, true)).summary.methods).toEqual(denied.summary.methods)
  }
  isolation.abort()
  const { summary } = await inspect(true, false)
  expect(summary.methods).toContain('getState')
  expect(summary.methods).not.toContain('invoke')
  expect(summary.keyboard).toEqual([])
})
