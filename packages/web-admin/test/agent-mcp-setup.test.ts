import type { PackageInstalledDescriptor } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { agentsCatalog } from '../src/agents/agents-locale.js'
import { agentMissingMcp, businessAgentState } from '../src/agents/catalog.js'

const installed = {
  id: '@fixture/career',
  version: '1.0.0',
  integrity: `sha256-${'a'.repeat(64)}`,
  source: { type: 'file', ref: 'file:./career' },
  trusted: true,
  desired: 'enabled',
  actual: 'running',
  blockers: [],
  contributions: [],
  primaryStatus: {
    state: 'ready',
    reasonCode: 'mcp-required',
    nextAction: 'configure-mcp',
    reason: { en: 'Needs setup: career-map', 'zh-CN': '需要配置：career-map' },
  },
  mcpRequirements: [{ id: 'career-map', bundles: ['@fixture/career#workflow'], configured: false }],
} satisfies PackageInstalledDescriptor

it('keeps every agent of a plugin that needs an MCP connection listed and startable', () => {
  expect(businessAgentState(installed)).toBe('ready')
})

it('names the missing connection only on the agent whose own bundle needs it', () => {
  expect(agentMissingMcp(installed, '@fixture/career#workflow')).toEqual(['career-map'])
  expect(agentMissingMcp(installed, '@fixture/career#notes')).toEqual([])
  const configured = {
    ...installed,
    mcpRequirements: [{ ...installed.mcpRequirements[0]!, configured: true }],
  }
  expect(agentMissingMcp(configured, '@fixture/career#workflow')).toEqual([])
  expect(agentMissingMcp(undefined, '@fixture/career#workflow')).toEqual([])
  expect(agentsCatalog['zh-CN']?.needsMcp).toContain('「插件 → 连接（MCP）」')
  expect(agentsCatalog.en?.needsMcp).toContain('Plugins → Connections (MCP)')
})
