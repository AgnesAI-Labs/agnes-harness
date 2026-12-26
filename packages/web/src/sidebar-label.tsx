import type { WorkspaceEntry } from '@agnes/protocol'

import { Icon } from '@agnes/web-ui'

export function FolderIcon({
  open = false,
  className = 'icon icon-folder',
  region = false,
}: {
  open?: boolean
  className?: string
  region?: boolean
}) {
  return (
    <Icon
      name={open ? 'nav-folder-open' : 'nav-folder'}
      className={className}
      data-agnes-region={region ? 'icon' : undefined}
    />
  )
}

/** The name a workspace goes by: its own, else the folder's last segment, else the full path. */
export function workspaceLabel(workspace: WorkspaceEntry): string {
  return (
    workspace.name.trim() || workspace.path.split(/[\\/]/).filter(Boolean).at(-1)?.trim() || workspace.path
  )
}
