import { Badge, Button, IconButton } from '@agnes/web-ui'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import type { RecommendationCardConfig } from './market-recommendations.js'

type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string

export type RecommendationItem = Readonly<{
  id: string
  name: string
  icon: ReactNode
  action: ReactNode
  onOpen?: (() => void) | undefined
}>

export type RecommendationCardView = Readonly<{
  card: RecommendationCardConfig
  items: readonly RecommendationItem[]
}>

function RecommendationCard({
  card,
  items,
  t,
}: {
  card: RecommendationCardConfig
  items: readonly RecommendationItem[]
  t: Text
}) {
  const joiner = typeof document !== 'undefined' && document.documentElement.lang.startsWith('zh') ? '' : ' '
  return (
    <section
      className="plugins-recommend-card"
      data-theme={card.theme}
      data-testid="market-recommend-card"
      aria-label={t(card.badge)}
    >
      <div className="plugins-recommend-head">
        <p className="plugins-recommend-title">
          {t(card.titleBefore)}
          {joiner}
          <span className="plugins-recommend-accent">{t(card.titleAccent)}</span>
        </p>
        <Badge tone="off" className="plugins-recommend-badge">
          {t(card.badge)}
        </Badge>
      </div>
      <div className="plugins-recommend-items">
        {items.map((item) => (
          <div key={item.id} className="plugins-recommend-item" data-testid="market-recommend-item">
            {item.icon}
            {item.onOpen ? (
              <Button
                appearance="ghost"
                size="small"
                className="plugins-recommend-open"
                aria-label={item.name}
                onClick={item.onOpen}
              >
                {item.name}
              </Button>
            ) : (
              <span className="plugins-recommend-name">{item.name}</span>
            )}
            <span className="plugins-recommend-action">{item.action}</span>
          </div>
        ))}
      </div>
    </section>
  )
}

/** Two-up horizontal carousel of curated market recommendation cards. */
export function RecommendationRow({ cards, t }: { cards: readonly RecommendationCardView[]; t: Text }) {
  const trackRef = useRef<HTMLDivElement>(null)
  const [edges, setEdges] = useState({ left: false, right: false })
  const updateEdges = useCallback(() => {
    const track = trackRef.current
    if (!track) return
    const maxScroll = track.scrollWidth - track.clientWidth
    const next = { left: track.scrollLeft > 2, right: track.scrollLeft < maxScroll - 2 }
    setEdges((current) => (current.left === next.left && current.right === next.right ? current : next))
  }, [])

  const cardCount = cards.length
  useEffect(() => {
    const track = trackRef.current
    if (!track || cardCount === 0) return
    const frame = requestAnimationFrame(updateEdges)
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(updateEdges)
    observer?.observe(track)
    track.addEventListener('scroll', updateEdges, { passive: true })
    return () => {
      cancelAnimationFrame(frame)
      observer?.disconnect()
      track.removeEventListener('scroll', updateEdges)
    }
  }, [cardCount, updateEdges])

  if (cards.length === 0) return null

  const step = (direction: -1 | 1) => {
    const track = trackRef.current
    if (!track) return
    const first = track.children[0]
    const width = first instanceof HTMLElement ? first.offsetWidth : track.clientWidth / 2
    track.scrollBy({ left: direction * (width + 12), behavior: 'smooth' })
  }

  return (
    <div className="plugins-recommend-carousel" data-testid="market-recommend-carousel">
      <div ref={trackRef} className="plugins-recommend-track">
        {cards.map(({ card, items }) => (
          <RecommendationCard key={card.id} card={card} items={items} t={t} />
        ))}
      </div>
      {edges.left && (
        <div className="plugins-recommend-arrow" data-side="left">
          <IconButton name="chevron-left" label={t('market.recommend.scrollLeft')} onClick={() => step(-1)} />
        </div>
      )}
      {edges.right && (
        <div className="plugins-recommend-arrow" data-side="right">
          <IconButton
            name="chevron-right"
            label={t('market.recommend.scrollRight')}
            onClick={() => step(1)}
          />
        </div>
      )}
    </div>
  )
}
