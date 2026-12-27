import { once } from 'node:events'
import { duplexPair } from 'node:stream'
import { expect, it, onTestFinished, vi } from 'vitest'
import { desktopApproval } from './desktop-approval.js'

function bridge(kind = 'memory') {
  const [host, desktop] = duplexPair()
  const [pipe, helper] = duplexPair()
  const stop = vi.fn()
  const endpoint = { kind, address: 'owner' }
  const approval = desktopApproval(
    { org: 'test', actor: 'owner', session: 'one' },
    'Editor',
    'revision',
    stop,
    {
      mode: 'step',
      token: 'test',
      endpoint,
      connect: () => host,
      nativeAddress: () => ({ channel: endpoint.address }),
    },
  )
  onTestFinished(() => {
    approval.close()
    for (const stream of [desktop, pipe, helper]) stream.destroy()
  })
  const signal = AbortSignal.timeout(2000)
  async function offer(protocol: number, address = endpoint.address, extra = {}) {
    if (protocol === 3)
      desktop.once('data', () => {
        desktop.write(
          JSON.stringify({
            mode: 'step',
            signature: 'decision',
            endpoint: { ...endpoint, address },
            ...extra,
          }) + '\n',
        )
      })
    helper.write(JSON.stringify({ protocol }) + '\n')
    return approval.approve(pipe, signal)
  }
  return { approval, desktop, helper, offer, stop, host }
}

it('requires a selected application before a macOS pairing offer', async () => {
  await expect(bridge('macos-unix').offer(3)).rejects.toThrow('PAIRING_INCOMPLETE')
})

it('keeps an application decision inactive until native readiness and revokes on disconnect', async () => {
  const { approval, desktop, helper, offer, stop, host } = bridge()
  const response = once(helper, 'data')
  const ready = await offer(3, 'owner', { clipboard: true })
  expect(approval.clipboard()).toBe(false)
  expect(JSON.parse(String((await response)[0]))).toEqual({
    mode: 'step',
    signature: 'decision',
    channel: 'owner',
    clipboard: true,
  })
  expect(approval.current()).toBe(false)
  desktop.once('data', () => desktop.write('{"live":true}\n'))
  await ready()
  expect(approval.current()).toBe(true)
  expect(approval.clipboard()).toBe(true)
  const closed = once(host, 'close')
  desktop.end()
  await closed
  expect(stop).toHaveBeenCalled()
  expect(approval.clipboard()).toBe(false)
  expect(approval.current()).toBe(false)
})

it.each(['legacy', 'replay'])(
  'rejects a %s handoff acknowledgement on the original channel',
  async (kind) => {
    const { approval, desktop, offer } = bridge()
    const ready = await offer(3)
    desktop.once('data', () => desktop.write('{"live":true}\n'))
    await ready()
    const signal = AbortSignal.timeout(2000)
    let prior = ''
    desktop.once('data', (request) => {
      prior = String(request)
      desktop.write(prior)
    })
    expect(await approval.handoffCurrent(signal)).toBe(true)
    desktop.once('data', () => desktop.write(kind === 'legacy' ? '{"live":true}\n' : prior))
    expect(await approval.handoffCurrent(signal)).toBe(false)
    expect(approval.current()).toBe(false)
  },
)

it('rejects outdated helpers and decisions for a different endpoint', async () => {
  const { approval, offer } = bridge()
  await expect(offer(2)).rejects.toThrow('DESKTOP_UPDATE_REQUIRED')
  await expect(offer(3, 'other')).rejects.toThrow('PAIRING_INCOMPLETE')
  expect(approval.current()).toBe(false)
})

it('rejects a launch decision in place of discovery', async () => {
  const { approval, offer } = bridge()
  await expect(offer(3, 'owner', { launch: true, query: 'Editor' })).rejects.toThrow('PAIRING_INCOMPLETE')
  expect(approval.current()).toBe(false)
})

it('discards a launch on abort and cannot use it in a later call', async () => {
  const { approval, desktop, offer } = bridge()
  const ready = await offer(3, 'owner', { launch: false, query: 'Editor' })
  desktop.once('data', () => desktop.write('{"live":true}\n'))
  await ready()
  const controller = new AbortController()
  const request = once(desktop, 'data')
  const decision = approval.launch('a'.repeat(64), controller.signal)
  await request
  controller.abort()
  await expect(decision).rejects.toThrow('PAIRING_INCOMPLETE')
  expect(approval.current()).toBe(false)
  await expect(approval.launch('a'.repeat(64), AbortSignal.timeout(100))).rejects.toThrow()
})
