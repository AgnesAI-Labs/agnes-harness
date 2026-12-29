import {
  type IconName,
  IconTile,
  type IconTileTone,
  MetaText,
  pluginIconName,
  pluginIconTone,
} from '@agnes/web-ui'

export function MarketByline({ label, badge }: { label: string | undefined; badge: string | undefined }) {
  return (
    <MetaText>
      {badge && (
        <span className="market-featured" data-testid="market-featured">
          {badge}
        </span>
      )}
      {label}
    </MetaText>
  )
}

export function marketVersion(version: string) {
  return /^\d/.test(version) ? `v${version}` : version
}

/** Keep published names. Only use a short, explicit heading when the title is a package identifier. */
export function marketDisplayName(name: string, description: string, locale: string): string {
  if (!/^@?[\w.-]+\/[\w.-]+$/.test(name)) return name
  const heading = /^([\p{L}\d .+-]{2,36})[：:]\s*\S/u.exec(description.trim())?.[1]?.trim()
  if (!heading) return name
  const title = locale.toLowerCase().startsWith('zh')
    ? heading.replace(/\s*(?:(?:CLI|API|SDK)\s*)?(?:接入|集成|插件)$/i, '')
    : heading.replace(/\s+(?:(?:CLI|API|SDK)\s+)?(?:integration|plugin)$/i, '')
  return title.length >= 2 && title !== heading ? title : name
}

const artwork: readonly [RegExp, IconName, IconTileTone][] = [
  [/会议|视频|meeting|video/i, 'agnes-settings-video', 'azure'],
  [/渠道|消息|channel|messaging/i, 'send', 'azure'],
  [/笔记|便签|note/i, 'file-text', 'amber'],
  [/表格|单据|核对|spreadsheet|\bcsv\b/i, 'list', 'emerald'],
  [/知识库|文档|knowledge|wiki/i, 'folder-open', 'indigo'],
  [/代码|code|developer/i, 'code', 'slate'],
  [/网页|浏览器|browser|web.search/i, 'globe', 'emerald'],
]

export function MarketArtwork({
  name,
  id,
  provides,
}: {
  name: string
  id: string
  provides?: readonly string[] | undefined
}) {
  const label = `${name} ${id.split('/').at(-1)}`
  const match = artwork.find(([pattern]) => pattern.test(label))
  if (match) return <IconTile name={match[1]} tone={match[2]} />
  if (provides?.includes('channel')) return <IconTile name="send" tone="azure" />
  return <IconTile name={pluginIconName(id, provides)} tone={pluginIconTone({ id, provides })} />
}
