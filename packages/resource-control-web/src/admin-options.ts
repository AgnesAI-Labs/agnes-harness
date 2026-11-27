import type { SkillScanReport } from '@agnes/protocol'
import type { UiLocaleSource } from '@agnes/web-ui'
import type { ReactNode } from 'react'
import type { ResourceAdminSurface } from './settings-chrome.js'

export type Tab = 'skills' | 'mcp'
export type ResourceAdminOptions = {
  workspaceId?: string
  tab?: Tab
  locale?: UiLocaleSource
  surface?: ResourceAdminSurface
  onSkillScanReport?(report: SkillScanReport | undefined): void
  renderActions?: (actions: ReactNode) => ReactNode
  initialSkillQuery?: string
  onSkillQuery?(query: string): void
}
export type ResourceScope = Readonly<{ tab: Tab; workspaceId?: string }>
