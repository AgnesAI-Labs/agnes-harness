import type { ClientContext, UiExtensionContext } from '@agnes/web-client'
import { Button, SettingsBlock, SettingsTag } from '@agnes/web-ui'
import { useCallback, useEffect, useRef, useState } from 'react'
import { desktopText } from '../locales/index.js'
import { decodeManaged, decodePublicState, type PublicState, useDesktopScope } from '../state/public-state.js'

type Status = { view?: PublicState; managed?: ReturnType<typeof decodeManaged> }
type Props = { context: UiExtensionContext }
export function createStatusSection(ctx: ClientContext) {
  function Check({ context }: Props) {
    const t = desktopText(context.t)
    const [status, set] = useState<Status>({})
    const [checking, setChecking] = useState(true)
    const revision = useRef(0)
    const refresh = useCallback(async () => {
      // Profile queries cannot be aborted. Only the latest check may publish or fall back.
      const current = ++revision.current
      const query = (name: string) => ctx.profile.services.query(name, {})
      setChecking(true)
      let next: Status
      try {
        next = { view: decodePublicState(await query('aghdesktop.check')) }
      } catch {
        if (current !== revision.current) return
        try {
          next = { managed: decodeManaged(await query('aghdesktop.status')) }
        } catch {
          next = {}
        }
      }
      if (current === revision.current) {
        set(next)
        setChecking(false)
      }
    }, [])
    useEffect(() => {
      void refresh()
      window.addEventListener('focus', refresh)
      return () => {
        revision.current++
        window.removeEventListener('focus', refresh)
      }
    }, [refresh])
    const { view, managed } = status
    const runtime = checking || !view ? 'loading' : view.runtime
    return (
      <SettingsBlock
        label={t('status')}
        bare
        actions={
          <Button size="small" disabled={checking} onClick={refresh}>
            {t('retry')}
          </Button>
        }
      >
        <div role="status">
          {checking && !view ? (
            t('loading')
          ) : view ? (
            <>
              <SettingsTag tone={runtime === 'ready' ? 'ok' : runtime === 'failed' ? 'error' : 'muted'}>
                {t(runtime)}
              </SettingsTag>
              <p>
                {t(view.enabled ? 'enabled' : 'disabled')} · {t(view.installation)} {view.build}
              </p>
              {!!view.permissions.length && (
                <ul>
                  {view.permissions.map((p) => (
                    <li key={p.kind}>
                      {t(p.kind)} · {t(checking ? 'unknown' : p.state)}
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <>
              {managed && (
                <p>
                  {t('managed')} · {t(managed === 'ready' ? 'running' : managed)}
                </p>
              )}
              {t('unavailable')}
            </>
          )}
        </div>
        {context.openPanel ? (
          <Button
            size="small"
            onClick={() => context.openPanel?.('plugins', { packageId: ctx.module.packageId })}
          >
            {t('settings')}
          </Button>
        ) : (
          t('settings')
        )}
      </SettingsBlock>
    )
  }
  return function StatusSection(props: Props) {
    const scope = useDesktopScope(ctx)
    return scope.binding ? <Check key={scope.key} {...props} /> : null
  }
}
