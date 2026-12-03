import type { ToolDef } from '@agnes/extension-api'
import { expect, it } from 'vitest'
import { ToolRegistry } from '../src/registry/tools.js'
import { approvalGrantView } from '../src/step/approval-grant-view.js'
import { listSessionGrants, revokeSessionGrant } from '../src/step/approval-grants.js'
import { fakeProvider, textTurn, toolTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, openSession, shellTool } from './helpers/open-session.js'
import { record } from './helpers/side-call-session.js'

it('projects only current, reusable grants and clears them after policy changes or revocation', async () => {
  const registry = new ToolRegistry()
  const def: ToolDef = shellTool()
  def.meta = { ...def.meta, requiresImageInput: true }
  registry.add(def, { source: 'fixture', trust: 'builtin' })
  let revision = 1
  let available = true
  let policy: string | undefined
  let image = true
  const opts = {
    registry,
    seams: fakeSeams({ approval: { ask: async () => ({ verdict: 'allowed-session', answeredBy: actor }) } }),
    toolPolicySettings: async () => {
      if (!available) throw new Error('settings unavailable')
      return { config: { revision }, ...(policy ? { policy } : {}) }
    },
    provider: fakeProvider([toolTurn('shell', { command: 'x' }), textTurn('done')]),
  }
  opts.provider.models = () => [record({ id: 'default', input: image ? ['text', 'image'] : ['text'] })]
  const { session, storage } = await openSession(opts)
  expect(await approvalGrantView(session)).toEqual([])
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'Run the command' }] })
  expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
    'completed',
  )
  const view = await approvalGrantView(session)
  expect(view).toEqual([{ toolId: 'shell', scope: expect.any(String), fingerprint: expect.any(String) }])
  expect(await approvalGrantView(session, [])).toEqual([])
  image = false
  expect(await approvalGrantView(session)).toEqual([])
  image = true
  const say = async (text: string) => {
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text }] })
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'completed',
    )
  }
  await say('Please continue.')
  available = false
  await say('Please explain this in one sentence.')
  const wire = opts.provider.requests.at(-1)!
  expect(
    wire.messages.some((m) =>
      m.content.some(
        (b) =>
          b.type === 'text' &&
          b.text.includes('core:permissions') &&
          b.text.includes('This context item no longer applies.'),
      ),
    ),
  ).toBe(true)
  expect(listSessionGrants(session)).toHaveLength(1)
  available = true
  await say('Continue with the restored policy.')
  policy = 'removed-policy'
  await say('Explain in plain text after policy removal.')
  expect(
    opts.provider.requests
      .at(-1)
      ?.messages.some((m) =>
        m.content.some(
          (b) =>
            b.type === 'text' &&
            b.text.includes('core:permissions') &&
            b.text.includes('This context item no longer applies.'),
        ),
      ),
  ).toBe(true)
  expect(listSessionGrants(session)).toHaveLength(1)
  policy = undefined
  revision++
  expect(await approvalGrantView(session)).toEqual([])
  revision--
  await session.close()
  const reopened = await openSession({ ...opts, storage })
  expect(await approvalGrantView(reopened.session)).toEqual(view)
  const grants = listSessionGrants(reopened.session)
  expect(await revokeSessionGrant(reopened.session, grants[0]!.grantId)).toBe(true)
  expect(await approvalGrantView(reopened.session)).toEqual([])
  await reopened.session.close()
})
