import type { PageSessionMeta } from '@agnes/protocol'
import type { SidebarPaging } from '@agnes/web-units/shell'
import type { SessionBindingOwner } from './session-owner.js'

type Row = PageSessionMeta['items'][number]
type LinkResult = 'opened' | 'missing' | 'superseded' | { error: unknown }

export function linkedStartupSessionId(address: URLSearchParams, homeOpen: boolean): string | null {
  return address.get('new') === '1' && !address.has('settings') && !homeOpen ? null : address.get('session')
}

export function startupSidebarSelection(sidebar: SidebarPaging): { empty: boolean; first: Row | undefined } {
  const ready = sidebar.ready && !sidebar.loading && !sidebar.error
  // Unloaded and failed groups cannot establish an empty account.
  const empty =
    ready &&
    sidebar.groups.every(
      (group) => group.ready && !group.loading && !group.error && !group.stale && group.total === 0,
    )
  const first = ready
    ? sidebar.groups
        .filter(
          (group) =>
            group.opened && group.ready && group.loaded && !group.loading && !group.error && !group.stale,
        )
        .flatMap((group) => group.items)
        .find((item) => !item.archived)
    : undefined
  return { empty, first }
}

/** Check the requested route through lookup, then use the opening's binding for prompt restoration. */
export function beginStartupSession(options: {
  owner: Pick<SessionBindingOwner, 'capture' | 'isCurrent'>
  requested: () => boolean
  lookup: (current: () => boolean) => Promise<Row | undefined>
  open: (row: Row) => Promise<void>
  restorePrompt: () => void
}): { current: () => boolean; result: Promise<LinkResult> } {
  const initial = options.owner.capture()
  const requested = () => options.owner.isCurrent(initial) && options.requested()
  let current = requested
  const load = async (): Promise<LinkResult> => {
    if (!requested()) return 'superseded'
    const row = await options.lookup(requested)
    if (!requested()) return 'superseded'
    if (!row) return 'missing'
    const opening = options.open(row)
    const selection = options.owner.capture()
    current = () => options.owner.isCurrent(selection)
    await opening
    if (!current()) return 'superseded'
    options.restorePrompt()
    return 'opened'
  }
  return {
    current: () => current(),
    result: load().catch((error: unknown) => (current() ? { error } : 'superseded')),
  }
}
