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

export function Tabs({ className, renderTabBar, ...props }: TabsProps) {
  const navRef = useRef<HTMLDivElement | null>(null)
  const savedScrollLeftRef = useRef<number | null>(null)
  const [narrow, setNarrow] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 767px)').matches
      : false,
  )
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const media = window.matchMedia('(max-width: 767px)')
    const update = () => setNarrow(media.matches)
    media.addEventListener('change', update)
    update()
    return () => media.removeEventListener('change', update)
  }, [])
  useLayoutEffect(() => {
    if (!narrow || renderTabBar) return
    const nav = navRef.current
    if (!nav) return
    const list = nav.querySelector<HTMLElement>('.ant-tabs-nav-list')
    if (!list) return
    const clearTransform = () => {
      if (list.style.transform && list.style.transform !== 'none') {
        list.style.transform = 'none'
      }
    }
    clearTransform()
    const observer = new MutationObserver(clearTransform)
    observer.observe(list, { attributes: true, attributeFilter: ['style'] })
    const stopVirtualScroll = (event: Event) => {
      event.stopPropagation()
    }
    nav.addEventListener('wheel', stopVirtualScroll, { capture: true })
    nav.addEventListener('touchmove', stopVirtualScroll, { capture: true })
    return () => {
      observer.disconnect()
      nav.removeEventListener('wheel', stopVirtualScroll, { capture: true })
      nav.removeEventListener('touchmove', stopVirtualScroll, { capture: true })
    }
  }, [narrow, renderTabBar])
  const classes = ['agnes-ui-tabs', className].filter(Boolean).join(' ')
  const mobileTabBar: TabsProps['renderTabBar'] =
    renderTabBar ??
    ((barProps, DefaultTabBar) => {
      const TabBar = DefaultTabBar as unknown as RefTabBar
      return <TabBar {...(barProps as unknown as Record<string, unknown>)} ref={navRef} />
    })
  return (
    <AntTabs
      {...props}
      renderTabBar={mobileTabBar}
      {...(narrow && props.tabBarGutter === undefined ? { tabBarGutter: 4 } : {})}
      className={classes}
      onFocusCapture={(event) => {
        props.onFocusCapture?.(event)
        if (!narrow || renderTabBar) return
        const wrap = navRef.current?.querySelector<HTMLElement>('.ant-tabs-nav-wrap')
        if (wrap && event.target instanceof Element && wrap.contains(event.target)) {
          savedScrollLeftRef.current = wrap.scrollLeft
        }
      }}
      onFocus={(event) => {
        props.onFocus?.(event)
        if (!narrow || renderTabBar) return
        const wrap = navRef.current?.querySelector<HTMLElement>('.ant-tabs-nav-wrap')
        if (wrap && savedScrollLeftRef.current !== null) {
          // rc-tabs resets wrap.scrollLeft = 0 on focus; restore native scroll position first.
          wrap.scrollLeft = savedScrollLeftRef.current
          savedScrollLeftRef.current = null
          if (event.target instanceof Element) {
            event.target
              .closest<HTMLElement>('.ant-tabs-tab')
              ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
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
