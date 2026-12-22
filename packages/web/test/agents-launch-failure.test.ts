import { expect, it } from 'vitest'
import { launchFailureText } from '../src/pages/agents-launch.js'

const t = (key: string) => `[${key}]`

it('names the missing MCP connections of a refused launch in both languages', () => {
  const refused = { state: 'failed', code: 'MCP_UNAVAILABLE', subjects: ['career-map'] }
  expect(launchFailureText(refused, t, 'zh-CN')).toBe(
    '启动此智能体前，需要先处理这些 MCP 连接：career-map。 请在「插件 → 连接（MCP）」中配置连接或解决已报告的问题，然后重试。',
  )
  expect(launchFailureText(refused, t, 'en')).toBe(
    'These MCP connections need attention before this agent can start: career-map. Open Plugins → Connections (MCP) to set them up or resolve the reported issues, then try again.',
  )
  // Without ids the sentence still stands; other refusals keep their code.
  expect(launchFailureText({ state: 'failed', code: 'MCP_UNAVAILABLE' }, t, 'en')).toContain(
    'before this agent can start. ',
  )
  expect(launchFailureText({ state: 'failed', code: 'E_PACKAGE_STATE' }, t, 'en')).toBe(
    '[launch.refused] (E_PACKAGE_STATE)',
  )
  expect(launchFailureText({ state: 'unknown', cause: 'LOOP_MISSING' }, t, 'en')).toBe(
    '[launch.unknown] (LOOP_MISSING)',
  )
})
