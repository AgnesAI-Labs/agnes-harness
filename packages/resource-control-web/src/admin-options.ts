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
  /** A retained tab can load its own list even while another tab owns the shared dialogs. */
  active?: boolean
  onSkillScanReport?(report: SkillScanReport | undefined): void
  renderActions?: (actions: ReactNode) => ReactNode
  initialSkillQuery?: string
  onSkillQuery?(query: string): void
}
export type ResourceScope = Readonly<{ tab: Tab; workspaceId?: string }>

export type ResourceAdminMount = Readonly<{
  ready: Promise<void>
  reload(): Promise<void>
  scanSkills(): Promise<SkillScanReport | undefined>
  setActive(active: boolean): void
  openMcpPreset(): void
  dispose(): void
  setWorkspace(workspaceId?: string): Promise<void>
  setTab(tab: Tab): void
  select(resourceId: string): void
  sync(scope: ResourceScope, options?: { refresh?: boolean }): Promise<void>
}>
