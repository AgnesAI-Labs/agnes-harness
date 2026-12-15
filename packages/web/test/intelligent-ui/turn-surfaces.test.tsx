/** @vitest-environment happy-dom */
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true })

import type { SessionNavigationCard, UITurn } from '@agnes/protocol'
import type { UiReadParams, UiSurfaceRecord } from '@agnes/protocol/gen/intelligent-ui'
import {
  homeEntries,
  homeNavigation,
  type NavigationCardsSnapshot,
  type NavigationCardsStore,
} from '@agnes/web-client'
import { createDocumentLocaleSource } from '@agnes/web-ui'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IntelligentUiClient } from '../../../web-conversation/src/intelligent-ui/client.js'
import {
  attachNavigationCards,
  resolveNavigationTarget,
} from '../../../web-conversation/src/intelligent-ui/navigation-cards.js'
import {
  IntelligentInline,
  newSurfacePlacements,
  type UiPlacementBinding,
} from '../../../web-conversation/src/intelligent-ui/placements.js'
import {
  attachIntelligentBinding,
  TurnViews,
} from '../../../web-conversation/src/intelligent-ui/turn-views.js'
import { uiPage } from './fixture.js'

/** The owner's case: a display-only outline the model rendered with ui_render. */
const outline = (
  text = 'D1 抵达 · 新街口 | D2 玄武湖 · 城墙',
  revision = 1,
  status: UiSurfaceRecord['status'] = 'open',
  preferred: 'inline' | 'workbench' = 'inline',
): UiSurfaceRecord => ({
  owner: 'agnes/intelligent-ui',
  lane: 'main',
  taskId: 'outline',
  createdSeq: 3,
  updatedSeq: 3 + revision,
  status,
  surface: {
    id: 'outline',
    revision,
    title: '行程框架',
    placement: { inline: true, workbench: true, preferred },
    components: [{ id: 'note', kind: 'text', dataKey: 'note' }],
    data: { note: text },
    actions: [],
  },
})
const table = (preferred: 'inline' | 'workbench'): UiSurfaceRecord => ({
  ...outline(),
  surface: {
    id: 'routes',
    revision: 1,
    title: 'Routes',
    placement: { inline: true, workbench: true, preferred },
    components: [
      {
        id: 'rows',
        kind: 'table',
        dataKey: 'rows',
        rowKey: 'id',
        selection: 'none',
        columns: [{ key: 'day', label: 'Day' }],
      },
    ],
    data: { rows: [{ id: '1', day: 'D1' }] },
    actions: [],
  },
})

const turn = { id: 'turn-1', turn: 1, startSeq: 1, endSeq: 10, nodeIds: [] } as unknown as UITurn

async function mount(server: { records: UiSurfaceRecord[] }, surfaceIds: string[] = []) {
  const reads: UiReadParams[] = []
  const client = new IntelligentUiClient('session-finance', {
    // Like the service: the page lists open surfaces; a surface id reads that one, open or closed.
    read: async (params) => {
      reads.push(params)
      return {
        ...uiPage(server.records[0], [], 20),
        surfaces: server.records.filter((record) =>
          params.surfaceId ? record.surface.id === params.surfaceId : record.status === 'open',
        ),
      }
    },
    refresh: async () => server.records[0]!,
    action: async () => {
      throw new Error('no actions')
    },
    listen: () => () => {},
    attach: async () => {},
  })
  await client.start()
  const locale = createDocumentLocaleSource({})
  const binding: UiPlacementBinding = {
    subscribe: (listener) => client.subscribe(listener),
    getSnapshot: () => client,
    getVersion: () => client.getVersion(),
    locale: locale.source,
    target: () => undefined,
    expand: vi.fn(),
    approval: vi.fn(),
  }
  const detach = attachIntelligentBinding(binding)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  await act(async () =>
    root.render(
      createElement(
        'div',
        {},
        createElement('div', { 'data-testid': 'turn' }, createElement(TurnViews, { turn, surfaceIds })),
        createElement(IntelligentInline, { binding }),
      ),
    ),
  )
  await act(async () => {})
  return {
    host,
    client,
    binding,
    reads,
    cleanup: async () => {
      await act(async () => root.unmount())
      detach()
      client.dispose()
      locale.dispose()
      host.remove()
    },
  }
}
const inTurn = (host: HTMLElement, id: string) =>
  host.querySelector<HTMLElement>(`[data-testid="turn"] [data-testid="ui-surface-${id}"]`)

describe('views inside the answer', () => {
  it('shows an inline-preferred view as a card in its answer, with no chip and no workbench', async () => {
    const view = await mount({ records: [outline()] })
    try {
      const card = inTurn(view.host, 'outline')
      expect(card?.getAttribute('data-in-answer')).toBe('true')
      expect(card?.textContent).toContain('D1 抵达')
      expect(view.host.querySelector('[data-testid="ui-dock"]')).toBeNull()
      expect(
        view.host.querySelector('[data-testid="intelligent-ui-inline"] [data-testid^="ui-surface-"]'),
      ).toBeNull()
      expect(newSurfacePlacements(new Set(), [outline()]).showWorkbench).toBe(false)
      // A workbench-only view follows its placement, text or not: it opens the workbench once.
      const workbenchOnly = outline()
      workbenchOnly.surface.placement = { inline: false, workbench: true }
      expect(newSurfacePlacements(new Set(), [workbenchOnly]).showWorkbench).toBe(true)
    } finally {
      await view.cleanup()
    }
  })

  it('opens the workbench only from the card menu', async () => {
    const view = await mount({ records: [outline()] })
    try {
      const card = inTurn(view.host, 'outline')!
      expect(card.querySelector('[data-testid="ui-expand"]')).toBeNull()
      await act(async () => card.querySelector<HTMLButtonElement>('header .agh-menu-anchor button')!.click())
      await act(async () => document.querySelector<HTMLElement>('[data-testid="ui-expand"]')!.click())
      expect(view.binding.expand).toHaveBeenCalledWith('outline', 1)
    } finally {
      await view.cleanup()
    }
  })

  it('updates the card in place and keeps a closed card after reload', async () => {
    const server = { records: [outline()] }
    const view = await mount(server, ['outline'])
    try {
      server.records = [outline('D1 抵达 · 夫子庙夜景', 2)]
      await act(async () => view.client.refresh())
      expect(view.host.querySelectorAll('[data-testid="turn"] [data-testid^="ui-surface-"]')).toHaveLength(1)
      expect(inTurn(view.host, 'outline')?.getAttribute('data-revision')).toBe('2')
      expect(inTurn(view.host, 'outline')?.textContent).toContain('夫子庙夜景')
    } finally {
      await view.cleanup()
    }
    // Reload: the session page lists open views only; the turn's ui_render result names the closed one.
    const reloaded = await mount({ records: [outline('D1 抵达 · 夫子庙夜景', 2, 'closed')] }, ['outline'])
    try {
      expect(reloaded.reads.some((params) => params.surfaceId === 'outline')).toBe(true)
      const card = inTurn(reloaded.host, 'outline')
      expect(card?.textContent).toContain('夫子庙夜景')
      expect(card?.textContent).toContain('Closed')
    } finally {
      await reloaded.cleanup()
    }
  })

  it('caps a large view with «show all», and leaves workbench-preferred views as chips', async () => {
    // Layout is not computed here: report a capped body taller than its box.
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(900)
    const view = await mount({
      records: [
        table('inline'),
        { ...table('workbench'), createdSeq: 4, surface: { ...table('workbench').surface, id: 'wide' } },
      ],
    })
    try {
      const card = inTurn(view.host, 'routes')!
      expect(card.querySelector('.agnes-intelligent-body')?.hasAttribute('data-capped')).toBe(true)
      await act(async () => card.querySelector<HTMLElement>('[data-testid="ui-card-more"]')!.click())
      expect(card.querySelector('.agnes-intelligent-body')?.hasAttribute('data-capped')).toBe(false)
      expect(inTurn(view.host, 'wide')).toBeNull()
      expect(
        view.host.querySelector('[data-testid="ui-dock"] [data-testid="ui-surface-wide"]'),
      ).not.toBeNull()
    } finally {
      height.mockRestore()
      await view.cleanup()
    }
  })
})

describe('placement flags on the special paths', () => {
  it('keeps a workbench-only text view out of the answer and points at it from the conversation', async () => {
    const record = outline()
    record.surface.placement = { inline: false, workbench: true }
    const view = await mount({ records: [record] })
    try {
      expect(inTurn(view.host, 'outline')).toBeNull()
      expect(
        view.host.querySelector('[data-testid="intelligent-ui-inline"] [data-testid="ui-surface-outline"]'),
      ).not.toBeNull()
    } finally {
      await view.cleanup()
    }
  })
})

function navigationCardFixture(overrides: Partial<SessionNavigationCard> = {}): SessionNavigationCard {
  return {
    seq: 4,
    completedSeq: 10,
    turnId: 'turn-1',
    packageId: '@acme/studio',
    source: { kind: 'tool', toolUseId: 'tool-1', callSeq: 3 },
    surface: {
      id: 'task-card',
      revision: 1,
      title: 'Training Job #42',
      summary: 'GPU cluster run finished',
      placement: { inline: true, workbench: false },
      components: [
        {
          id: 'detail',
          kind: 'detail-card',
          dataKey: 'detail',
          statusKey: 'status',
          fields: [
            { key: 'project', label: 'Project' },
            { key: 'epochs', label: 'Epochs', format: 'number' },
          ],
        },
      ],
      data: { detail: { status: 'completed', project: 'Alpha', epochs: 12 } },
      actions: [],
    },
    navigation: {
      label: 'Open job details',
      pageId: 'tasks',
      selection: { kind: 'training', projectId: 'p1', taskId: 'j42' },
    },
    ...overrides,
  }
}

function fakeNavigationCardsStore(cards: readonly SessionNavigationCard[]): NavigationCardsStore {
  const byTurn = new Map<string, readonly SessionNavigationCard[]>()
  for (const card of cards) {
    byTurn.set(card.turnId, [...(byTurn.get(card.turnId) ?? []), card])
  }
  const snapshot: NavigationCardsSnapshot = Object.freeze({
    sessionId: 'session-nav',
    cards: Object.freeze([...cards]),
    byTurn,
    loading: false,
    supported: true,
  })
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
  } as unknown as NavigationCardsStore
}

describe('completed-turn session navigation cards', () => {
  afterEach(() => {
    homeNavigation.close()
  })

  it('renders in TurnViews only for completed turns, even without IntelligentUiClient, with HTML5-valid card markup', async () => {
    const card = navigationCardFixture()
    const locale = createDocumentLocaleSource({})
    const detachNav = attachNavigationCards(fakeNavigationCardsStore([card]), locale.source)
    const unregister = homeEntries.registerAdditive(
      '@acme/studio',
      {
        id: 'tasks',
        icon: 'activity',
        titleKey: 'tasks.title',
        order: 10,
        component: () => null,
      },
      { approvedAt: '2026-01-01T00:00:00.000Z', owner: '@acme/studio', index: 0 },
      () => {},
    )
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      for (const status of ['running', 'waiting', 'failed', 'cancelled'] as const) {
        const incompleteTurn = { ...turn, status } as unknown as UITurn
        await act(async () => root.render(createElement(TurnViews, { turn: incompleteTurn })))
        expect(host.querySelector('[data-testid="navigation-card-task-card"]'), status).toBeNull()
        expect(host.innerHTML, status).toBe('')
      }

      const completedTurn = { ...turn, status: 'completed' } as unknown as UITurn
      await act(async () => root.render(createElement(TurnViews, { turn: completedTurn })))
      const rendered = host.querySelector<HTMLElement>('[data-testid="navigation-card-task-card"]')
      const trigger = host.querySelector<HTMLButtonElement>(
        '[data-testid="navigation-card-trigger-task-card"]',
      )
      expect(rendered?.tagName).toBe('ARTICLE')
      expect(rendered?.getAttribute('data-disabled')).toBeNull()
      expect(rendered?.textContent).toContain('Training Job #42')
      expect(rendered?.textContent).toContain('Alpha')
      expect(rendered?.textContent).toContain('Open job details')
      // HTML5 validity: sibling native button contains no block/flow descendants and wires ARIA labels.
      expect(trigger?.tagName).toBe('BUTTON')
      expect(trigger?.type).toBe('button')
      expect(trigger?.parentElement).toBe(rendered)
      expect(trigger?.disabled).toBe(false)
      expect(trigger?.tabIndex).toBe(0)
      expect(trigger?.querySelector('header, footer, div, dl, p, h3, article, section')).toBeNull()
      const labelledBy = trigger?.getAttribute('aria-labelledby')
      const describedBy = trigger?.getAttribute('aria-describedby')
      expect(labelledBy && document.getElementById(labelledBy)?.textContent).toBe('Training Job #42')
      expect(describedBy && document.getElementById(describedBy)?.textContent).toBe('Open job details')

      const openRefSpy = vi.spyOn(homeNavigation, 'openRef')
      expect(trigger).not.toBeNull()
      await act(async () => {
        trigger?.click()
      })
      expect(openRefSpy).toHaveBeenCalledWith('@acme/studio#tasks', {
        kind: 'training',
        projectId: 'p1',
        taskId: 'j42',
      })
      // Cloned selection: mutating opened selection does not mutate the stored card selection.
      const passedSelection = homeNavigation.getSnapshot()?.selection as Record<string, unknown>
      passedSelection.taskId = 'mutated'
      expect((card.navigation.selection as Record<string, unknown>).taskId).toBe('j42')
      openRefSpy.mockRestore()
    } finally {
      await act(async () => root.unmount())
      unregister()
      detachNav()
      locale.dispose()
      host.remove()
    }
  })

  it('keeps legacy ui_render detail-card surfaces untouched and non-clickable beside navigation cards', async () => {
    const legacyDetail: UiSurfaceRecord = {
      ...outline(),
      surface: {
        id: 'legacy-detail',
        revision: 1,
        title: 'Legacy Summary',
        placement: { inline: true, workbench: false },
        components: [
          {
            id: 'legacy',
            kind: 'detail-card',
            dataKey: 'legacy',
            fields: [{ key: 'name', label: 'Name' }],
          },
        ],
        data: { legacy: { name: 'Read-only item' } },
        actions: [],
      },
    }
    const view = await mount({ records: [legacyDetail] })
    try {
      const legacyCard = inTurn(view.host, 'legacy-detail')
      expect(legacyCard).not.toBeNull()
      expect(legacyCard?.textContent).toContain('Read-only item')
      expect(legacyCard?.querySelector('.agnes-navigation-card-trigger')).toBeNull()
    } finally {
      await view.cleanup()
    }
  })

  it('disables non-additive, cross-package, or revoked targets while keeping historical detail visible', async () => {
    expect(resolveNavigationTarget('../bad', 'tasks')).toEqual({ ok: false })
    expect(resolveNavigationTarget('@acme/studio', 'BAD_PAGE')).toEqual({ ok: false })

    const card = navigationCardFixture()
    const locale = createDocumentLocaleSource({})
    const detachNav = attachNavigationCards(fakeNavigationCardsStore([card]), locale.source)
    // Register a non-additive owned page for the same ref -> must stay disabled.
    const removeOwned = homeEntries.registerOwned('@acme/studio', {
      id: 'tasks',
      icon: 'activity',
      titleKey: 'tasks.title',
      order: 10,
      component: () => null,
    })
    // Register an additive page owned by a DIFFERENT package -> cross-package must stay disabled.
    const removeOtherPkg = homeEntries.registerAdditive(
      '@other/pkg',
      {
        id: 'other-tasks',
        icon: 'activity',
        titleKey: 'other.title',
        order: 11,
        component: () => null,
      },
      { approvedAt: '2026-01-01T00:00:00.000Z', owner: '@other/pkg', index: 0 },
      () => {},
    )
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const openRefSpy = vi.spyOn(homeNavigation, 'openRef')
    try {
      const completedTurn = { ...turn, status: 'completed' } as unknown as UITurn
      await act(async () => root.render(createElement(TurnViews, { turn: completedTurn })))
      const rendered = host.querySelector<HTMLElement>('[data-testid="navigation-card-task-card"]')
      const trigger = host.querySelector<HTMLButtonElement>(
        '[data-testid="navigation-card-trigger-task-card"]',
      )
      expect(rendered?.getAttribute('data-disabled')).toBe('true')
      expect(rendered?.textContent).toContain('Training Job #42')
      expect(rendered?.textContent).toContain('Alpha')
      expect(rendered?.textContent).toContain('Target page is currently unavailable')
      expect(trigger?.disabled).toBe(true)
      await act(async () => {
        trigger?.click()
      })
      expect(openRefSpy).not.toHaveBeenCalled()

      // Swap to an authorized additive entry, then revoke it live and verify card transitions to disabled.
      let removeAdditive = () => {}
      await act(async () => {
        removeOwned()
        removeAdditive = homeEntries.registerAdditive(
          '@acme/studio',
          {
            id: 'tasks',
            icon: 'activity',
            titleKey: 'tasks.title',
            order: 10,
            component: () => null,
          },
          { approvedAt: '2026-01-01T00:00:00.000Z', owner: '@acme/studio', index: 0 },
          () => {},
        )
      })
      expect(
        host.querySelector<HTMLButtonElement>('[data-testid="navigation-card-trigger-task-card"]')?.disabled,
      ).toBe(false)
      await act(async () => {
        removeAdditive()
        removeAdditive = () => {}
      })
      const revokedTrigger = host.querySelector<HTMLButtonElement>(
        '[data-testid="navigation-card-trigger-task-card"]',
      )
      expect(revokedTrigger?.disabled).toBe(true)
      expect(
        host.querySelector('[data-testid="navigation-card-task-card"]')?.getAttribute('data-disabled'),
      ).toBe('true')
      await act(async () => {
        revokedTrigger?.click()
      })
      expect(openRefSpy).not.toHaveBeenCalled()
    } finally {
      openRefSpy.mockRestore()
      await act(async () => root.unmount())
      removeOwned()
      removeOtherPkg()
      detachNav()
      locale.dispose()
      host.remove()
    }
  })
})
