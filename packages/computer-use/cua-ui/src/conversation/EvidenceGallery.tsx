import type { UiExtensionContext } from '@agnes/web-client'
import { Button } from '@agnes/web-ui'
import { useState } from 'react'
import type { DesktopViewer, Phase, Preview } from './useDesktopEvidence.js'

export function EvidenceGallery({
  shots,
  viewer,
  t,
}: {
  shots: readonly Preview[]
  viewer: DesktopViewer
  t: UiExtensionContext['t']
}) {
  const [mode, select] = useState<Phase | 'compare'>()
  const [markers, toggle] = useState(false)
  const Image = viewer.Image
  const pair = shots.filter((p) => p.state === 'available' && p.phase !== 'observation')
  function gallery(items: readonly Preview[], detail = false) {
    return (
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
        {items.map(({ phase, state, expiresAt }) => (
          <figure key={phase} style={{ margin: 0, minWidth: 0, flex: detail ? '1 1 280px' : '1 1 140px' }}>
            <figcaption>{t(phase)}</figcaption>
            {state !== 'available' ? (
              t(state)
            ) : (
              <>
                <Image phase={phase} variant={detail ? 'detail' : 'thumb'} markers={detail && markers} />
                {!detail && (
                  <>
                    <small>
                      {t('redacted', { minutes: Math.ceil((Date.parse(expiresAt) - Date.now()) / 60000) })}
                    </small>
                    <Button
                      size="small"
                      onClick={() => select(phase)}
                      aria-label={`${t('zoom')} ${t(phase)}`}
                    >
                      {t('zoom')}
                    </Button>
                  </>
                )}
              </>
            )}
          </figure>
        ))}
      </div>
    )
  }
  if (!shots.length) return <p>{t('empty')}</p>
  return (
    <>
      <p>{t('private')}</p>
      {gallery(shots)}
      {pair.length === 2 && (
        <Button size="small" onClick={() => select('compare')}>
          {t('compare')}
        </Button>
      )}
      {mode && (
        <section aria-label={t(mode)}>
          <Button
            onClick={() => {
              select(undefined)
              toggle(false)
            }}
          >
            {t('close')}
          </Button>
          {viewer.supportsMarkers && (
            <Button aria-pressed={markers} onClick={() => toggle(!markers)}>
              {t('markers')}
            </Button>
          )}
          {gallery(mode === 'compare' ? pair : shots.filter((p) => p.phase === mode), true)}
        </section>
      )}
    </>
  )
}
