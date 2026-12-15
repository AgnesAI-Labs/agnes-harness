import { type KeyboardEvent, type ReactNode, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { fallbackT, type Translate } from '../locales/index.js'
import { contextBudgetLabel } from '../model-settings.js'
import { getOverlayContainer } from '../overlay-policy.js'
import { SettingsInput } from '../settings-layout.js'
import { Icon } from '../ui/icon.js'
import { groupModels, type ModelOption } from './catalog.js'
import { trackModelMenu } from './position.js'

type ModelSelectProps<T extends ModelOption> = {
  anchor: HTMLElement
  label: string
  options: readonly T[]
  isSelected(option: T): boolean
  onSelect(option: T): void
  close(restoreFocus: boolean): void
  openingKey?: string | undefined
  busy?: boolean
  t?: Translate
  /** Only the composer has settings pages. Keep the catalog mounted when navigating back. */
  session?: {
    help: boolean
    footer: ReactNode
    detail: boolean
    back(): void
  }
  children?: ReactNode
}

function displayName(option: ModelOption) {
  const name = option.name?.trim() || option.id
  const prefix = option.label && `${option.label}/`
  return prefix && name.startsWith(prefix) && name.length > prefix.length ? name.slice(prefix.length) : name
}

function modelTitle(option: ModelOption) {
  const name = option.name?.trim() || option.id
  return option.id && !name.includes(option.id) ? `${name}\n${option.id}` : name
}

export function ModelSelect<T extends ModelOption>({
  anchor,
  label,
  options,
  isSelected,
  onSelect,
  close,
  openingKey,
  busy = false,
  t = fallbackT,
  session,
  children,
}: ModelSelectProps<T>) {
  const menu = useRef<HTMLElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const listbox = useRef<HTMLDivElement>(null)
  const searchable = options.length > 7
  const initialText = openingKey?.length === 1 ? openingKey : ''
  const [query, setQuery] = useState(searchable ? initialText : '')
  const typed = useRef({ text: initialText, at: Date.now() })
  const groups = groupModels(options, query, session ? t('settings.modelPicker.configuredAccount') : '')
  const visible = groups.flatMap((group) => group.entries.map((entry) => entry.option))
  const enabled = visible.flatMap((option, i) => (option.disabled ? [] : [i]))
  const prefixMatch = (text: string) =>
    visible.findIndex(
      (option) =>
        !option.disabled && displayName(option).toLocaleLowerCase().startsWith(text.toLocaleLowerCase()),
    )
  const [active, setActive] = useState(() => {
    if (openingKey === 'ArrowUp' || openingKey === 'End') return enabled.at(-1) ?? -1
    if (openingKey === 'Home' || query) return 0
    return initialText ? prefixMatch(initialText) : visible.findIndex(isSelected)
  })
  const activeIndex = enabled.includes(active) ? active : (enabled[0] ?? -1)
  const listId = session ? 'model-listbox' : `${anchor.id.replace(/-trigger$/, '')}-listbox`
  const optionId = (index: number) => `${session ? 'model-picker-option' : listId}-${index}`
  const activeId = activeIndex >= 0 ? optionId(activeIndex) : undefined
  const showGroups =
    new Set(options.map((option) => option.route)).size > 1 ||
    options.some((option) => displayName(option) !== (option.name?.trim() || option.id))
  const composer = !!session
  const container = getOverlayContainer(anchor, anchor.ownerDocument)

  useLayoutEffect(() => {
    const el = menu.current
    if (!el) return
    // Top-layer placement escapes scroll clipping while keeping the menu inside its owning dialog.
    if (typeof el.showPopover === 'function') {
      el.setAttribute('popover', 'manual')
      el.showPopover()
    }
    const stop = trackModelMenu(anchor, el, composer)
    ;(search.current ?? listbox.current)?.focus({ preventScroll: true })
    return stop
  }, [anchor, composer])
  useLayoutEffect(() => {
    const doc = anchor.ownerDocument
    function outside(event: Event) {
      const path = event.composedPath()
      if (!busy && !path.includes(anchor) && menu.current && !path.includes(menu.current)) close(false)
    }
    function onScroll(event: Event) {
      // Only scrolling the field's ancestors dismisses it. List navigation and sibling panes are local.
      const target = event.target
      if (!busy && (target === doc || (target instanceof Element && target.contains(anchor)))) close(false)
    }
    doc.addEventListener('pointerdown', outside, true)
    if (!composer) doc.addEventListener('scroll', onScroll, true)
    return () => {
      doc.removeEventListener('pointerdown', outside, true)
      doc.removeEventListener('scroll', onScroll, true)
    }
  }, [anchor, busy, close, composer])
  useLayoutEffect(() => {
    const list = listbox.current
    if (!list || !activeId) return
    const reveal = () => {
      const item = list.ownerDocument.getElementById(activeId)
      if (!item) return
      const bounds = list.getBoundingClientRect()
      const row = item.getBoundingClientRect()
      // When moving up across accounts, reserve space for the incoming sticky header.
      const header = item.parentElement?.querySelector<HTMLElement>('.model-picker-group-header')
      const top = bounds.top + (header?.offsetHeight ?? 0)
      if (row.top < top) list.scrollTop += row.top - top
      else if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom
    }
    reveal()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(reveal)
    observer.observe(list)
    return () => observer.disconnect()
  }, [activeId])

  function select(option: T | undefined) {
    if (!busy && option && !option.disabled) onSelect(option)
  }
  function listKeys(event: KeyboardEvent<HTMLElement>, fromSearch: boolean) {
    if (event.nativeEvent.isComposing) return
    const move = (i: number) => {
      event.preventDefault()
      const next = enabled[(i + enabled.length) % enabled.length]
      if (next !== undefined) setActive(next)
    }
    const at = enabled.indexOf(activeIndex)
    if (event.key === 'ArrowDown') move(at + 1)
    else if (event.key === 'ArrowUp') move(at - 1)
    else if (event.key === 'Home' && !fromSearch) move(0)
    else if (event.key === 'End' && !fromSearch) move(enabled.length - 1)
    else if (event.key === 'Enter' || (event.key === ' ' && !fromSearch)) {
      event.preventDefault()
      select(visible[activeIndex])
    } else if (!fromSearch && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const now = Date.now()
      const text = (now - typed.current.at > 700 ? '' : typed.current.text) + event.key
      typed.current = { text, at: now }
      const next = prefixMatch(text)
      if (next >= 0) setActive(next)
    }
  }
  return createPortal(
    <section
      ref={menu}
      role="dialog"
      aria-label={label}
      id={session ? 'model-picker-popover' : `${anchor.id}-popup`}
      className="model-picker model-picker-surface agh-popover"
      data-field={!composer || undefined}
      data-detail={session?.detail}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing) return
        if (
          event.key === 'Escape' ||
          (session?.detail && event.key === 'ArrowLeft' && !(event.target instanceof HTMLInputElement))
        ) {
          event.preventDefault()
          event.stopPropagation()
          if (session?.detail) session.back()
          else if (!busy) close(true)
        } else if (!session && event.key === 'Tab') {
          close(true)
        }
      }}
    >
      <div className="model-picker-body" hidden={session?.detail}>
        {searchable ? (
          <div className="model-picker-search agh-search-bar-field">
            <Icon name="search" />
            <SettingsInput
              ref={search}
              type="search"
              role="combobox"
              autoComplete="off"
              spellCheck={false}
              value={query}
              placeholder={t('settings.modelPicker.search')}
              aria-label={t('settings.modelPicker.searchAria')}
              aria-expanded={true}
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={activeId}
              onChange={(event) => {
                if (listbox.current) listbox.current.scrollTop = 0
                setQuery(event.currentTarget.value)
                setActive(0)
              }}
              onKeyDown={(event) => listKeys(event, true)}
            />
          </div>
        ) : null}
        {!session?.help ? null : (
          <p className="model-picker-help" data-model-picker-help="">
            {t('settings.modelPicker.help')}
          </p>
        )}
        <div
          ref={listbox}
          id={listId}
          className="model-picker-list"
          role="listbox"
          tabIndex={-1}
          aria-label={session ? t('settings.modelPicker.listAria') : label}
          aria-busy={busy}
          aria-activedescendant={activeId}
          onKeyDown={(event) => listKeys(event, false)}
        >
          {groups.map((group) => (
            <div
              key={group.key}
              role="group"
              aria-label={group.label || label}
              className="model-picker-group"
            >
              {!group.label || (session && !showGroups) ? null : (
                <div className="model-picker-group-header" aria-hidden="true" title={group.label}>
                  <span className="model-picker-group-title">{group.label}</span>
                  <span className="model-picker-group-count">{group.entries.length}</span>
                </div>
              )}
              {group.entries.map(({ option, index }) => {
                const selected = isSelected(option)
                return (
                  // biome-ignore lint/a11y/useKeyWithClickEvents: the listbox owns the keyboard through aria-activedescendant.
                  <div
                    id={optionId(index)}
                    key={option.value ?? option.id}
                    className="model-picker-option"
                    role="option"
                    tabIndex={-1}
                    aria-selected={selected}
                    aria-disabled={busy || !!option.disabled}
                    title={modelTitle(option)}
                    data-active={index === activeIndex}
                    onMouseMove={() => !option.disabled && setActive(index)}
                    onClick={() => select(option)}
                  >
                    <span className="model-picker-model" translate="no">
                      {displayName(option)}
                    </span>
                    <span className="model-picker-capacity">
                      {option.contextWindow ? contextBudgetLabel(option.contextWindow) : ''}
                    </span>
                    <span className="model-picker-check">{selected ? <Icon name="check" /> : null}</span>
                  </div>
                )
              })}
            </div>
          ))}
        </div>
        {visible.length ? null : (
          <p className="model-picker-empty" role="status">
            {t('settings.modelPicker.noMatch', { query: query.trim() })}
          </p>
        )}
        {session?.footer}
      </div>
      {children}
    </section>,
    container,
  )
}
