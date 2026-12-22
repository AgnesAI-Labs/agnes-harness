/** @vitest-environment happy-dom */

import { SETTINGS_ROUTE_EVENT } from '@agnes/web-ui'
import { settingsRoute } from '@agnes/web-units'
import { afterEach, expect, it, vi } from 'vitest'
import {
  applySettingsSectionRoute,
  clearSettingsLink,
  consumeSettingsLink,
  movedSettingsTarget,
  needsModelNotice,
  openMovedSettings,
  openMovedSettingsLink,
  rewriteMovedSettingsLink,
} from '../src/settings-redirects.js'

afterEach(() => history.replaceState(null, '', '/'))

it.each([
  ['plugins', '?page=plugins'],
  ['skills', '?page=plugins&tab=skills'],
  ['mcp', '?page=plugins&tab=mcp'],
  ['feedback', '?page=plugins&tab=review'],
  ['discover', '?page=plugins&tab=market'],
  ['examples', '?page=agents'],
  ['computer-use', '?page=plugins&tab=plugins.computer-use'],
  ['search', '?page=plugins&tab=plugins.search'],
  ['engines', '?page=plugins&tab=plugins.subagents'],
  ['subagents', '?page=plugins&tab=plugins.subagents'],
  ['schedules', '?page=automation&tab=schedules'],
  ['triggers', '?page=automation&tab=triggers'],
  ['refinement', '?page=rsi'],
])('opens the new home of an old settings link (%s)', (id, search) => {
  history.replaceState(null, '', `/?settings=${id}#settings-subsection-${id}`)
  expect(rewriteMovedSettingsLink()?.kind).toBe('page')
  expect(location.search).toBe(search)
  expect(location.hash).toBe('')
})

it('leaves links to pages the dialog still owns, and to sidebar targets, for the caller', () => {
  for (const id of [
    'model',
    'general',
    'security',
    'credentials',
    'models',
    'bundles',
    'diagnostics',
    'memory',
    'personalization',
    'execution',
    'custom-instructions',
    'background-jobs',
  ]) {
    history.replaceState(null, '', `/?settings=${id}#keep`)
    expect(rewriteMovedSettingsLink()).toBeUndefined()
    expect(location.search).toBe(`?settings=${id}`)
    expect(location.hash).toBe('#keep')
  }
  history.replaceState(null, '', '/?settings=history')
  expect(rewriteMovedSettingsLink()).toEqual({ kind: 'session-search' })
  expect(location.search).toBe('?settings=history')
  expect(movedSettingsTarget('archived')).toEqual({ kind: 'archived-sessions' })
  history.replaceState(null, '', '/?session=abc')
  expect(rewriteMovedSettingsLink()).toBeUndefined()
  expect(location.search).toBe('?session=abc')
})

it('opens the sidebar search or the archived list for an old history or archive link', () => {
  const actions = { searchSessions: vi.fn(), showArchived: vi.fn() }
  history.replaceState(null, '', '/?settings=history&session=abc')
  expect(openMovedSettingsLink('history', actions)).toBe(true)
  expect(actions.searchSessions).toHaveBeenCalledOnce()
  expect(location.search).toBe('?session=abc')
  history.replaceState(null, '', '/?settings=archived')
  expect(openMovedSettingsLink('archived', actions)).toBe(true)
  expect(actions.showArchived).toHaveBeenCalledOnce()
  expect(location.search).toBe('')
  // Pages and sections the dialog owns are not this function's to open.
  for (const id of ['plugins', 'security', 'nope']) expect(openMovedSettingsLink(id, actions)).toBe(false)
  expect(actions.searchSessions).toHaveBeenCalledOnce()
  expect(actions.showArchived).toHaveBeenCalledOnce()
})

it('opens a moved page by its target: a home page with its tab, the search, or the archived list', () => {
  const actions = { openPage: vi.fn(), searchSessions: vi.fn(), showArchived: vi.fn() }
  for (const id of ['search', 'schedules', 'examples', 'refinement', 'history', 'archived']) {
    const target = movedSettingsTarget(id)
    if (target) openMovedSettings(target, actions)
  }
  expect(actions.openPage.mock.calls).toEqual([
    ['plugins', 'plugins.search'],
    ['automation', 'schedules'],
    ['agents', undefined],
    ['rsi', undefined],
  ])
  expect(actions.searchSessions).toHaveBeenCalledOnce()
  expect(actions.showArchived).toHaveBeenCalledOnce()
})

it.each([
  ['execution', 'models', 'settings-subsection-session-loop'],
  ['auxiliary-models', 'model', 'auxiliary-models'],
  ['personalization', 'general', 'settings-subsection-personalization'],
  ['memory', 'general', 'settings-subsection-memory'],
  ['custom-instructions', 'general', 'settings-subsection-custom-instructions'],
])(
  'a built-in capability that left the plugins page opens its one settings place (%s)',
  (id, page, anchor) => {
    expect(movedSettingsTarget(id)).toBeUndefined()
    expect(settingsRoute(id)).toEqual({ id: page, anchor })
  },
)

it('drops the settings page from the address when the dialog closes', () => {
  history.replaceState(null, '', '/?session=s1&settings=general#settings-subsection-general-language')
  clearSettingsLink()
  expect(location.search).toBe('?session=s1')
  expect(location.hash).toBe('')
  const selection = { aghHomeSelection: { page: 'plugins' }, workspaceId: 'w1' }
  const route = '?session=s1&page=plugins&view=computer-use'
  history.replaceState({ ...selection, agnesHomePush: 1 }, '', `/${route}&settings=general#keep`)
  const previous = history.state
  clearSettingsLink()
  expect(`${location.search}${location.hash}`).toBe(`${route}#keep`)
  expect(history.state).toEqual(selection)
  expect(previous.agnesHomePush).toBe(1)
  history.replaceState(previous, '', '/?page=agents#keep')
  clearSettingsLink()
  expect(`${location.search}${location.hash}`).toBe('?page=agents#keep')
  expect(history.state).toEqual(previous)
})

it('points at settings only when accounts exist and no model is usable', () => {
  expect(needsModelNotice({ modelsRead: true, models: 0, accounts: 1 })).toBe(true)
  // A first run with no account is guided by the first-run flow, a configured one needs nothing,
  // and a failed model read reports its own error.
  expect(needsModelNotice({ modelsRead: true, models: 0, accounts: 0 })).toBe(false)
  expect(needsModelNotice({ modelsRead: true, models: 2, accounts: 1 })).toBe(false)
  expect(needsModelNotice({ modelsRead: false, models: 0, accounts: 1 })).toBe(false)
})

it('redirects legacy settings links and preserves their destination across startup reads', () => {
  history.replaceState(null, '', '/?session=s1&settings=context#settings-subsection-context')
  expect(consumeSettingsLink()).toEqual({ id: 'models', anchor: 'settings-subsection-context' })
  expect(new URL(location.href).searchParams.get('settings')).toBe('models')
  expect(location.hash).toBe('#settings-subsection-context')
  expect(consumeSettingsLink()).toEqual({ id: 'models', anchor: 'settings-subsection-context' })
  history.replaceState(null, '', '/?page=plugins&tab=skills&settings=security#launcher-token')
  expect(consumeSettingsLink()).toEqual({ id: 'security', anchor: '' })
  expect(`${location.search}${location.hash}`).toBe(
    '?page=plugins&tab=skills&settings=security#launcher-token',
  )
  history.replaceState(null, '', '/#settings-subsection-context')
  expect(consumeSettingsLink()).toEqual({ id: '', anchor: '' })
  expect(location.hash).toBe('')
})

it.each([
  ['bundles', 'diagnostics/bundles'],
  ['agent-fde', 'diagnostics/bundles'],
  ['additional-combinations', 'diagnostics/bundles'],
  ['bundles/bundles-effective', 'diagnostics/bundles/bundles-effective'],
  ['models/bundles', 'diagnostics/bundles'],
  ['diagnostics/bundles/bundles-effective', 'diagnostics/bundles/bundles-effective'],
  ['diagnostics/runtime-details/bundles', 'diagnostics/bundles'],
  ['diagnostics#settings-subsection-composition', 'diagnostics/bundles'],
  ['diagnostics/bundles#settings-subsection-composition', 'diagnostics/bundles'],
  ['diagnostics#settings-subsection-bundles', 'diagnostics/bundles'],
])('resolves the bundle bookmark %s to %s without adding a Back step', (bookmark, canonical) => {
  history.replaceState(null, '', `/?session=s1&settings=${bookmark}`)
  const entries = history.length
  expect(consumeSettingsLink()).toEqual({ id: 'diagnostics', anchor: '' })
  expect(`${location.search}${location.hash}`).toBe(`?session=s1&settings=${canonical}`)
  expect(consumeSettingsLink()).toEqual({ id: 'diagnostics', anchor: '' })
  expect(history.length).toBe(entries)
})

it.each(['background-jobs', 'diagnostics/background-jobs'])(
  'opens the Jobs bookmark %s under Diagnostics without adding a Back step',
  (bookmark) => {
    history.replaceState(null, '', `/?session=s1&settings=${bookmark}`)
    const entries = history.length
    expect(consumeSettingsLink()).toEqual({ id: 'diagnostics', anchor: '' })
    expect(location.search).toBe('?session=s1&settings=diagnostics/background-jobs')
    expect(history.length).toBe(entries)
  },
)

it('routes a requested Background Jobs section to Diagnostics and keeps the terminal aliases separate', () => {
  expect(settingsRoute('background-jobs')).toEqual({
    id: 'diagnostics',
    anchor: 'settings-subsection-background-jobs',
  })
  history.replaceState(null, '', '/?session=s1')
  expect(applySettingsSectionRoute('background-jobs')).toBe('diagnostics')
  expect(location.search).toBe('?session=s1&settings=diagnostics/background-jobs')
  for (const bookmark of ['jobs', 'terminal']) {
    history.replaceState(null, '', `/?session=s1&settings=${bookmark}`)
    expect(consumeSettingsLink()).toEqual({ id: 'jobs', anchor: '' })
    expect(settingsRoute(bookmark)).toEqual({ id: 'jobs', terminal: true })
  }
})

it('keeps a settings address readable across repeated startup reads', () => {
  history.replaceState(null, '', '/?session=s1&settings=diagnostics/otlp')
  expect(consumeSettingsLink()).toEqual({ id: 'diagnostics', anchor: '' })
  expect(consumeSettingsLink()).toEqual({ id: 'diagnostics', anchor: '' })
  expect(new URL(location.href).searchParams.get('settings')).toBe('diagnostics/otlp')
  history.replaceState(null, '', '/?session=s1&settings=voice')
  const routeEvents = vi.fn()
  window.addEventListener(SETTINGS_ROUTE_EVENT, routeEvents)
  try {
    expect(consumeSettingsLink()).toEqual({ id: 'model', anchor: 'voice-models' })
    expect(new URL(location.href).searchParams.get('settings')).toBe('model/voice-models')
    expect(routeEvents).toHaveBeenCalledOnce()
    history.replaceState(null, '', '/?session=s1&settings=media/video-models/video-account&account=v1')
    expect(consumeSettingsLink()).toEqual({ id: 'model', anchor: '' })
    expect(new URL(location.href).searchParams.get('settings')).toBe('model/video-models/video-account')
    expect(routeEvents).toHaveBeenCalledTimes(2)
    history.replaceState(null, '', '/?session=s1&settings=model/side-model&account=dec-1')
    expect(consumeSettingsLink()).toEqual({ id: 'model', anchor: '' })
    expect(new URL(location.href).searchParams.get('settings')).toBe('model/decision-models/side-model')
  } finally {
    window.removeEventListener(SETTINGS_ROUTE_EVENT, routeEvents)
  }
})
