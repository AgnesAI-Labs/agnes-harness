/** @vitest-environment happy-dom */
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true })

import type { SessionNavigationCard, UITurn } from '@agnes/protocol'
import type { UiCustomComponent, UiSurface } from '@agnes/protocol/gen/intelligent-ui'
import type { ClientModuleRosterRow } from '@agnes/protocol/gen/package-admin'
import {
  homeEntries,
  homeNavigation,
  type NavigationCardsSnapshot,
  type NavigationCardsStore,
  type ThemeService,
} from '@agnes/web-client'
import { createDocumentLocaleSource } from '@agnes/web-ui'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CustomUiHost,
  type CustomUiModuleSource,
  selectCustomUiModule,
} from '../src/intelligent-ui/custom-host.js'
import { attachNavigationCards } from '../src/intelligent-ui/navigation-cards.js'
import type { UiPlacementBinding } from '../src/intelligent-ui/placements.js'
import { attachIntelligentBinding, TurnViews } from '../src/intelligent-ui/turn-views.js'

const declaration = {
  kind: 'acme/run-summary@1',
  propsSchema: {
    type: 'object',
    required: ['accuracy'],
    properties: { accuracy: { type: 'number' } },
    additionalProperties: false,
  },
  maxPropsBytes: 256,
  fallback: 'Run finished with 98.4% accuracy.',
  accessibility: { label: 'Run summary', keyboard: true as const },
}

const customComponent: UiCustomComponent = {
  id: 'run-summary',
  kind: declaration.kind,
  dataKey: 'summary',
  fallback: declaration.fallback,
  actionIds: [],
}

const customSurface: UiSurface = {
  id: 'custom-nav-card',
  revision: 1,
  title: 'Training Run #7',
  summary: 'Evaluation completed',
  placement: { inline: true, workbench: false },
  components: [customComponent],
  data: { summary: { accuracy: 98.4 } },
  actions: [],
}

function moduleRow(
  packageId = '@acme/studio',
  overrides: Partial<ClientModuleRosterRow> = {},
): ClientModuleRosterRow {
  const revision = 'sha512-reviewed'
  return {
    rowId: `web:${packageId}`,
    moduleName: packageId,
    packageId,
    enabled: true,
    phase: 'ready',
    revision,
    contentDigest: `sha256-${'b'.repeat(64)}`,
    rendererDataUrl: `/plugins/generations/22222222-2222-2222-2222-222222222222/${packageId}/${encodeURIComponent(revision)}/summary.mjs?agnes_ui_source=1`,
    binding: {
      owner: `web:${packageId}`,
      packageId,
      profileId: 'local-dev',
      integrity: revision,
      lifetime: 'session',
      availability: 'history-only',
      activationId: 'archived',
    },
    intelligentComponents: [declaration],
    ...overrides,
  }
}

function fakeTheme(): ThemeService {
  return {
    subscribe: () => () => {},
    getSnapshot: () => 'light',
  } as unknown as ThemeService
}

function customCardFixture(overrides: Partial<SessionNavigationCard> = {}): SessionNavigationCard {
  return {
    seq: 8,
    completedSeq: 12,
    turnId: 'turn-1',
    packageId: '@acme/studio',
    source: { kind: 'tool', toolUseId: 'tool-7', callSeq: 7 },
    surface: customSurface,
    navigation: {
      label: 'Open run report',
      pageId: 'runs',
      selection: { runId: 'run-7' },
    },
    ...overrides,
  }
}

function fakeNavigationStore(
  cards: readonly SessionNavigationCard[],
  sessionId: string | undefined = 'session-nav',
): NavigationCardsStore {
  const byTurn = new Map<string, readonly SessionNavigationCard[]>()
  for (const card of cards) {
    byTurn.set(card.turnId, [...(byTurn.get(card.turnId) ?? []), card])
  }
  const snapshot: NavigationCardsSnapshot = Object.freeze({
    ...(sessionId !== undefined ? { sessionId } : {}),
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

const completedTurn = {
  id: 'turn-1',
  turn: 1,
  status: 'completed',
  startSeq: 1,
  endSeq: 12,
  nodeIds: [],
} as unknown as UITurn

const dispatchFrameMessage = (frame: HTMLIFrameElement, data: unknown) =>
  window.dispatchEvent(new MessageEvent('message', { data, source: frame.contentWindow, origin: 'null' }))

afterEach(() => {
  homeNavigation.close()
  vi.restoreAllMocks()
})

describe('custom navigation card package verification and read-only host', () => {
  it('enforces expectedPackageId, session lifetime, and pinned generation URL in selectCustomUiModule', () => {
    const trusted = moduleRow('@acme/studio')
    const foreign = moduleRow('@other/pkg')
    const baseProps = { surface: customSurface, component: customComponent }

    expect(selectCustomUiModule([trusted], { ...baseProps, expectedPackageId: '@acme/studio' })).toEqual(
      trusted,
    )
    expect(
      selectCustomUiModule([foreign], { ...baseProps, expectedPackageId: '@acme/studio' }),
    ).toBeUndefined()
    expect(
      selectCustomUiModule([foreign, trusted], { ...baseProps, expectedPackageId: '@acme/studio' }),
    ).toEqual(trusted)

    for (const invalid of [
      {
        ...trusted,
        binding: { ...trusted.binding!, packageId: '@other/pkg' },
      },
      {
        ...trusted,
        binding: { ...trusted.binding!, lifetime: 'profile' as const },
      },
      {
        ...trusted,
        rendererDataUrl: '/plugins/current/@acme/studio/summary.mjs?agnes_ui_source=1',
      },
    ]) {
      expect(
        selectCustomUiModule([invalid], { ...baseProps, expectedPackageId: '@acme/studio' }),
      ).toBeUndefined()
    }
  })

  it('marks disabled CustomUiHost iframes inert with tabIndex=-1 and drops agnes-ui-action messages', async () => {
    const settings = (window as unknown as { happyDOM: { settings: { disableIframePageLoading: boolean } } })
      .happyDOM.settings
    const prevIframe = settings.disableIframePageLoading
    settings.disableIframePageLoading = true

    const interactiveComponent: UiCustomComponent = {
      ...customComponent,
      actionIds: ['confirm'],
    }
    const interactiveSurface: UiSurface = {
      ...customSurface,
      components: [interactiveComponent],
      actions: [
        {
          id: 'confirm',
          label: 'Confirm',
          tool: 'acme_confirm',
          argsTemplate: {},
          paramsSchema: true,
        },
      ],
    }

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json({ source: 'export const renderers = {}' }))
    const onAction = vi.fn()
    const source: CustomUiModuleSource = {
      theme: fakeTheme(),
      list: async () => [moduleRow('@acme/studio')],
      subscribe: () => () => {},
    }

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () =>
        root.render(
          createElement(CustomUiHost, {
            component: interactiveComponent,
            surface: interactiveSurface,
            disabled: true,
            onAction,
            sessionId: 'session-nav',
            source,
            expectedPackageId: '@acme/studio',
          }),
        ),
      )
      const frame = host.querySelector('iframe')!
      expect(frame).not.toBeNull()
      expect(frame.hasAttribute('inert')).toBe(true)
      expect(frame.getAttribute('tabindex')).toBe('-1')
      expect(frame.tabIndex).toBe(-1)

      const postMessage = vi.fn()
      Object.defineProperty(frame, 'contentWindow', { value: { postMessage } })
      await act(async () => dispatchFrameMessage(frame, { type: 'agnes-ui-loaded' }))
      await act(async () => dispatchFrameMessage(frame, { type: 'agnes-ui-ready' }))
      await act(async () => dispatchFrameMessage(frame, { type: 'agnes-ui-action', id: 'confirm' }))
      expect(onAction).not.toHaveBeenCalled()
      expect(fetchSpy).toHaveBeenCalledOnce()

      await act(async () =>
        root.render(
          createElement(CustomUiHost, {
            component: interactiveComponent,
            surface: interactiveSurface,
            disabled: true,
            onAction,
            sessionId: 'session-nav',
            source,
            expectedPackageId: '@other/pkg',
          }),
        ),
      )
      expect(host.querySelector('iframe')).toBeNull()
      expect(host.textContent).toContain(declaration.fallback)
    } finally {
      await act(async () => root.unmount())
      settings.disableIframePageLoading = prevIframe
      host.remove()
    }
  })

  it('renders custom navigation cards in TurnViews with package verification and degrades cleanly without customModules', async () => {
    const settings = (window as unknown as { happyDOM: { settings: { disableIframePageLoading: boolean } } })
      .happyDOM.settings
    const prevIframe = settings.disableIframePageLoading
    settings.disableIframePageLoading = true

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json({ source: 'export const renderers = {}' }))
    const openRefSpy = vi.spyOn(homeNavigation, 'openRef')
    const locale = createDocumentLocaleSource({})
    const card = customCardFixture()
    const detachNav = attachNavigationCards(fakeNavigationStore([card], 'session-nav'), locale.source)
    const unregister = homeEntries.registerAdditive(
      '@acme/studio',
      {
        id: 'runs',
        icon: 'activity',
        titleKey: 'runs.title',
        order: 10,
        component: () => null,
      },
      { approvedAt: '2026-01-01T00:00:00.000Z', owner: '@acme/studio', index: 0 },
      () => {},
    )

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    let detachBinding: (() => void) | undefined
    try {
      await act(async () => root.render(createElement(TurnViews, { turn: completedTurn })))
      expect(host.querySelector('[data-testid="navigation-card-custom-nav-card"]')).not.toBeNull()
      expect(host.querySelector('iframe')).toBeNull()
      expect(host.querySelector('[data-testid="ui-custom-fallback-run-summary"]')?.textContent).toContain(
        declaration.fallback,
      )
      const fallbackTrigger = host.querySelector<HTMLButtonElement>(
        '[data-testid="navigation-card-trigger-custom-nav-card"]',
      )
      await act(async () => fallbackTrigger?.click())
      expect(openRefSpy).toHaveBeenCalledTimes(1)
      expect(openRefSpy).toHaveBeenCalledWith('@acme/studio#runs', { runId: 'run-7' })
      openRefSpy.mockClear()

      const list = vi.fn(async () => [moduleRow('@acme/studio')])
      const binding: UiPlacementBinding = {
        subscribe: () => () => {},
        getSnapshot: () => undefined,
        getVersion: () => 0,
        locale: locale.source,
        customModules: {
          theme: fakeTheme(),
          list,
          subscribe: () => () => {},
        },
        target: () => undefined,
        expand: vi.fn(),
        approval: vi.fn(),
      }
      await act(async () => {
        detachBinding = attachIntelligentBinding(binding)
        root.render(createElement(TurnViews, { turn: completedTurn }))
      })
      expect(list).toHaveBeenCalledWith('session-nav')
      expect(fetchSpy).toHaveBeenCalledOnce()
      const frame = host.querySelector('iframe')!
      expect(frame).not.toBeNull()
      expect(frame.hasAttribute('inert')).toBe(true)
      expect(frame.getAttribute('tabindex')).toBe('-1')
      const trigger = host.querySelector<HTMLButtonElement>(
        '[data-testid="navigation-card-trigger-custom-nav-card"]',
      )
      await act(async () => trigger?.click())
      expect(openRefSpy).toHaveBeenCalledTimes(1)
      expect(openRefSpy).toHaveBeenCalledWith('@acme/studio#runs', { runId: 'run-7' })
    } finally {
      await act(async () => root.unmount())
      detachBinding?.()
      unregister()
      detachNav()
      locale.dispose()
      settings.disableIframePageLoading = prevIframe
      host.remove()
    }
  })

  it('drops navigation cards with empty or malformed packageId before mounting TurnNavigationCardItem or CustomUiHost', async () => {
    const locale = createDocumentLocaleSource({})
    const malformedCards = [
      customCardFixture({ seq: 1, packageId: '' }),
      customCardFixture({ seq: 2, packageId: '../evil/pkg' }),
    ]
    const detachNav = attachNavigationCards(fakeNavigationStore(malformedCards, 'session-nav'), locale.source)
    const list = vi.fn(async () => [moduleRow('@acme/studio')])
    const detachBinding = attachIntelligentBinding({
      subscribe: () => () => {},
      getSnapshot: () => undefined,
      getVersion: () => 0,
      locale: locale.source,
      customModules: {
        theme: fakeTheme(),
        list,
        subscribe: () => () => {},
      },
      target: () => undefined,
      expand: vi.fn(),
      approval: vi.fn(),
    })
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => root.render(createElement(TurnViews, { turn: completedTurn })))
      expect(host.querySelector('[data-testid^="navigation-card-"]')).toBeNull()
      expect(host.querySelector('iframe')).toBeNull()
      expect(list).not.toHaveBeenCalled()
    } finally {
      await act(async () => root.unmount())
      detachBinding()
      detachNav()
      locale.dispose()
      host.remove()
    }
  })
})
