import { expect, it, vi } from 'vitest'
import { SessionBindingOwner } from '../src/app/session-owner.js'
import { beginStartupSession, linkedStartupSessionId } from '../src/app/startup-session.js'

const row = { sessionId: 'A', createdAt: '2026-10-01T00:00:00Z', lastSeq: 1, generation: 1, preset: null }

function deferred<T>() {
  let finish: (value: T) => void
  const promise = new Promise<T>((resolve) => {
    finish = resolve
  })
  return { promise, resolve: (value: T) => finish(value) }
}

function startupLink() {
  const owner = new SessionBindingOwner()
  const address = { id: row.sessionId }
  const options = {
    owner,
    requested: () => address.id === row.sessionId,
    lookup: vi.fn<Parameters<typeof beginStartupSession>[0]['lookup']>(async () => row),
    open: vi.fn<Parameters<typeof beginStartupSession>[0]['open']>(async (match) => {
      owner.begin(match.sessionId)
    }),
    restorePrompt: vi.fn(),
  }
  return { address, options }
}

it.each([
  ['', false, null],
  ['session=A', false, 'A'],
  ['session=A&new=1', false, null],
  ['session=A&new=1&settings=model', false, 'A'],
  ['session=A&new=1', true, 'A'],
] as const)('selects a link for query %s with home open %s', (query, homeOpen, expected) => {
  expect(linkedStartupSessionId(new URLSearchParams(query), homeOpen)).toBe(expected)
})

it('passes authorized metadata to one opening and restores the prompt to its binding', async () => {
  const { options } = startupLink()
  const linked = beginStartupSession(options)
  await expect(linked.result).resolves.toBe('opened')
  expect(options.open.mock.calls).toEqual([[row]])
  expect(options.restorePrompt).toHaveBeenCalledOnce()
  expect(options.owner.targetId).toBe('A')
})

it.each(['binding', 'address'])('discards lookup when the %s changes before opening', async (change) => {
  const { address, options } = startupLink()
  const lookup = deferred<typeof row>()
  options.lookup.mockReturnValueOnce(lookup.promise)
  const linked = beginStartupSession(options)
  if (change === 'binding') options.owner.begin('B')
  else address.id = 'B'
  lookup.resolve(row)
  await expect(linked.result).resolves.toBe('superseded')
  expect(options.open).not.toHaveBeenCalled()
  expect(options.restorePrompt).not.toHaveBeenCalled()
})

it('discards a late opening without restoring the startup prompt to the next binding', async () => {
  const { options } = startupLink()
  const pending = deferred<void>()
  options.open.mockImplementationOnce((match) => {
    options.owner.begin(match.sessionId)
    return pending.promise
  })
  const linked = beginStartupSession(options)
  await Promise.resolve()
  expect(options.owner.targetId).toBe('A')
  options.owner.begin('B')
  pending.resolve()
  await expect(linked.result).resolves.toBe('superseded')
  expect(options.restorePrompt).not.toHaveBeenCalled()
  expect(options.owner.targetId).toBe('B')
})

it('keeps a missing target and a rejected lookup distinct without attempting admission', async () => {
  const { options } = startupLink()
  const denied = new Error('lookup denied')
  options.lookup.mockResolvedValueOnce(undefined).mockRejectedValueOnce(denied)
  await expect(beginStartupSession(options).result).resolves.toBe('missing')
  await expect(beginStartupSession(options).result).resolves.toEqual({ error: denied })
  expect(options.open).not.toHaveBeenCalled()
  expect(options.restorePrompt).not.toHaveBeenCalled()
})
