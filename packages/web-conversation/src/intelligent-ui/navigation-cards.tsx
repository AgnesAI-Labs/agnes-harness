import {
  NAVIGATION_CARD_PAGE_ID_PATTERN,
  parseNavigationCardProjection,
  type SessionNavigationCard,
  type UITurn,
} from '@agnes/protocol'
import {
  type HomeEntry,
  homeEntries,
  homeNavigation,
  type NavigationCardsSnapshot,
  type NavigationCardsStore,
} from '@agnes/web-client'
import {
  type CustomUiRenderProps,
  NavigationDetailCard,
  UiLocaleProvider,
  type UiLocaleSource,
} from '@agnes/web-ui'
import { useCallback, useSyncExternalStore } from 'react'
import { CustomUiHost, type CustomUiModuleSource } from './custom-host.js'

const PACKAGE_ID_PATTERN =
  /^(?:@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?)$/
const MAX_PACKAGE_ID_LENGTH = 256

const EMPTY_SNAPSHOT: NavigationCardsSnapshot = Object.freeze({
  cards: Object.freeze([]),
  byTurn: new Map(),
  loading: false,
  supported: undefined,
})

let activeStore: NavigationCardsStore | undefined
let activeLocale: UiLocaleSource | undefined
const listeners = new Set<() => void>()
const notify = () => {
  for (const listener of listeners) listener()
}
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
const getSnapshot = (): NavigationCardsSnapshot => activeStore?.getSnapshot() ?? EMPTY_SNAPSHOT

export function attachNavigationCards(store: NavigationCardsStore, locale?: UiLocaleSource): () => void {
  activeStore = store
  activeLocale = locale
  const stop = store.subscribe(notify)
  notify()
  return () => {
    stop()
    if (activeStore === store) {
      activeStore = undefined
      activeLocale = undefined
    }
    notify()
  }
}

export function useNavigationCards(): {
  snapshot: NavigationCardsSnapshot
  locale: UiLocaleSource | undefined
} {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot)
  return { snapshot, locale: activeLocale }
}

export type ResolvedNavigationTarget =
  | { readonly ok: true; readonly ref: string; readonly entry: HomeEntry }
  | { readonly ok: false }

function isValidPackageId(packageId: string): boolean {
  return (
    packageId.length >= 1 && packageId.length <= MAX_PACKAGE_ID_LENGTH && PACKAGE_ID_PATTERN.test(packageId)
  )
}

export function resolveNavigationTarget(packageId: string, pageId: string): ResolvedNavigationTarget {
  if (!isValidPackageId(packageId) || !NAVIGATION_CARD_PAGE_ID_PATTERN.test(pageId)) return { ok: false }
  const ref = `${packageId}#${pageId}`
  const entry = homeEntries.resolve(ref)
  if (!entry || !homeEntries.isAdditive(entry)) return { ok: false }
  return { ok: true, ref, entry }
}

function useHomeEntriesVersion(): number {
  return useSyncExternalStore(homeEntries.subscribe, homeEntries.getSnapshot)
}

function TurnNavigationCardItem({
  card,
  resolved,
  sessionId,
  customModules,
}: {
  card: SessionNavigationCard
  resolved: ResolvedNavigationTarget
  sessionId: string | undefined
  customModules: CustomUiModuleSource | undefined
}) {
  const component = card.surface.components[0]
  const isCustom = Boolean(component && 'fallback' in component)
  const renderCustom = useCallback(
    (props: CustomUiRenderProps) =>
      sessionId && customModules ? (
        <CustomUiHost
          {...props}
          sessionId={sessionId}
          source={customModules}
          expectedPackageId={card.packageId}
        />
      ) : null,
    [card.packageId, customModules, sessionId],
  )
  const onOpen = () => {
    const currentTarget = resolveNavigationTarget(card.packageId, card.navigation.pageId)
    if (!currentTarget.ok) return
    homeNavigation.openRef(
      currentTarget.ref,
      card.navigation.selection === undefined ? undefined : structuredClone(card.navigation.selection),
    )
  }
  return (
    <NavigationDetailCard
      surface={card.surface}
      navigationLabel={card.navigation.label}
      disabled={!resolved.ok}
      onOpen={onOpen}
      {...(isCustom && sessionId && customModules ? { renderCustom } : {})}
    />
  )
}

export function TurnNavigationCards({
  turn,
  locale,
  sessionId,
  customModules,
}: {
  turn: Pick<UITurn, 'id' | 'status'>
  locale?: UiLocaleSource | undefined
  sessionId?: string | undefined
  customModules?: CustomUiModuleSource | undefined
}) {
  const { snapshot, locale: boundLocale } = useNavigationCards()
  useHomeEntriesVersion()
  if (turn.status !== 'completed') return null
  const cards = snapshot.byTurn.get(turn.id)
  if (!cards?.length) return null
  const validCards = cards.filter(
    (card) =>
      isValidPackageId(card.packageId) &&
      parseNavigationCardProjection({ surface: card.surface, navigation: card.navigation }).ok,
  )
  if (!validCards.length) return null
  const resolvedLocale = locale ?? boundLocale
  const resolvedSessionId = sessionId ?? snapshot.sessionId
  const content = validCards.map((card) => {
    const resolved = resolveNavigationTarget(card.packageId, card.navigation.pageId)
    return (
      <TurnNavigationCardItem
        key={`${card.packageId}:${card.surface.id}:${card.seq}`}
        card={card}
        resolved={resolved}
        sessionId={resolvedSessionId}
        customModules={customModules}
      />
    )
  })
  return resolvedLocale ? <UiLocaleProvider source={resolvedLocale}>{content}</UiLocaleProvider> : content
}
