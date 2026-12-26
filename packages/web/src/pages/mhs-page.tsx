import { homeNavigation, type UiExtensionContext } from '@agnes/web-client'
import { Icon } from '@agnes/web-ui'
import { useEffect, useRef, useState } from 'react'
import { resolveMhsSiteUrl } from './mhs-site-url.js'

/** Full-area embedded host rendering the MHS website and Hub console inside AGH. */
export function MhsPage({ context }: { context: UiExtensionContext }) {
  const desktop = document.documentElement.hasAttribute('data-agh-desktop-chrome')
  const requestedLocale = context.t('home.entries.nav') === '主页' ? 'zh-CN' : 'en'
  const frameLocale = useRef(requestedLocale)
  if (!desktop || homeNavigation.getSnapshot()?.id === 'mhs') frameLocale.current = requestedLocale
  const locale = frameLocale.current
  const reloadOnReturn = useRef(false)
  const [reloadKey, setReloadKey] = useState(0)
  const [offline, setOffline] = useState(() => typeof navigator !== 'undefined' && navigator.onLine === false)
  useEffect(() => {
    return homeNavigation.subscribe(() => {
      if (homeNavigation.getSnapshot()?.id !== 'mhs' || (desktop && !reloadOnReturn.current)) return
      reloadOnReturn.current = false
      setReloadKey((value) => value + 1)
    })
  }, [desktop])
  useEffect(() => {
    const handleOnline = () => {
      setOffline(false)
      // The desktop styles can apply only when the workbench route is MHS.
      if (desktop && homeNavigation.getSnapshot()?.id !== 'mhs') {
        reloadOnReturn.current = true
      } else {
        reloadOnReturn.current = false
        setReloadKey((value) => value + 1)
      }
    }
    const handleOffline = () => setOffline(true)
    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)
    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
    }
  }, [desktop])
  const href = resolveMhsSiteUrl(locale)
  return (
    <section className="mhs-embed-page" data-testid="home-page-mhs" aria-label={context.t('home.entry.mhs')}>
      {offline ? (
        <div className="mhs-embed-bar" data-testid="mhs-embed-bar" data-offline="true">
          <p className="mhs-embed-hint" data-testid="mhs-network-hint" role="status">
            {context.t('home.mhs.offlineHint')}
          </p>
          <a
            className="mhs-embed-external-link"
            data-testid="mhs-open-external"
            href={href}
            target="_blank"
            rel="noopener noreferrer"
          >
            <span>{context.t('home.mhs.openInBrowser')}</span>
            <Icon name="external-link" size={16} />
          </a>
        </div>
      ) : null}
      <iframe
        key={`${locale}:${reloadKey}`}
        className="mhs-embed-frame"
        data-testid="mhs-embed-frame"
        name="agnes-harness-mhs"
        src={href}
        title={context.t('home.entry.mhs')}
        referrerPolicy="no-referrer"
      />
    </section>
  )
}
