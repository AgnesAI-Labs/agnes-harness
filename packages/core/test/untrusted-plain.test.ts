import { presetDefaults } from '@agnes/core-common/step/preset'
import { describe, expect, it } from 'vitest'
import { ToolRegistry } from '../src/registry/tools.js'
import { fakeProvider, textTurn, toolTurn } from './helpers/fake-provider.js'
import { actor, openSession, openWorldTool } from './helpers/open-session.js'

const unattendedActor = { ...actor, attrs: { interaction: 'unattended' } }

describe('plain untrusted tool output and outcome unattended reply', () => {
  it('omits XML untrusted delimiters and switches to compact rule when untrustedEnvelope is false', async () => {
    for (const untrustedEnvelope of [undefined, false] as const) {
      const preset = presetDefaults()
      if (untrustedEnvelope === false) preset.model.untrustedEnvelope = false
      const registry = new ToolRegistry()
      registry.add(
        openWorldTool(async () => ({ content: [{ type: 'text', text: 'shell output line' }] })),
        { source: 'agnes/tools-core', trust: 'builtin' },
      )
      const provider = fakeProvider([toolTurn('fetch_page', {}), textTurn('ok')])
      const h = await openSession({ provider, registry, preset })
      try {
        await h.session.enqueue('next-turn', {
          actor: unattendedActor,
          content: [{ type: 'text', text: 'check' }],
        })
        expect(
          (await h.session.run({ until: 'turn-end', signal: new AbortController().signal })).reason,
        ).toBe('completed')
        const secondReq = JSON.stringify(provider.requests[1]?.messages)
        const systemText = JSON.stringify(provider.requests[0]?.system)
        expect(secondReq.includes('<untrusted id=')).toBe(untrustedEnvelope !== false)
        expect(secondReq.includes('shell output line')).toBe(true)
        expect(systemText.includes('Outside content.')).toBe(untrustedEnvelope === false)
      } finally {
        await h.session.close()
      }
    }
  })

  it('uses concise outcome unattended policy when preset.model.unattendedReply is outcome', async () => {
    for (const unattendedReply of [undefined, 'outcome'] as const) {
      const preset = presetDefaults()
      preset.name = 'minimal-code-dv'
      preset.model.promptSections = ['tools-direct', 'delivery-review']
      if (unattendedReply) preset.model.unattendedReply = unattendedReply
      const provider = fakeProvider([textTurn('ok')])
      const h = await openSession({ provider, preset })
      try {
        await h.session.enqueue('next-turn', {
          actor: unattendedActor,
          content: [{ type: 'text', text: 'finish' }],
        })
        expect(
          (await h.session.run({ until: 'turn-end', signal: new AbortController().signal })).reason,
        ).toBe('completed')
        const text = JSON.stringify(provider.requests[0])
        expect(text.includes('keep the final reply to a few concise sentences')).toBe(
          unattendedReply === 'outcome',
        )
      } finally {
        await h.session.close()
      }
    }
  })
})
