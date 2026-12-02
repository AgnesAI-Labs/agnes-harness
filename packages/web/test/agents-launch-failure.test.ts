import { expect, it } from 'vitest'
import { launchFailureText } from '../src/pages/agents-launch.js'

const t = (key: string) => `[${key}]`

it('names the missing MCP connections of a refused launch in both languages', () => {
  const refused = { state: 'failed', code: 'MCP_UNAVAILABLE', subjects: ['career-map'] }
  expect(launchFailureText(refused, t, 'zh-CN')).toBe(
    '无法启动此智能体：它需要的 MCP 连接未配置、未启用或未受信任：career-map。 请在「插件 → 连接（MCP）」中配置、信任并启用后重试。',
  )
  expect(launchFailureText(refused, t, 'en')).toBe(
    'Cannot start this agent: it needs MCP connections that are not configured, not enabled or not trusted: career-map. Configure, trust and enable them under Plugins → Connections (MCP), then try again.',
  )
  // Without ids the sentence still stands; other refusals keep their code.
  expect(launchFailureText({ state: 'failed', code: 'MCP_UNAVAILABLE' }, t, 'en')).toContain('not trusted. ')
  expect(launchFailureText({ state: 'failed', code: 'E_PACKAGE_STATE' }, t, 'en')).toBe(
    '[launch.refused] (E_PACKAGE_STATE)',
  )
  expect(launchFailureText({ state: 'unknown', cause: 'LOOP_MISSING' }, t, 'en')).toBe(
    '[launch.unknown] (LOOP_MISSING)',
  )
})
