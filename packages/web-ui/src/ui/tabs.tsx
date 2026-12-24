import { Tabs as AntTabs, type TabsProps as AntTabsProps } from 'antd'
import {
  type ComponentPropsWithRef,
  type ComponentType,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'

export type TabsProps = AntTabsProps

type RefTabBar = ComponentType<ComponentPropsWithRef<'div'> & Record<string, unknown>>

function isHorizontalPlacement(placement: TabsProps['tabPlacement'] | TabsProps['tabPosition']): boolean {
  return placement === undefined || placement === 'top' || placement === 'bottom'
}

/** Scrolls only the horizontal tab strip when a tab extends outside its visible bounds. */
function revealTabInWrap(wrap: HTMLElement | null, tab: HTMLElement | null): void {
  if (!wrap || !tab || !wrap.contains(tab)) return
  const wrapRect = wrap.getBoundingClientRect()
  if (wrapRect.width <= 0) return
  const tabRect = tab.getBoundingClientRect()
  if (tabRect.width <= 0) return
  if (tabRect.left < wrapRect.left) {
    wrap.scrollLeft += tabRect.left - wrapRect.left
  } else if (tabRect.right > wrapRect.right) {
    wrap.scrollLeft += tabRect.right - wrapRect.right
  }
}

function pickVisibleTargetTab(nav: HTMLElement): HTMLElement | null {
  const focused = document.activeElement
  if (focused instanceof Element && nav.contains(focused)) {
    const focusedTab = focused.closest<HTMLElement>('.ant-tabs-tab')
    if (focusedTab) return focusedTab
  }
  return nav.querySelector<HTMLElement>('.ant-tabs-tab-active')
}

export function Tabs({ className, renderTabBar, ...props }: TabsProps) {
  const navRef = useRef<HTMLDivElement | null>(null)
  const savedScrollLeftRef = useRef<number | null>(null)
  const lastActiveKeyRef = useRef<string | undefined>(props.activeKey)
  const [narrow, setNarrow] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 767px)').matches
      : false,
  )
  const horizontal = isHorizontalPlacement(props.tabPlacement ?? props.tabPosition)
  const mobileHorizontal = narrow && horizontal && !renderTabBar
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const media = window.matchMedia('(max-width: 767px)')
    const update = () => setNarrow(media.matches)
    media.addEventListener('change', update)
    update()
    return () => media.removeEventListener('change', update)
  }, [])
  useLayoutEffect(() => {
    if (!mobileHorizontal) return
    const nav = navRef.current
    if (!nav) return
    const wrap = nav.querySelector<HTMLElement>('.ant-tabs-nav-wrap')
    const list = nav.querySelector<HTMLElement>('.ant-tabs-nav-list')
    if (!wrap || !list) return
    const clearTransform = () => {
      if (list.style.transform && list.style.transform !== 'none') {
        list.style.transform = 'none'
      }
    }
    const syncVisibleTab = () => {
      clearTransform()
      revealTabInWrap(wrap, pickVisibleTargetTab(nav))
    }
    syncVisibleTab()
    const observer = new MutationObserver(clearTransform)
    observer.observe(list, { attributes: true, attributeFilter: ['style'] })
    let lastWrapWidth = wrap.getBoundingClientRect().width
    let lastListWidth = list.getBoundingClientRect().width
    const resizeObserver =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            const nextWrapWidth = wrap.getBoundingClientRect().width
            const nextListWidth = list.getBoundingClientRect().width
            if (Math.abs(nextWrapWidth - lastWrapWidth) < 1 && Math.abs(nextListWidth - lastListWidth) < 1) {
              return
            }
            lastWrapWidth = nextWrapWidth
            lastListWidth = nextListWidth
            syncVisibleTab()
          })
        : undefined
    resizeObserver?.observe(wrap)
    resizeObserver?.observe(list)
    const stopVirtualScroll = (event: Event) => {
      event.stopPropagation()
    }
    nav.addEventListener('wheel', stopVirtualScroll, { capture: true })
    nav.addEventListener('touchmove', stopVirtualScroll, { capture: true })
    return () => {
      observer.disconnect()
      resizeObserver?.disconnect()
      nav.removeEventListener('wheel', stopVirtualScroll, { capture: true })
      nav.removeEventListener('touchmove', stopVirtualScroll, { capture: true })
    }
  }, [mobileHorizontal])
  useLayoutEffect(() => {
    const activeKeyChanged = lastActiveKeyRef.current !== props.activeKey
    lastActiveKeyRef.current = props.activeKey
    if (!mobileHorizontal || !activeKeyChanged) return
    const nav = navRef.current
    if (!nav) return
    const wrap = nav.querySelector<HTMLElement>('.ant-tabs-nav-wrap')
    const list = nav.querySelector<HTMLElement>('.ant-tabs-nav-list')
    if (list?.style.transform && list.style.transform !== 'none') {
      list.style.transform = 'none'
    }
    const keyed =
      props.activeKey !== undefined
        ? [...nav.querySelectorAll<HTMLElement>('.ant-tabs-tab')].find(
            (tab) => tab.getAttribute('data-node-key') === props.activeKey,
          )
        : undefined
    revealTabInWrap(wrap, keyed ?? nav.querySelector<HTMLElement>('.ant-tabs-tab-active'))
  }, [mobileHorizontal, props.activeKey])
  const classes = ['agnes-ui-tabs', className].filter(Boolean).join(' ')
  const tabBar: TabsProps['renderTabBar'] =
    renderTabBar ??
    (horizontal
      ? (barProps, DefaultTabBar) => {
          const TabBar = DefaultTabBar as unknown as RefTabBar
          return <TabBar {...(barProps as unknown as Record<string, unknown>)} ref={navRef} />
        }
      : undefined)
  return (
    <AntTabs
      {...props}
      {...(tabBar ? { renderTabBar: tabBar } : {})}
      {...(props.tabBarGutter === undefined ? { tabBarGutter: mobileHorizontal ? 4 : 8 } : {})}
      className={classes}
      onFocusCapture={(event) => {
        props.onFocusCapture?.(event)
        if (!mobileHorizontal) return
        const wrap = navRef.current?.querySelector<HTMLElement>('.ant-tabs-nav-wrap')
        if (wrap && event.target instanceof Element && wrap.contains(event.target)) {
          savedScrollLeftRef.current = wrap.scrollLeft
        }
      }}
      onFocus={(event) => {
        props.onFocus?.(event)
        if (!mobileHorizontal) return
        const wrap = navRef.current?.querySelector<HTMLElement>('.ant-tabs-nav-wrap')
        if (wrap && savedScrollLeftRef.current !== null) {
          // rc-tabs resets wrap.scrollLeft = 0 on focus; restore native scroll position first.
          wrap.scrollLeft = savedScrollLeftRef.current
          savedScrollLeftRef.current = null
          if (event.target instanceof Element) {
            revealTabInWrap(wrap, event.target.closest<HTMLElement>('.ant-tabs-tab'))
          }
        }
      }}
      onMouseDownCapture={(event) => {
        props.onMouseDownCapture?.(event)
        // rc-tabs scrolls the strip on focus. Keep the pointer target still until click selects it.
        if (
          !event.defaultPrevented &&
          event.target instanceof Element &&
          event.target.closest('.ant-tabs-tab-btn[role="tab"]')
        )
          event.preventDefault()
      }}
      onTabClick={(key, event) => {
        props.onTabClick?.(key, event)
        const target = event.currentTarget as HTMLElement
        const tab = target.matches('[role="tab"]')
          ? target
          : target.querySelector<HTMLElement>('[role="tab"]')
        tab?.focus({ preventScroll: true })
      }}
    />
  )
}
