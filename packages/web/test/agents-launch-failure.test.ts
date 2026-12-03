import { expect, it } from 'vitest'
import { launchFailureText } from '../src/pages/agents-launch.js'

const t = (key: string) => `[${key}]`

it('names the missing MCP connections of a refused launch in both languages', () => {
  const refused = { state: 'failed', code: 'MCP_UNAVAILABLE', subjects: ['career-map'] }
  expect(launchFailureText(refused, t, 'zh-CN')).toBe(
    '启动此智能体前，需要先配置、启用并信任这些 MCP 连接：career-map。 请在「插件 → 连接（MCP）」中配置、信任并启用后重试。',
  )
  expect(launchFailureText(refused, t, 'en')).toBe(
    'Before this agent can start, these MCP connections must be configured, enabled and trusted: career-map. Configure, trust and enable them under Plugins → Connections (MCP), then try again.',
  )
  // Without ids the sentence still stands; other refusals keep their code.
  expect(launchFailureText({ state: 'failed', code: 'MCP_UNAVAILABLE' }, t, 'en')).toContain('and trusted. ')
  expect(launchFailureText({ state: 'failed', code: 'E_PACKAGE_STATE' }, t, 'en')).toBe(
    '[launch.refused] (E_PACKAGE_STATE)',
  )
  expect(launchFailureText({ state: 'unknown', cause: 'LOOP_MISSING' }, t, 'en')).toBe(
    '[launch.unknown] (LOOP_MISSING)',
  )
})
