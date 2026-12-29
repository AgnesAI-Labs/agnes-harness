import {
  Button,
  CopyButton,
  Icon,
  ImageViewer,
  PLUGIN_PRESENTATION_NAMESPACE,
  pluginPresentationCatalog,
  useUiText,
} from '@agnes/web-ui'
import { useState } from 'react'
import { scenarios, setupExample } from './market-examples.js'
import { examples, galleries, setupImage } from './market-images.js'
import { MarketScenario } from './market-scenario.js'

type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string
type Props = { id: string; name: string; t: Text; detail?: boolean; onView?: (trigger: HTMLElement) => void }

function Usage({ id, name, t, onView, detail, failed }: { failed: boolean } & Props) {
  const { locale } = useUiText(PLUGIN_PRESENTATION_NAMESPACE, pluginPresentationCatalog)
  const language = locale.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  const scenario = scenarios.get(id) ?? setupExample
  const label = t('market.shot.example')
  const prompt = scenario[language][0]
  const [broken, setBroken] = useState(false)
  const panel = <MarketScenario scenario={scenario} language={language} label={label} />
  if (detail)
    return (
      <div className="market-usage">
        {panel}
        <CopyButton
          label={t('market.shot.copy')}
          copiedLabel={t('market.shot.copied')}
          text={scenarios.has(id) ? prompt : `「${name}」 ${prompt}`}
        />
      </div>
    )
  const image = (examples.get(id) ?? setupImage)[language]
  const content =
    broken || failed ? (
      panel
    ) : (
      <img
        src={image}
        loading="lazy"
        decoding="async"
        alt={`${name} · ${label} · ${prompt}`}
        onError={() => setBroken(true)}
      />
    )
  if (!onView) return <div className="market-shot">{content}</div>
  return (
    <Button
      appearance="ghost"
      className="market-shot market-usage-link"
      aria-label={`${name} · ${label} · ${prompt}`}
      onClick={(event) => onView(event.currentTarget)}
    >
      {content}
    </Button>
  )
}

/** Usage screenshots lead to selectable, copyable examples. Only actual UI has a zoom control. */
export function MarketScreenshot(props: Props) {
  const { id, name, t, detail } = props
  const [index, setIndex] = useState<number>()
  const [failed, setFailed] = useState(false)
  const shots = galleries.get(id)
  if (!shots || failed) return <Usage {...props} failed={failed} />
  const label = t('market.shot.interface')
  const items = shots.map(({ src, thumb }, i) => ({
    src,
    thumb,
    alt: `${name} · ${label} ${i + 1}/${shots.length}`,
  }))
  return (
    <div className="market-screens" onErrorCapture={() => setFailed(true)}>
      {items.slice(0, detail ? items.length : 1).map(({ thumb, alt }, i) => (
        <Button
          key={thumb}
          appearance="ghost"
          className="market-shot market-product-shot"
          aria-label={t('market.shot.open', { name: alt })}
          onClick={() => setIndex(i)}
        >
          <img src={thumb} alt={alt} loading="lazy" decoding="async" />
          <span className="market-shot-caption">
            {detail ? `${i + 1}/${shots.length}` : shots.length > 1 ? `${label} · ${shots.length}` : label}
            <Icon name="maximize-2" size={16} />
          </span>
        </Button>
      ))}
      {detail && <span className="market-shot-note">{t('market.shot.note')}</span>}
      {index !== undefined && (
        <ImageViewer
          labels={{
            zoomIn: t('market.shot.zoomIn'),
            zoomOut: t('market.shot.zoomOut'),
            fit: t('market.shot.fit'),
          }}
          items={items}
          index={index}
          onChange={setIndex}
          onClose={() => setIndex(undefined)}
        />
      )}
    </div>
  )
}
