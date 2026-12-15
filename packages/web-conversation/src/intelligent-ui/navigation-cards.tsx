import { NAVIGATION_CARD_PAGE_ID_PATTERN, parseNavigationCardPayload, type UITurn } from '@agnes/protocol'
import {
  type HomeEntry,
  homeEntries,
  homeNavigation,
  type NavigationCardsSnapshot,
  type NavigationCardsStore,
} from '@agnes/web-client'
import { NavigationDetailCard, UiLocaleProvider, type UiLocaleSource } from '@agnes/web-ui'
import { useSyncExternalStore } from 'react'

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

/** Real-time host check: only currently authorized additive pages owned by `packageId` can open. */
export function resolveNavigationTarget(packageId: string, pageId: string): ResolvedNavigationTarget {
  if (
    packageId.length < 1 ||
    packageId.length > MAX_PACKAGE_ID_LENGTH ||
    !PACKAGE_ID_PATTERN.test(packageId) ||
    !NAVIGATION_CARD_PAGE_ID_PATTERN.test(pageId)
  )
    return { ok: false }
  const ref = `${packageId}#${pageId}`
  const entry = homeEntries.resolve(ref)
  if (!entry || !homeEntries.isAdditive(entry)) return { ok: false }
  return { ok: true, ref, entry }
}

export function TurnNavigationCards({
  turn,
  locale,
}: {
  turn: Pick<UITurn, 'id' | 'status'>
  locale?: UiLocaleSource | undefined
}) {
  const { snapshot, locale: boundLocale } = useNavigationCards()
  // Live subscription so plugin disable/revoke updates card disabled state immediately.
  useSyncExternalStore(homeEntries.subscribe, homeEntries.getSnapshot)
  if (turn.status !== 'completed') return null
  const cards = snapshot.byTurn.get(turn.id)
  if (!cards?.length) return null
  const validCards = cards.filter(
    (card) => parseNavigationCardPayload({ surface: card.surface, navigation: card.navigation }).ok,
  )
  if (!validCards.length) return null
  const resolvedLocale = locale ?? boundLocale
  const content = validCards.map((card) => {
    const resolved = resolveNavigationTarget(card.packageId, card.navigation.pageId)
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
        key={`${card.packageId}:${card.surface.id}:${card.seq}`}
        surface={card.surface}
        navigationLabel={card.navigation.label}
        disabled={!resolved.ok}
        onOpen={onOpen}
      />
    )
  })
  return resolvedLocale ? <UiLocaleProvider source={resolvedLocale}>{content}</UiLocaleProvider> : content
}
