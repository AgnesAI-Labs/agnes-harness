import { expect, it } from 'vitest'
import { element, session, signal } from './fixtures/mac-windows.js'

it.each([
  { platform: 'darwin', backend: 'macos' },
  { platform: 'win32', backend: 'windows' },
] as const)('binds a one-shot approval to the inspected $platform device', async (profile) => {
  const { prepare, review, live } = session('step', profile)
  try {
    const capabilities = await prepare('getCapabilities', {})
    expect(capabilities.ready).toMatchObject({ kind: 'read' })
    expect(await capabilities.run()).toMatchObject({
      platform: profile.platform,
      methods: expect.arrayContaining(['invoke']),
    })

    const write = await prepare('invoke', element)
    expect(write.ready).toMatchObject({ kind: 'write', approval: 'human_once' })
    await expect(write.issue({ decisionId: undefined })).rejects.toThrow('STALE_REVIEW')
    const token = await write.issue()
    const permit = review.invocation(token)
    expect(await permit.invoke(write.call.toolUseId, write.op, signal)).toEqual({ dispatched: true })
    expect(() => review.invocation(token)).toThrow('STALE_REVIEW')

    const next = await prepare('invoke', element)
    const pending = review.invocation(await next.issue())
    live.revision++
    await expect(pending.invoke(next.call.toolUseId, next.op, signal)).rejects.toThrow('STALE_REVIEW')
  } finally {
    await review.close()
  }
})

it('withdraws a Windows write when the desktop stops being interactive', async () => {
  const { prepare, review, probe } = session('step', { platform: 'win32', backend: 'windows' })
  try {
    const action = await prepare('invoke', element)
    expect(action.ready).toMatchObject({ kind: 'write' })
    probe.change({ windows: { integrity: true, interactiveDesktop: false } })
    await expect(action.run()).rejects.toThrow('UNSUPPORTED')
    expect((await prepare('invoke', element)).ready).toMatchObject({ kind: 'deny', code: 'UNSUPPORTED' })
  } finally {
    await review.close()
  }
})

it('refuses an unsupported platform even when the device and provider agree', async () => {
  const { prepare, review } = session('step', { platform: 'linux', backend: 'x11' })
  try {
    await expect(prepare('getCapabilities', {})).rejects.toThrow('UNSUPPORTED_PLATFORM')
  } finally {
    await review.close()
  }
})
