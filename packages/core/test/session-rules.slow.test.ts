import { expect, it } from 'vitest'
import { prepareSessionRules } from '../src/step/session-rules.js'
import { fakeProvider } from './helpers/fake-provider.js'
import { actor, openSession } from './helpers/open-session.js'

it('scales with paragraph length across thousands of non-directive sentences', async () => {
  const sample = async (sentences: number) => {
    const { session, log } = await openSession({ provider: fakeProvider([]) })
    await log.append([
      {
        type: 'user/message',
        actor,
        origin: 'principal',
        trust: 'trusted',
        data: {
          kind: 'prompt',
          content: [{ type: 'text', text: 'No rule. '.repeat(sentences) + '\n\nAlways sign replies.' }],
        },
      },
    ])
    const cut = session.surface()
    const times: number[] = []
    for (let run = 0; run < 7; run++) {
      const begin = performance.now()
      const { after } = await prepareSessionRules(session, cut)
      times.push(performance.now() - begin)
      expect(after.map((rule) => rule.text)).toEqual(['Always sign replies.'])
    }
    await session.close()
    return times.sort((a, b) => a - b)[2]!
  }
  // A fourfold increase takes about sixteen times as long with repeated suffix scans.
  const small = await sample(1024)
  expect(await sample(4096)).toBeLessThan(9 * small + 2)
})
