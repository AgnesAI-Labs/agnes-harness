import type { PackageCatalogPage } from '@agnes/protocol'
import {
  Button,
  CopyButton,
  Icon,
  ImageViewer,
  PLUGIN_PRESENTATION_NAMESPACE,
  pluginPresentationCatalog,
  useUiText,
} from '@agnes/web-ui'
import { createContext, useContext, useState } from 'react'
import { type Scenario, scenarios } from './market-examples.js'
import { galleries } from './market-images.js'
import { MarketScenario } from './market-scenario.js'

type Showcase = NonNullable<NonNullable<PackageCatalogPage['communityIndex']>['showcases']>[number]
export const MarketShowcases = createContext<{ byId: ReadonlyMap<string, Showcase>; attempt: number }>({
  byId: new Map(),
  attempt: 0,
})

type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string
type Props = { id: string; name: string; t: Text; detail?: boolean; onView?: (trigger: HTMLElement) => void }

function toScenario({ icon, zh, en }: Showcase): Scenario {
  return { icon, zh: [zh[0]!, zh[1]!, zh[2]!], en: [en[0]!, en[1]!, en[2]!] }
}

function Usage({ name, t, onView, detail, example: scenario }: { example: Scenario } & Props) {
  const { locale } = useUiText(PLUGIN_PRESENTATION_NAMESPACE, pluginPresentationCatalog)
  const language = locale.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  const label = t('market.shot.example')
  const prompt = scenario[language][0]
  const panel = <MarketScenario scenario={scenario} language={language} label={label} />
  if (detail)
    return (
      <div className="market-usage">
        {panel}
        <CopyButton label={t('market.shot.copy')} copiedLabel={t('market.shot.copied')} text={prompt} />
      </div>
    )
  if (!onView) return <div className="market-shot">{panel}</div>
  return (
    <Button
      appearance="ghost"
      className="market-shot market-usage-link"
      aria-label={`${name} · ${label} · ${prompt}`}
      onClick={(event) => onView(event.currentTarget)}
    >
      {panel}
    </Button>
  )
}

/** Usage panels lead to selectable, copyable examples. Only actual UI has a zoom control. */
export function MarketScreenshot(props: Props) {
  const { id } = props
  const data = useContext(MarketShowcases).byId.get(id)
  const shots = data?.gallery
    ? data.gallery.map(({ thumb, src }) => ({
        thumb: `/market-gallery/${thumb}.webp`,
        src: `/market-gallery/${src}.webp`,
      }))
    : galleries.get(id)
  const example = data ? toScenario(data) : scenarios.get(id)
  const fallback = example ? <Usage {...props} example={example} /> : null
  if (!shots?.length) return fallback
  // Reset failed loads and viewer state when a refresh supplies different image pairs.
  const key = JSON.stringify([id, shots])
  return <Gallery key={key} {...props} shots={shots} fallback={fallback} />
}

function Gallery({
  name,
  t,
  detail,
  shots,
  fallback,
}: Props & {
  shots: readonly { thumb: string; src: string }[]
  fallback: React.ReactNode
}) {
  const [index, setIndex] = useState<number>()
  // A manual refresh can reuse the same index. Only retry images that failed on the last attempt.
  const { attempt } = useContext(MarketShowcases)
  const [failedAttempt, setFailedAttempt] = useState<number>()
  if (failedAttempt === attempt) return fallback
  const label = t('market.shot.interface')
  const items = shots.map(({ src, thumb }, i) => ({
    src,
    thumb,
    alt: `${name} · ${label} ${i + 1}/${shots.length}`,
  }))
  return (
    <div
      className="market-screens"
      onErrorCapture={() => {
        setIndex(undefined)
        setFailedAttempt(attempt)
      }}
    >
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
