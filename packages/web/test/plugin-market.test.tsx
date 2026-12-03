/** @vitest-environment happy-dom */

import type { SkillDescriptor } from '@agnes/protocol'
import type { SkillFeedEntry } from '@agnes/resource-control-web/types'
import { PushStack } from '@agnes/web-ui'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginView } from '../src/pages/plugins/admin-view.js'
import { catalogCategories, groupCatalog } from '../src/pages/plugins/catalog-order.js'
import {
  buildInstalledSkillLookup,
  recordMarketSkillVersion,
  skillNeedsUpdate,
} from '../src/pages/plugins/skill-feed-match.js'
import { SkillMarketTab } from '../src/pages/plugins/skill-market-view.js'
import type { useSkillMarket } from '../src/pages/plugins/use-skill-market.js'

afterEach(() => document.body.replaceChildren())

describe('skill market catalog ordering', () => {
  it('orders categories deterministically and groups uncategorized items at the end', () => {
    const rows = [
      { id: '1', category: 'development', label: '开发工具' },
      { id: '2', category: 'productivity', label: '办公效率' },
      { id: '3', category: undefined, label: '' },
    ]
    const cats = catalogCategories(
      rows,
      (row) => row.category,
      (row, id) => row.label || id,
    )
    expect(cats.map((c) => c.id)).toEqual(['productivity', 'development'])
    const groups = groupCatalog(rows, cats, (row) => row.category, '其他')
    expect(groups.map((g) => g.key)).toEqual(['productivity', 'development', 'uncategorized'])
  })
})

describe('SkillMarketTab dual-segment market and installed matching', () => {
  const sampleSkill: SkillFeedEntry = {
    id: 'paper-notes',
    name: 'paper-notes',
    nameZh: '论文精读笔记',
    description: 'Read papers',
    descriptionZh: '系统精读论文并生成结构化笔记',
    category: 'education',
    categoryLabel: { en: 'Education', 'zh-CN': '教育科研' },
    version: '2.0',
    source: { type: 'url', ref: 'url:https://agnescode.agnes-ai.com/skills-data-zips/paper-notes.zip' },
  }
  const installedSkill = {
    resourceId: 'skill/user/user-agnes/paper-notes',
    name: 'paper-notes',
    sourceIdentity: { scope: 'user' },
  } as unknown as SkillDescriptor

  it('matches installed skills and detects version updates', () => {
    const lookup = buildInstalledSkillLookup([installedSkill], [sampleSkill])
    expect(lookup(sampleSkill)).toBe(installedSkill)
    recordMarketSkillVersion('paper-notes', '1.0', installedSkill.resourceId)
    expect(skillNeedsUpdate(sampleSkill, installedSkill)).toBe(true)
    recordMarketSkillVersion('paper-notes', '2.0', installedSkill.resourceId)
    expect(skillNeedsUpdate(sampleSkill, installedSkill)).toBe(false)
  })

  it('renders skill market categorized cards and switches to installed panel', async () => {
    const onInstallEntry = vi.fn()
    const skillMarket: ReturnType<typeof useSkillMarket> = {
      state: { entries: [sampleSkill], feedStatus: 'ok', installed: [], loading: false },
      load: vi.fn(async () => undefined),
      installedFor: () => undefined,
    }
    const view = { canEffect: () => true } as unknown as PluginView
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(
          createElement(
            PushStack,
            { rootTitle: 'Skills' },
            createElement(SkillMarketTab, {
              segment: 'market',
              skillMarket,
              view,
              t: (k: string) => k,
              onInstallEntry,
              installedPanel: createElement('div', { 'data-testid': 'installed-skills-panel' }),
            }),
          ),
        )
      })
      expect(host.querySelector('[data-testid="skills-segment-toolbar"]')).not.toBeNull()
      expect(host.querySelector('[data-testid="skill-feed-card"]')).not.toBeNull()
      const installBtn = host.querySelector<HTMLButtonElement>('[data-testid="skill-feed-install"]')
      await act(async () => {
        installBtn?.click()
      })
      expect(onInstallEntry).toHaveBeenCalledWith(sampleSkill)

      await act(async () => {
        root.render(
          createElement(
            PushStack,
            { rootTitle: 'Skills' },
            createElement(SkillMarketTab, {
              segment: 'installed',
              skillMarket,
              view,
              t: (k: string) => k,
              onInstallEntry,
              installedPanel: createElement('div', { 'data-testid': 'installed-skills-panel' }),
            }),
          ),
        )
      })
      expect(host.querySelector('[data-testid="installed-skills-panel"]')).not.toBeNull()
    } finally {
      await act(async () => root.unmount())
    }
  })
})
