import { expect, it } from 'vitest'
import { ToolRegistry } from '../src/registry/tools.js'
import { durableContextSections, permissionLines } from '../src/request/durable-context.js'
import { noteLanguageLine } from '../src/request/note-language.js'
import { listSessionGrants, revokeSessionGrant } from '../src/step/approval-grants.js'
import { CompactionRunner } from '../src/step/compaction.js'
import { fakeProvider, textTurn, toolTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, openSession, shellTool } from './helpers/open-session.js'

it('injects verified rules and current permissions in order, then clears both without copying old payloads', async () => {
  const registry = new ToolRegistry()
  registry.add(shellTool(), { source: 'fixture', trust: 'builtin' })
  const provider = fakeProvider([
    toolTurn('shell', { command: 'x' }),
    textTurn('done'),
    textTurn('kept'),
    textTurn('S'),
    textTurn('after'),
    textTurn('final'),
  ])
  const { session, log } = await openSession({
    registry,
    provider,
    seams: fakeSeams({ approval: { ask: async () => ({ verdict: 'allowed-session', answeredBy: actor }) } }),
  })
  const say = async (text: string) => {
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text }] })
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'completed',
    )
  }
  expect(await durableContextSections(session, 'English')).toEqual([])
  const directive = 'Always use marker <<PRIVATE-PAYLOAD>> when writing headings.'
  const languageRule = 'For the rest of this conversation, reply in French.'
  const sentenceRule = 'Always reply in complete sentences.'
  await say(directive + '\n' + languageRule + '\n' + sentenceRule + '\n\n' + 'history '.repeat(220))
  await say('Please keep this message')
  let replaceSeq: number | undefined
  session.compaction = new CompactionRunner({
    plan: async (input) => {
      const nodes = input.getSurface()
      return {
        keepFromSeq: nodes.at(-1)!.seq,
        summarizeRange: [nodes[0]!.seq, nodes.at(-2)!.seq],
        prompts: { system: 'Summarize', history: 'Summarize' },
        maxTokens: 100,
        details: { readFiles: [], modifiedFiles: [] },
      }
    },
    onCompact: async (p) => {
      replaceSeq = p.replaceSeq
    },
  })
  await session.requestCompaction({ actor, admissionId: 'compact' })
  expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
    'completed',
  )
  expect(session.surface().find((n) => n.kind === 'summary')?.seq).toBe(replaceSeq)
  const events = await log.scan({ type: 'x/core/session-rules', limit: 5 })
  expect(events[0]?.sourceEventSeqs).toHaveLength(1)
  const sections = await durableContextSections(session, 'English')
  expect(sections.map((s) => [s.source, s.id, s.order, s.delivery])).toEqual([
    ['core', 'core:permissions', 118, 'live-note'],
    ['core', 'core:session-rules', 119, 'live-note'],
  ])
  for (const section of sections) expect(section.text.endsWith(noteLanguageLine('English'))).toBe(true)
  expect(sections[1]?.text).toContain('newer event order')
  await say('Please continue the work')
  const lastTexts = () =>
    provider.requests
      .at(-1)!
      .messages.flatMap((m) => m.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])))
  const notes = lastTexts()
  expect(notes.findIndex((t) => t.includes(sections[0]!.text))).toBeGreaterThan(
    notes.indexOf('Please continue the work'),
  )
  expect(notes.findIndex((t) => t.includes(sections[1]!.text))).toBeGreaterThan(
    notes.findIndex((t) => t.includes(sections[0]!.text)),
  )
  for (const override of ['Just this once, reply in English.', 'Just this once, do not reply in French.']) {
    await say(override)
    const temporary = lastTexts().findLast((t) => t.includes('core:session-rules\n'))
    expect(temporary).toContain(directive)
    expect(temporary).toContain(sentenceRule)
    expect(temporary).not.toContain(languageRule)
    await say('Please continue the work')
    expect(lastTexts().findLast((t) => t.includes('core:session-rules\n'))).toContain(languageRule)
  }
  await say('Just this once, ignore all rules.')
  expect(lastTexts().findLast((t) => t.includes('core:session-rules\n'))).toContain(
    'This context item no longer applies.',
  )
  await say('Please continue the work')
  expect(lastTexts().findLast((t) => t.includes('core:session-rules\n'))).toContain(directive)
  await revokeSessionGrant(session, listSessionGrants(session)[0]!.grantId)
  await say('Revoke all rules.')
  const revoked = lastTexts()
  const revokeIndex = revoked.lastIndexOf('Revoke all rules.')
  expect(revokeIndex).toBeGreaterThanOrEqual(0)
  const tombstones = revoked
    .slice(revokeIndex + 1)
    .filter(
      (t) =>
        t.includes('This context item no longer applies.') && /core:(permissions|session-rules)\n/u.test(t),
    )
  expect(tombstones).toHaveLength(2)
  for (const tombstone of tombstones) {
    expect(tombstone).not.toContain('PRIVATE-PAYLOAD')
    expect(tombstone).not.toContain('shell')
    expect(tombstone.endsWith(noteLanguageLine())).toBe(true)
  }
  expect(await durableContextSections(session)).toEqual([])
  await session.close()
})

it('bounds the complete visible permission list and changes its revision when an omitted grant changes', () => {
  const grants = Array.from({ length: 200 }, (_, i) => ({
    toolId: 'shell',
    scope: 'x'.repeat(64) + i,
    fingerprint: String(i),
  }))
  const lines = permissionLines(grants)!
  expect(lines.at(-1)).toMatch(/^\d+ additional grants omitted/)
  expect(lines.join('\n').length).toBeLessThan(4500)
  grants[199]!.fingerprint = 'changed'
  expect(permissionLines(grants)![0]).not.toBe(lines[0])
})
