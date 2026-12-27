import type { ClientContext } from '@agnes/web-client'
import { createDesktopActivity } from './conversation/DesktopActivity.js'
import { catalog } from './locales/index.js'
import { createStatusSection } from './settings/StatusSection.js'
import { desktopRow, isDesktopRecord } from './state/record.js'

export function apply(ctx: ClientContext) {
  if (ctx.module.rowId !== desktopRow || ctx.module.packageId !== '@agnes/computer-use')
    throw new Error('Invalid desktop module')
  ctx.locale.register(ctx.module.packageId, catalog)
  ctx.settingsSections.register({
    id: 'agh-desktop-status',
    group: 'plugins',
    order: 460,
    titleKey: 'desktop.status',
    groupTitleKey: 'desktop.plugins',
    icon: 'monitor',
    runtimeCatalog: false,
    component: createStatusSection(ctx),
  })
  ctx.conversationCards.register({
    id: 'agh-desktop-activity',
    order: 40,
    matches: (card) => card.kind === 'tool-inline' && isDesktopRecord(card.data),
    component: createDesktopActivity(ctx),
  })
}
