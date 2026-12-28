import { Button, IconButton } from '@agnes/web-ui'
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { frontendBackendIdentity } from '../../remote-frontend.js'
import type { PluginView } from './admin-view.js'

type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string
type Preferences = { pins: string[]; folded: boolean }
type Change = { key: string; name: string; before: Preferences }

export function marketStorageKey(context: PluginView['state']['context']) {
  if (!context?.profile || !(context.authScope || context.clientId)) return undefined
  return (
    'agnes.market.pins.v1:' +
    JSON.stringify([frontendBackendIdentity(), context.profile, context.authScope ?? context.clientId])
  )
}

function load(key: string | undefined): Preferences {
  try {
    const value = key && JSON.parse(localStorage.getItem(key) ?? 'null')
    if (Array.isArray(value?.pins)) {
      const pins = new Set<string>(value.pins.filter((id: unknown) => typeof id === 'string'))
      return { pins: [...pins], folded: value.folded === true }
    }
  } catch {
    // Storage may be disabled or contain a damaged preference.
  }
  return { pins: [], folded: false }
}

export type PinControl = {
  id: string
  pinned: boolean
  toggle(id: string, name: string): void
}

export function MarketPin({ pin, name, t }: { pin: PinControl; name: string; t: Text }) {
  return (
    <span className="market-pin-slot">
      <IconButton
        name="pin"
        iconSize={16}
        className="market-pin"
        label={t(pin.pinned ? 'market.unpin' : 'market.pin', { name })}
        data-market-pin={pin.id}
        aria-pressed={pin.pinned}
        onClick={() => pin.toggle(pin.id, name)}
      />
    </span>
  )
}

/** Owned by a keyed market view. Never reconcile stored IDs against a partial or filtered page. */
export function useMarketPins(storageKey: string | undefined, filterKey: string | undefined, t: Text) {
  const [preferences, setPreferences] = useState(() => load(storageKey))
  const [change, setChange] = useState<Change>()
  const memoryOnly = useRef(false)
  useLayoutEffect(() => {
    if (!storageKey) return
    const sync = (event: StorageEvent) => {
      if (event.key !== storageKey && event.key !== null) return
      if (event.storageArea && event.storageArea !== window.localStorage) return
      memoryOnly.current = false
      setPreferences(load(storageKey))
      setChange(undefined)
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [storageKey])
  // A different tab can commit before its storage event is delivered here.
  const latest = useCallback(
    () => (storageKey && !memoryOnly.current ? load(storageKey) : preferences),
    [storageKey, preferences],
  )
  // Filters temporarily reveal matches. Allow folding them without changing the saved preference.
  const [foldedFilter, setFoldedFilter] = useState<string>()
  if (foldedFilter && foldedFilter !== filterKey) setFoldedFilter(undefined)
  const focus = useRef<string>()
  const results = useRef<HTMLDivElement>(null)
  const { pins, folded } = preferences
  const focusPin = (id: string) => {
    const button = Array.from(
      results.current?.querySelectorAll<HTMLButtonElement>('[data-market-pin]') ?? [],
    ).find((node) => node.dataset.marketPin === id && !node.closest('[hidden]'))
    // A removed pin can fall beyond the current batch or no longer match the filters.
    const target = button ?? results.current?.querySelector<HTMLButtonElement>('.market-updates')
    target?.focus()
  }
  useLayoutEffect(() => {
    if (focus.current) focusPin(focus.current)
    focus.current = undefined
  })

  const save = useCallback(
    (next: Preferences) => {
      setPreferences(next)
      try {
        if (storageKey) localStorage.setItem(storageKey, JSON.stringify(next))
      } catch {
        // Do not discard in-memory pins if storage can be read but writes fail.
        memoryOnly.current = true
      }
    },
    [storageKey],
  )

  const toggle = useCallback(
    (key: string, name: string, restore = true) => {
      if (restore) focus.current = key
      setFoldedFilter(undefined)
      const before = latest()
      setChange({ key, name, before })
      save({
        pins: pins.includes(key)
          ? before.pins.filter((id) => id !== key)
          : [key, ...before.pins.filter((id) => id !== key)],
        folded: false,
      })
    },
    [pins, latest, save],
  )

  return {
    results,
    pins,
    toggle,
    focusPin,
    toggleInDrawer: (id: string, name: string) => toggle(id, name, false),
    collapsed: filterKey ? foldedFilter === filterKey : folded,
    toggleFold: () => {
      if (filterKey) setFoldedFilter(foldedFilter ? undefined : filterKey)
      else {
        save({ ...latest(), folded: !folded })
        // Undo just the pin operation, preserving any subsequent explicit fold.
        if (change) setChange({ ...change, before: { ...change.before, folded: !folded } })
      }
    },
    feedback: change && (
      <div className="market-pin-feedback" role="status">
        <span>
          {t(pins.includes(change.key) ? 'market.pinned' : 'market.unpinned', { name: change.name })}
        </span>
        <Button
          appearance="link"
          size="small"
          data-testid="market-undo"
          onClick={() => {
            focus.current = change.key
            const current = latest()
            if (current.pins.length === pins.length && current.pins.every((id, i) => id === pins[i]))
              save(change.before)
            else setPreferences(current)
            setChange(undefined)
          }}
        >
          {t('market.undo')}
        </Button>
        <IconButton name="x" label={t('market.dismiss')} onClick={() => setChange(undefined)} />
      </div>
    ),
  }
}
