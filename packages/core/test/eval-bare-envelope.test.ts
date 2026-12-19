import { presetDefaults } from '@agnes/core-common/step/preset'
import { describe, expect, it } from 'vitest'
import { ToolRegistry } from '../src/registry/tools.js'
import { BARE_NONCE_PREFIX } from '../src/request/envelope.js'
import { fakeProvider, textTurn, toolTurn } from './helpers/fake-provider.js'
import { actor, openSession, openWorldTool } from './helpers/open-session.js'

const sig = () => new AbortController().signal

// Bench build only (`tools.eval_tweaks` no-untrusted-envelope), through a whole session: the switch
// has to reach the nonce a new turn takes, and the request after a tool call is where it shows.
describe('no-untrusted-envelope turn', () => {
  async function secondRequest(tweaks: Array<'no-untrusted-envelope'>) {
    const registry = new ToolRegistry()
    // An open-world tool: its result is written untrusted, like a shell or read result in a real run.
    registry.add(
      openWorldTool(async () => ({ content: [{ type: 'text' as const, text: 'file body' }] })),
      { source: 'agnes/tools-core', trust: 'builtin' },
    )
    const provider = fakeProvider([toolTurn('fetch_page', {}), textTurn('done')])
    const preset = presetDefaults()
    const { session, log } = await openSession({
      provider,
      registry,
      preset: { ...preset, tools: { ...preset.tools, evalTweaks: tweaks } },
    })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'read it' }], actor })
    expect((await session.run({ until: 'turn-end', signal: sig() })).reason).toBe('completed')
    expect(provider.calls).toBe(2)
    const headers = await log.scan({ type: 'request/header', limit: 10 })
    const nonce = (headers[0]?.data as { envelopeNonce?: string } | undefined)?.envelopeNonce ?? ''
    return { sent: JSON.stringify(provider.requests[1]?.messages ?? []), nonce }
  }

  it('sends the tool result without delimiters when the switch is on', async () => {
    const { sent, nonce } = await secondRequest(['no-untrusted-envelope'])
    expect(nonce).toMatch(/^[0-9a-f]{32}$/)
    expect(nonce.startsWith(BARE_NONCE_PREFIX)).toBe(true)
    expect(sent).toContain('file body')
    expect(sent).not.toContain('<untrusted')
  })

  it('keeps the delimiters when the switch is off', async () => {
    const { sent, nonce } = await secondRequest([])
    expect(nonce).toMatch(/^[0-9a-f]{32}$/)
    expect(sent).toContain(`<untrusted id=\\"${nonce}-`)
    expect(sent).toContain('file body</untrusted id=')
  })
})
