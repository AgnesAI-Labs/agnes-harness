import type { UINode, UITurn } from '@agnes/protocol'
import {
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import { useDocumentLanguage } from '../document-language.js'
import type { Translate } from '../locales/index.js'
import { Button } from '../ui/button.js'
import { TURN_STATUS_KEYS } from './messages/turn.js'
import {
  currentTurn,
  nearestTick,
  RAIL_MIN_GUTTER,
  railHidden,
  TICK,
  type TurnNavEntry,
  tickGap,
  tickWidth,
  toggleBookmark,
  turnLocator,
  turnNavEntries,
} from './turn-nav-model.js'

export interface TurnNavProps {
  t: Translate
  nodes: readonly UINode[]
  turns?: readonly UITurn[] | undefined
  /** The scrolling transcript. The rail is drawn over its non-scrolling parent, left of the messages. */
  viewport: HTMLElement | null
  /** Saved bookmarks (entry ids). Undefined when the host cannot save them: no bookmark control. */
  bookmarks?: readonly string[] | undefined
  /** Save the whole list; a rejection puts the previous list back. */
  onBookmarksChange?: ((next: readonly string[]) => Promise<unknown>) | undefined
  /** Older prompts exist before the loaded window; ⌥↑ on the first loaded prompt loads them. */
  hasEarlier?: boolean | undefined
  loadEarlier?: (() => void) | undefined
}

/** How long the reader's bubble stays highlighted after a jump, and the card's hide delay. */
export const TURN_NAV_FLASH_MS = 1200
const HIDE_DELAY_MS = 160

const reducedMotion = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

const editable = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) ||
    target.closest('[role="dialog"],[role="menu"],[role="listbox"],[contenteditable="true"]') !== null)

function anchorOf(viewport: HTMLElement, entry: TurnNavEntry): HTMLElement | null {
  return viewport.querySelector<HTMLElement>(
    `[${entry.anchor.attribute}="${CSS.escape(entry.anchor.value)}"]`,
  )
}

const MESSAGES = '[data-agnes-conversation-messages]'
const ROWS = '[data-turn-id], [data-node-id]'

type Anchor = TurnNavEntry['anchor']

function promptElements(rows: NodeListOf<HTMLElement>, anchors: readonly Anchor[]) {
  const turns = new Map<string, HTMLElement>()
  const nodes = new Map<string, HTMLElement>()
  for (const row of rows) {
    const { turnId, nodeId } = row.dataset
    if (turnId !== undefined && !turns.has(turnId)) turns.set(turnId, row)
    if (nodeId !== undefined && !nodes.has(nodeId)) nodes.set(nodeId, row)
  }
  return anchors.map(({ attribute, value }) => (attribute === 'data-turn-id' ? turns : nodes).get(value))
}

function promptTops(prompts: readonly (HTMLElement | undefined)[], origin: number) {
  return prompts.map((element) => (element ? element.getBoundingClientRect().top - origin : Infinity))
}

function affectsLayout(record: MutationRecord, viewport: HTMLElement, messages: HTMLElement | null) {
  const { target, attributeName } = record
  if (attributeName) {
    // The host temporarily overrides scrollBehavior on each jump while following the stream.
    if (target === viewport && attributeName === 'style') return false
    return attributeName.startsWith('data-') || target.contains(messages)
  }
  if (target !== messages && target.contains(messages)) return true
  const selector = `${ROWS}, ${MESSAGES}`
  return [...record.addedNodes, ...record.removedNodes].some(
    (node) => node instanceof Element && (node.matches(selector) || node.querySelector(selector)),
  )
}

function timeLabel(iso: string | undefined, language: string): string {
  const at = iso ? new Date(iso) : undefined
  if (!at || Number.isNaN(at.getTime())) return ''
  const today = new Date().toDateString() === at.toDateString()
  return new Intl.DateTimeFormat(language || undefined, {
    ...(today ? {} : { month: 'numeric', day: 'numeric' }),
    hour: '2-digit',
    minute: '2-digit',
  }).format(at)
}

const BOOKMARK_PATH =
  'M17 3a2 2 0 0 1 2 2v15a1 1 0 0 1-1.496.868l-4.512-2.578a2 2 0 0 0-1.984 0l-4.512 2.578A1 1 0 0 1 5 20V5a2 2 0 0 1 2-2z'

/** Bring a prompt into view and highlight the reader's bubble briefly. */
export function scrollToTurn(viewport: HTMLElement, entry: TurnNavEntry): boolean {
  const target = anchorOf(viewport, entry)
  if (!target) return false
  const top = Math.max(
    0,
    viewport.scrollTop + target.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 16,
  )
  const still = reducedMotion()
  const distance = top - viewport.scrollTop
  // A long way off, gliding the whole distance takes seconds: arrive within a screen at once and
  // glide only the last stretch, so the reader still sees which way the conversation moved.
  if (!still && Math.abs(distance) > viewport.clientHeight * 1.5) {
    const behavior = viewport.style.scrollBehavior
    viewport.style.scrollBehavior = 'auto'
    viewport.scrollTop = top - Math.sign(distance) * viewport.clientHeight
    viewport.style.scrollBehavior = behavior
  }
  viewport.scrollTo({ top, behavior: still ? 'auto' : 'smooth' })
  target.setAttribute('data-turn-nav-flash', 'true')
  setTimeout(() => target.removeAttribute('data-turn-nav-flash'), TURN_NAV_FLASH_MS)
  return true
}

function useTurnLayout(viewport: HTMLElement | null, entries: readonly TurnNavEntry[]) {
  const [current, setCurrent] = useState(0)
  const [layout, setLayout] = useState({ hidden: true, paneHeight: 0 })
  const syncEntries = useRef<(next: readonly TurnNavEntry[]) => void>()
  useLayoutEffect(() => {
    if (!viewport) return
    let anchors: Anchor[] | undefined
    let messages: HTMLElement | null = null
    let observed = new Set<Element>()
    const tail = new Set<Element>()
    let elements: (HTMLElement | undefined)[] | undefined
    let locate: ReturnType<typeof turnLocator> | undefined
    let frame: number | undefined
    let dirty = true
    let width = 0
    let gutter = 0

    const follow = () => {
      if (locate) setCurrent(locate(viewport.scrollTop, viewport.clientHeight))
    }
    const schedule = () => {
      if (frame !== undefined) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        if (dirty || !resize) refresh()
        else follow()
      })
    }
    const bind = (visible: boolean, prompts: Anchor[]) => {
      const next = new Set<Element>([viewport])
      if (messages) next.add(messages)
      tail.clear()
      if (visible) {
        const rows = viewport.querySelectorAll<HTMLElement>(ROWS)
        elements = promptElements(rows, prompts)
        const targets = new Set(elements)
        // A reply may be a sibling of its prompt inside a shared row wrapper.
        for (const row of rows) {
          if (targets.has(row)) tail.clear()
          for (
            let part: Element | null = row;
            part && part !== messages && part !== viewport;
            part = part.parentElement
          ) {
            next.add(part)
            tail.add(part)
          }
        }
        for (
          let parent: Element | null = messages;
          parent && parent !== viewport;
          parent = parent.parentElement
        ) {
          for (let sibling = parent.previousElementSibling; sibling; sibling = sibling.previousElementSibling)
            next.add(sibling)
        }
        if (!locate) viewport.addEventListener('scroll', schedule, { passive: true })
      } else {
        if (locate) viewport.removeEventListener('scroll', schedule)
        elements = undefined
        locate = undefined
      }
      for (const element of observed) if (!next.has(element)) resize?.unobserve(element)
      for (const element of next) if (!observed.has(element)) resize?.observe(element)
      observed = next
    }
    const refresh = () => {
      if (!anchors) return
      if (dirty) messages = viewport.querySelector<HTMLElement>(MESSAGES)
      const pane = viewport.getBoundingClientRect()
      const box = messages?.getBoundingClientRect()
      width = box?.width ?? 0
      gutter = box ? box.left - pane.left : RAIL_MIN_GUTTER
      const paneHeight = viewport.clientHeight
      const hidden =
        !viewport.getClientRects().length ||
        railHidden({ count: anchors.length, viewportWidth: window.innerWidth, gutter })
      setLayout((previous) =>
        previous.hidden === hidden && previous.paneHeight === paneHeight ? previous : { hidden, paneHeight },
      )
      if (dirty || hidden !== (elements === undefined)) bind(!hidden, anchors)
      dirty = false
      if (elements) {
        locate = turnLocator(promptTops(elements, pane.top - viewport.scrollTop))
        follow()
      }
    }
    const resize =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver((changes) => {
            // Growth at or after the last prompt also resizes its wrappers, but moves no prompts.
            if (
              !dirty &&
              changes.some(({ target }) => tail.has(target)) &&
              changes.every(({ target }) => target === messages || tail.has(target))
            ) {
              const box = messages?.getBoundingClientRect()
              if (
                !box ||
                (box.width === width && box.left - viewport.getBoundingClientRect().left === gutter)
              )
                return
            }
            refresh()
          })
        : undefined
    const mutations = new MutationObserver((records) => {
      if (!records.some((record) => affectsLayout(record, viewport, messages))) return
      dirty = true
      schedule()
    })
    mutations.observe(viewport, {
      subtree: true,
      childList: true,
      attributeFilter: [
        'data-turn-id',
        'data-node-id',
        'data-agnes-conversation-messages',
        'class',
        'style',
        'hidden',
      ],
    })
    syncEntries.current = (next) => {
      if (
        next.length === anchors?.length &&
        next.every(({ anchor }, index) => {
          const previous = anchors?.[index]
          return previous?.attribute === anchor.attribute && previous.value === anchor.value
        })
      )
        return
      anchors = next.map(({ anchor }) => anchor)
      dirty = true
      refresh()
    }
    window.addEventListener('resize', refresh)
    return () => {
      syncEntries.current = undefined
      mutations.disconnect()
      resize?.disconnect()
      window.removeEventListener('resize', refresh)
      viewport.removeEventListener('scroll', schedule)
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [viewport])
  useLayoutEffect(() => {
    if (viewport) syncEntries.current?.(entries)
  }, [viewport, entries])
  return { current, setCurrent, layout }
}

/**
 * The prompt navigator: one tick per prompt along the conversation's left edge. Ticks near the
 * pointer lengthen, the hovered one shows a preview card, a click scrolls to that prompt. ⌥↑ / ⌥↓
 * move between prompts even when the rail itself has no room to show.
 */
export function TurnNav({
  t,
  nodes,
  turns,
  viewport,
  bookmarks,
  onBookmarksChange,
  hasEarlier,
  loadEarlier,
}: TurnNavProps) {
  const language = useDocumentLanguage()
  const entries = useMemo(() => turnNavEntries(nodes, turns), [nodes, turns])
  const { current, setCurrent, layout } = useTurnLayout(viewport, entries)
  const [hover, setHover] = useState<number | undefined>(undefined)
  const [pointer, setPointer] = useState<number | undefined>(undefined)
  const [focusWithin, setFocusWithin] = useState(false)
  const [focusIndex, setFocusIndex] = useState<number | undefined>(undefined)
  // The newest unsaved list and the change that made it. It stays until that change settles: an
  // earlier change's response never replaces it, and only its own failure rolls it back.
  const [optimistic, setOptimistic] = useState<{ version: number; list: readonly string[] } | undefined>(
    undefined,
  )
  const changeVersion = useRef(0)
  const [failed, setFailed] = useState(false)
  const [cardTop, setCardTop] = useState(0)
  const rail = useRef<HTMLElement>(null)
  const card = useRef<HTMLDivElement>(null)
  const ticks = useRef<(HTMLElement | null)[]>([])
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const marks = optimistic?.list ?? bookmarks
  const host = viewport?.parentElement ?? null
  const count = entries.length
  const gap = tickGap(count, layout.paneHeight)
  const pitch = gap + TICK.line

  const go = useCallback(
    (index: number) => {
      const entry = entries[index]
      if (!viewport || !entry) return
      if (scrollToTurn(viewport, entry)) setCurrent(index)
    },
    [viewport, entries, setCurrent],
  )

  // ⌥↑ / ⌥↓: previous / next prompt. ⌥↑ inside a long answer first returns to its own prompt.
  const handleKey = useRef<(event: globalThis.KeyboardEvent) => void>()
  useLayoutEffect(() => {
    handleKey.current = (event) => {
      if (
        !viewport ||
        !event.altKey ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.defaultPrevented
      )
        return
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
      if (editable(event.target) || viewport.getClientRects().length === 0 || entries.length === 0) return
      event.preventDefault()
      const up = event.key === 'ArrowUp'
      const anchors = entries.map(({ anchor }) => anchor)
      const elements = promptElements(viewport.querySelectorAll<HTMLElement>(ROWS), anchors)
      const tops = promptTops(elements, viewport.getBoundingClientRect().top)
      const here = currentTurn(tops, viewport.clientHeight)
      if (up && (tops[here] ?? Infinity) < -4) return go(here)
      const next = here + (up ? -1 : 1)
      if (next < 0) {
        if (hasEarlier) loadEarlier?.()
        return
      }
      if (next < entries.length) go(next)
    }
  }, [viewport, entries, go, hasEarlier, loadEarlier])
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => handleKey.current?.(event)
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => () => clearTimeout(hideTimer.current), [])

  const shown = hover !== undefined ? entries[hover] : undefined
  useLayoutEffect(() => {
    if (hover === undefined || !host) return
    const tick = ticks.current[hover]
    if (!tick) return
    const hostTop = host.getBoundingClientRect().top
    const top = tick.getBoundingClientRect().top - hostTop - 40
    const height = card.current?.offsetHeight ?? 0
    setCardTop(Math.max(8, Math.min(top, host.clientHeight - height - 8)))
  }, [hover, host])

  // Keep the current tick in view when a very long rail scrolls.
  useLayoutEffect(() => {
    const element = rail.current
    const tick = ticks.current[current]
    if (layout.hidden || !element || !tick || element.scrollHeight <= element.clientHeight) return
    const offset = tick.offsetTop - element.clientHeight / 2
    element.scrollTop = Math.max(0, offset)
  }, [current, layout.hidden])

  if (!host || layout.hidden) return null

  const show = (index: number) => {
    clearTimeout(hideTimer.current)
    setFailed(false)
    setHover(index)
  }
  const scheduleHide = () => {
    clearTimeout(hideTimer.current)
    hideTimer.current = setTimeout(() => {
      setHover(undefined)
      setPointer(undefined)
    }, HIDE_DELAY_MS)
  }
  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    const first = ticks.current[0]
    if (!first) return
    const box = first.getBoundingClientRect()
    const centre = box.top + box.height / 2
    const y = event.clientY - centre
    setPointer(y)
    show(nearestTick(y, pitch, count))
  }
  const focusTick = (index: number) => {
    const next = Math.max(0, Math.min(count - 1, index))
    setFocusIndex(next)
    ticks.current[next]?.focus()
  }
  const onTickKey = (event: KeyboardEvent<HTMLElement>, index: number) => {
    if (event.altKey) return
    if (event.key === 'Enter') {
      event.preventDefault()
      go(index)
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault()
      focusTick(index + (event.key === 'ArrowUp' ? -1 : 1))
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      focusTick(event.key === 'Home' ? 0 : count - 1)
    } else if (event.key === 'Escape') {
      setHover(undefined)
    }
  }
  const toggle = (entry: TurnNavEntry) => {
    if (!marks || !onBookmarksChange) return
    const next = toggleBookmark(marks, entry.id)
    const version = ++changeVersion.current
    setOptimistic({ version, list: next })
    setFailed(false)
    const settle = (ok: boolean) => {
      // A newer change owns the list on screen; this one's outcome no longer decides it.
      if (changeVersion.current !== version) return
      setOptimistic(undefined)
      if (!ok) setFailed(true)
    }
    onBookmarksChange(next).then(
      () => settle(true),
      () => settle(false),
    )
  }
  const still = reducedMotion()
  const tabStop = focusIndex ?? current
  const marked = shown ? marks?.includes(shown.id) === true : false
  const replyText = (entry: TurnNavEntry): { lead: string; more?: string | undefined } => {
    const reply = entry.reply
    if (reply.kind === 'text') return reply
    if (reply.kind === 'streaming') return { lead: t('turnNav.streaming') }
    if (reply.kind === 'tools')
      return { lead: t(reply.count === 1 ? 'turnNav.tools.one' : 'turnNav.tools', { n: reply.count }) }
    if (reply.kind === 'status') return { lead: t(TURN_STATUS_KEYS[reply.status]) }
    return { lead: t('turnNav.noReply') }
  }
  const reply = shown ? replyText(shown) : undefined

  return createPortal(
    <div className="turn-nav" data-testid="turn-nav">
      <nav
        ref={rail}
        className="turn-nav-rail"
        aria-label={t('turnNav.label')}
        data-dense={count > TICK.denseFrom ? 'true' : undefined}
        onPointerMove={onPointerMove}
        onPointerLeave={() => {
          setPointer(undefined)
          scheduleHide()
        }}
        onFocus={() => setFocusWithin(true)}
        onBlur={(event) => {
          if (event.currentTarget.parentElement?.contains(event.relatedTarget as Node | null)) return
          setFocusWithin(false)
          setFocusIndex(undefined)
          scheduleHide()
        }}
      >
        <ol className="turn-nav-list">
          {entries.map((entry, index) => {
            const isCurrent = index === current
            const bookmarked = marks?.includes(entry.id) === true
            const distance = pointer === undefined ? undefined : pointer - index * pitch
            return (
              <li key={entry.id} className="turn-nav-item" style={{ height: pitch }}>
                <span
                  ref={(element) => {
                    ticks.current[index] = element
                  }}
                  role="link"
                  tabIndex={index === tabStop ? 0 : -1}
                  className="turn-nav-tick"
                  data-testid="turn-nav-tick"
                  data-prompt-id={entry.id}
                  data-current={isCurrent ? 'true' : undefined}
                  data-hot={index === hover ? 'true' : undefined}
                  data-bookmarked={bookmarked ? 'true' : undefined}
                  aria-current={isCurrent ? 'location' : undefined}
                  aria-label={t(bookmarked ? 'turnNav.tickBookmarked' : 'turnNav.tick', {
                    n: entry.number,
                    prompt: entry.prompt,
                  })}
                  style={{ width: tickWidth(distance, isCurrent, still) }}
                  onClick={() => go(index)}
                  onKeyDown={(event) => onTickKey(event, index)}
                  onFocus={() => {
                    setFocusIndex(index)
                    show(index)
                  }}
                />
              </li>
            )
          })}
        </ol>
      </nav>
      {/* A click on the card is a pointer shortcut; the tick it previews is the keyboard's link. */}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: duplicates the previewed tick's link */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: Enter on the previewed tick does the same */}
      <div
        ref={card}
        className="turn-nav-card"
        data-testid="turn-nav-card"
        data-open={shown && (hover !== undefined || focusWithin) ? 'true' : undefined}
        hidden={!shown}
        style={{ top: cardTop }}
        onPointerEnter={() => clearTimeout(hideTimer.current)}
        onPointerLeave={scheduleHide}
        onFocus={() => {
          clearTimeout(hideTimer.current)
          setFocusWithin(true)
        }}
        onBlur={(event) => {
          if (event.currentTarget.parentElement?.contains(event.relatedTarget as Node | null)) return
          setFocusWithin(false)
          scheduleHide()
        }}
        onClick={(event) => {
          if ((event.target as Element).closest('.turn-nav-bookmark') || hover === undefined) return
          go(hover)
        }}
      >
        {shown && reply && (
          <>
            <p className="turn-nav-card-meta">
              <span>{t('turnNav.number', { n: shown.number })}</span>
              <span>{timeLabel(shown.startedAt, language)}</span>
            </p>
            <p className="turn-nav-card-prompt" data-testid="turn-nav-card-prompt">
              {shown.prompt}
            </p>
            <p className="turn-nav-card-reply" data-testid="turn-nav-card-reply" data-kind={shown.reply.kind}>
              {reply.lead}
            </p>
            {reply.more && (
              <p className="turn-nav-card-more" data-testid="turn-nav-card-more">
                {reply.more}
              </p>
            )}
            {failed && (
              <p className="turn-nav-card-error" role="status">
                {t('turnNav.bookmarkFailed')}
              </p>
            )}
            {marks && onBookmarksChange && (
              <Button
                appearance="ghost"
                size="small"
                className="turn-nav-bookmark"
                data-testid="turn-nav-bookmark"
                aria-pressed={marked}
                aria-label={t(marked ? 'turnNav.unbookmark' : 'turnNav.bookmark')}
                title={t(marked ? 'turnNav.unbookmark' : 'turnNav.bookmark')}
                onClick={() => toggle(shown)}
                icon={
                  <svg
                    viewBox="0 0 24 24"
                    width={16}
                    height={16}
                    fill={marked ? 'currentColor' : 'none'}
                    stroke="currentColor"
                    strokeWidth={1.5}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                    className="turn-nav-bookmark-icon"
                  >
                    <path d={BOOKMARK_PATH} />
                  </svg>
                }
              />
            )}
          </>
        )}
      </div>
    </div>,
    host,
  )
}
