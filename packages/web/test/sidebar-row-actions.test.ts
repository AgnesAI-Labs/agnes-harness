/** @vitest-environment happy-dom */

import { resolve } from 'node:path'
import type { PageSessionMeta, WorkspaceEntry } from '@agnes/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readWebStyleSource } from '../../../tools/web-style-source.mjs'
import { resetCollapsedGroups } from '../src/navigation.js'
import { sessionInventory } from '../src/session-inventory.js'
import { sidebarGrouping } from '../src/sidebar-grouping.js'
import { sidebarOrder } from '../src/sidebar-order.js'
import { mountRenderedIndex, resetWebDom } from './web-dom-fixture.js'

const css = readWebStyleSource(resolve(__dirname, '../public/style.css')).replace(/\/\*[\s\S]*?\*\//g, '')

/** Every innermost style rule, with its at-rule headers dropped from the selector. */
function rules(source = css): { selectors: string[]; body: string }[] {
  return [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, head = '', body = '']) => ({
    selectors: (head.split(/[;{}]/).pop() ?? '')
      .split(/,(?![^(]*\))/)
      .map((selector) => selector.trim().replace(/\s+/g, ' ')),
    body,
  }))
}

/** All declarations written for one selector, in source order. */
const bodies = (selector: string) =>
  rules()
    .filter((rule) => rule.selectors.includes(selector))
    .map((rule) => rule.body)
    .join('\n')

const PROJECT_TAIL = '.workspace-tail'
const SECTION_TOOLS = '.sidebar-section > .workspace-heading-row > :not(.workspace-heading)'
const LIST_TOOLS = '.sidebar-section-heading > :not(.section-label)'

const session = (id: string, cwd: string): PageSessionMeta['items'][number] =>
  ({
    sessionId: id,
    title: `会话 ${id}`,
    cwd,
    archived: false,
    createdAt: '',
    lastSeq: 1,
    generation: 1,
    preset: 'code',
  }) as PageSessionMeta['items'][number]

const workspace = (path: string, name: string): WorkspaceEntry => ({
  path,
  name,
  lastUsedAt: null,
  sessionCount: 1,
  available: true,
})

describe('sidebar row actions', () => {
  let runtime: Awaited<ReturnType<typeof mountRenderedIndex>> | undefined

  afterEach(async () => {
    await runtime?.dispose()
    runtime = undefined
    resetWebDom()
    resetCollapsedGroups()
    sidebarOrder.reset()
    sessionInventory.reset()
    sidebarGrouping.reset()
    vi.unstubAllGlobals()
  })

  it('puts a project row’s actions after its heading, in flow, never over the name', async () => {
    const chats: WorkspaceEntry = { ...workspace('/chats', 'chats'), kind: 'chats' }
    runtime = await mountRenderedIndex({
      sidebar: {
        state: {
          sessions: [
            { ...session('pinned', '/long'), pinnedAt: '2026-10-20T08:00:00.000Z' },
            session('chat', '/chats'),
            session('one', '/long'),
          ],
          workspaces: [workspace('/long', 'agnes-harness-runtime-pluginization'), chats],
          labels: new Map(),
          sessionPending: false,
          newDisabled: false,
        },
      },
    })
    const row = document.querySelector<HTMLElement>('.workspace-group.is-nested .workspace-heading-row')
    if (!row) throw new Error('missing project row')
    const [heading, tail] = [...row.children]
    // The heading and the fixed tail are siblings so the name keeps its available width.
    expect(heading?.classList.contains('workspace-heading')).toBe(true)
    expect(heading?.querySelector('.workspace-name')?.textContent).toBe('agnes-harness-runtime-pluginization')
    expect(tail?.querySelector('.workspace-count')?.textContent).toBe('1')
    expect(tail?.classList.contains('workspace-tail')).toBe(true)
    expect(tail?.querySelector('.workspace-new-session')).not.toBeNull()
    expect(tail?.querySelector('.workspace-menu-trigger')).not.toBeNull()
    // Every id in the sidebar is unique: a section body and its rows used to share one.
    const ids = [...document.querySelectorAll('aside.sidebar [id]')].map((node) => node.id)
    expect(ids.filter((id, index) => ids.indexOf(id) !== index)).toEqual([])
    const pinnedBody = document.querySelector('#sidebar-section-pinned')
    expect(pinnedBody?.classList.contains('sidebar-section-body')).toBe(true)
    expect(
      document.querySelector('[data-section="pinned"] .workspace-heading')?.getAttribute('aria-controls'),
    ).toBe('sidebar-section-pinned')
  })

  it('lays the project name out as a shrinking ellipsis and the actions in flow', () => {
    expect(bodies('.workspace-heading .workspace-name')).toMatch(/flex: 1;[\s\S]*min-width: 0;/)
    expect(bodies('.workspace-heading .workspace-name')).toMatch(/text-overflow: ellipsis;/)
    expect(bodies('.workspace-heading .workspace-name')).toMatch(/text-align: start;/)
    expect(bodies('.workspace-heading')).toMatch(/min-width: 0;/)
    // No absolutely positioned row actions anywhere in the sidebar rows.
    for (const rule of rules()) {
      if (rule.selectors.some((selector) => /workspace-row-actions|session-menu/.test(selector)))
        expect(rule.body).not.toMatch(/position: absolute/)
    }
    expect(bodies(PROJECT_TAIL)).toContain('flex: 0 0 28px')
    expect(bodies('.workspace-tail > :is(.workspace-count, .workspace-row-actions)')).toContain(
      'grid-area: tail',
    )
    const countStates = rules().filter((rule) =>
      rule.selectors.some((selector) =>
        selector.endsWith('.workspace-tail[data-has-actions="true"] .workspace-count'),
      ),
    )
    expect(countStates.some((rule) => rule.body.includes('opacity: 0'))).toBe(true)
    // Session rows follow the same pattern: the menu has no width at rest, the time gives way.
    expect(bodies('.session-menu')).toMatch(/width: 0;/)
    expect(bodies('.session-row:is(:hover, :focus-within, [data-menu-open="true"]) .session-time')).toMatch(
      /display: none;/,
    )
  })

  it('hides heading tools at rest and shows them on hover, focus or an open menu', () => {
    for (const tools of [SECTION_TOOLS, LIST_TOOLS]) {
      const rest = rules().find((rule) => rule.selectors.includes(tools) && /opacity: 0;/.test(rule.body))
      // Opacity only, so the heading keeps its size and the buttons stay in the tab order.
      expect(rest?.body).toMatch(/pointer-events: none;/)
      expect(rest?.body).not.toMatch(/display: none|visibility: hidden|width: 0/)
    }
    const shown = rules().find((rule) =>
      rule.selectors.includes('.sidebar-section > .workspace-heading-row:hover > :not(.workspace-heading)'),
    )
    expect(shown?.body).toMatch(/opacity: 1;/)
    expect(shown?.selectors).toEqual(
      expect.arrayContaining([
        '.sidebar-section > .workspace-heading-row:has(:focus-visible) > :is(.workspace-row-actions, .sidebar-section-tools)',
        '.sidebar-section-heading:hover > :not(.section-label)',
        '.sidebar-section-heading:has(:focus-visible) > .sidebar-section-heading-tools',
        '.sidebar-section > .workspace-heading-row > :not(.workspace-heading):has([aria-expanded="true"])',
      ]),
    )
    // Keyboard focus only: a mouse click leaves focus on the row, and must not keep them showing.
    const focusWithin = rules().flatMap((rule) =>
      rule.selectors.filter(
        (selector) =>
          /workspace-heading-row|sidebar-section-heading/.test(selector) &&
          selector.includes(':focus-within'),
      ),
    )
    expect(focusWithin).toEqual([])
    // The fold chevron belongs to the heading button, which none of these rules touch.
    expect(bodies('.workspace-chevron')).not.toMatch(/opacity/)
  })

  it('keeps row actions and heading tools visible on devices without hover', () => {
    // Match whole source blocks at their original indentation to retain each rule's media scope.
    const touchBlocks = [
      ...css.matchAll(/^([ \t]*)@media \(max-width: 720px\), \(hover: none\) \{([\s\S]*?)^\1\}/gm),
    ].map(([, , block = '']) => block)
    const headingRules = touchBlocks.flatMap((block) =>
      rules(
        block.match(
          /^([ \t]*):where\(html:not\(\[data-agh-desktop-chrome="mac"\]\)\) \{([\s\S]*?)^\1\}/m,
        )?.[2] ?? '',
      ),
    )
    for (const selector of ['.workspace-heading-row .workspace-row-actions', SECTION_TOOLS, LIST_TOOLS]) {
      const heading = headingRules.find((rule) => rule.selectors.includes(selector))
      expect(heading?.body).toMatch(/opacity: 1;/)
      expect(heading?.body).toMatch(/pointer-events: auto;/)
    }
    const sessionMenu = touchBlocks
      .flatMap((block) => rules(block))
      .find((rule) =>
        rule.selectors.includes(':where(html:not([data-agh-desktop-chrome="mac"])) .session-menu'),
      )
    expect(sessionMenu?.body).toMatch(/width: 1\.5rem;/)
    expect(sessionMenu?.body).toMatch(/opacity: 1;/)
    expect(sessionMenu?.body).toMatch(/pointer-events: auto;/)
  })
})
