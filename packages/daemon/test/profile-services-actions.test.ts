import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pluginRowSource } from '@agnes/host'
import { expect, it, vi } from 'vitest'
import { createSupervisorProfileServices } from '../src/supervisor/profile-services.js'

const lane = { sharedWorker: true, sessionKey: '@profile' }
const identity = {
  owner: 'plugin/0123456789abcdef',
  packageId: 'companion',
  integrity: 'sha256-x',
  service: 'engine',
}

function services(runtime?: unknown) {
  const created = createSupervisorProfileServices({
    runtime,
    profile: 'p',
    pool: {},
    repo: undefined,
    profileHash: 'h',
    clock: () => 0,
    ownership: { resolve: () => undefined },
    workspaces: {},
    registry: {},
  } as unknown as Parameters<typeof createSupervisorProfileServices>[0])
  const calls: [string, unknown[]][] = []
  const method =
    (name: string) =>
    async (...args: unknown[]) => {
      calls.push([name, args])
      return { state: 'absent', historyCoverage: 'partial' }
    }
  created.managedSessions.port = () =>
    ({
      admitInput: method('admitInput'),
      inputResult: method('inputResult'),
      list: method('list'),
    }) as never
  return { created, calls }
}

it('admitInput and inputResult pass the action whitelist', async () => {
  const { created, calls } = services()
  const input = { key: 'k' }
  await created.ownedSession(lane, { ...identity, action: 'admitInput', args: ['s1', input] })
  await created.ownedSession(lane, { ...identity, action: 'inputResult', args: ['s1', { key: 'k' }] })
  expect(calls).toEqual([
    ['admitInput', ['s1', input]],
    ['inputResult', ['s1', { key: 'k' }]],
  ])
})

it('an unlisted action is still refused', async () => {
  const { created, calls } = services()
  for (const action of ['admitResolved', 'decide', 'withdraw', 'constructor'])
    await expect(created.ownedSession(lane, { ...identity, action, args: ['s1'] })).rejects.toMatchObject({
      data: { code: 'CAPABILITY_DENIED' },
    })
  expect(calls).toEqual([])
})

const feishuPackageIds = ['@agnes/channel-feishu', '@yuzigewmy/channel-feishu']

it.each(feishuPackageIds)('admits and cancels trusted %s group questions', async (packageId) => {
  const directory = mkdtempSync(join(tmpdir(), 'agh-channel-group-admission-'))
  const rowId = 'ext:agnes.channel-feishu'
  const integrity = 'sha256-feishu-test'
  const pkg = {
    id: packageId,
    directory,
    enabled: true,
    trusted: true,
    blockers: [],
    entry: { integrity, declaredCapabilities: { managedServices: [{ id: 'channel', scope: 'profile' }] } },
  }
  try {
    writeFileSync(
      join(directory, 'package.json'),
      JSON.stringify({ agnes: { plugins: [{ id: rowId, export: 'main', apiRange: '^5.26.0' }] } }),
    )
    const { created } = services({
      manager: { inventory: async () => ({ packages: [pkg, { ...pkg, id: '@other/feishu' }] }) },
      profileDirectory: async () => directory,
    })
    const answer = { text: 'public answer', model: 'model' }
    const ask = vi.fn(async (_input: unknown, _signal: AbortSignal) => answer)
    created.channelInteractions.groupQuestion = ask
    const caller = { owner: pluginRowSource(rowId), packageId, integrity, provider: 'feishu' }
    const credential = {
      kind: 'channel',
      channel: 'feishu',
      accountId: 'bound-bot',
      chatId: 'group-chat',
      chatType: 'group',
      userId: 'group-member',
    }
    const params = { sessionId: 'owner-chat', question: 'public question' }
    const frame = {
      kind: 'group',
      requestKey: '00000000-0000-4000-a000-000000000001',
      caller,
      params,
      credential,
    }
    const worker = new AbortController()
    const dispatch = (value: unknown, source = lane) =>
      created.channelInteraction(source, value, worker.signal)
    for (const invalid of [
      {
        ...frame,
        caller: { ...caller, provider: 'dingtalk' },
        credential: { ...credential, channel: 'dingtalk' },
      },
      { ...frame, caller: { ...caller, packageId: '@other/feishu' } },
      { ...frame, caller: { ...caller, owner: 'different' } },
      { ...frame, caller: { ...caller, integrity: 'stale' } },
      { ...frame, credential: { ...credential, chatType: 'dm' } },
      { ...frame, credential: { ...credential, channel: 'dingtalk' } },
    ])
      await expect(dispatch(invalid)).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
    await expect(dispatch(frame, { ...lane, sharedWorker: false })).rejects.toMatchObject({
      data: { code: 'CAPABILITY_DENIED' },
    })
    await expect(
      dispatch({ ...frame, params: { ...params, ownerContext: 'forbidden' } }),
    ).rejects.toMatchObject({
      data: { code: 'INVALID_PARAMS' },
    })
    expect(ask).not.toHaveBeenCalled()
    await expect(dispatch(frame)).resolves.toEqual(answer)
    expect(ask).toHaveBeenCalledWith(params, expect.any(AbortSignal))

    const cancel = { caller, kind: 'cancel-group', requestKey: frame.requestKey }
    const admitting = expect(dispatch(frame)).rejects.toMatchObject({ name: 'AbortError' })
    await dispatch(cancel)
    await admitting
    expect(ask).toHaveBeenCalledTimes(1)

    let resolvePending!: (value: typeof answer) => void
    const pending = new Promise<typeof answer>((resolve) => {
      resolvePending = resolve
    })
    ask.mockReturnValueOnce(pending)
    const inFlight = dispatch(frame)
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2))
    const signal = ask.mock.calls[1]?.[1]
    await expect(
      dispatch({ ...cancel, caller: { ...caller, packageId: '@other/feishu' } }),
    ).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
    await dispatch({ ...cancel, caller: { ...caller, owner: 'different' } })
    expect(signal?.aborted).toBe(false)
    await dispatch(cancel)
    expect(signal?.aborted).toBe(true)
    resolvePending(answer)
    await expect(inFlight).rejects.toMatchObject({ name: 'AbortError' })

    ask.mockImplementationOnce(async () => {
      pkg.enabled = false
      return answer
    })
    await expect(dispatch(frame)).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
