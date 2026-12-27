import type { SessionWorkspaceReadResult } from '@agnes/protocol'
import type { Session } from '@agnes/sdk/browser'
import { fileViewerActions, type SessionReadiness, type UiExtensionContext } from '@agnes/web-client'
import {
  appServerErrorMessage,
  Button,
  EmptyState,
  Icon,
  IconButton,
  Menu,
  SearchBar,
  SettingsState,
} from '@agnes/web-ui'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { createPortal } from 'react-dom'
import { panelContext } from './context.js'
import { fileReadScope } from './file-read-scope.js'
import { FilePreview, type FileViewMode } from './files-preview.js'
import { FileTabs } from './files-tabs.js'
import { countVisible, FileTree, type SessionChange } from './files-tree.js'
import { projectionOpenings } from './projection-opening.js'
import { observeChangesCount } from './tab-counts.js'
import { useDirectoryListings } from './use-directory-listings.js'
import { useWorkspaceReadVisibility } from './use-workspace-read-visibility.js'

/** At this panel width the tree moves beside the preview instead of above it. */
export const FILES_SPLIT_WIDTH = 640
export const TREE_DEFAULT = 250
const TREE_MIN = 160
const PREVIEW_MIN = 280
export const TREE_WIDTH_KEY = 'agnes.workbench.files.treeWidth'
export const WRAP_KEY = 'agnes.workbench.files.wrap'
/** Open files are remembered per session; the file contents themselves are never stored. */
export const FILE_TABS_KEY = (sessionId: string) => `agnes.workbench.files.tabs.${sessionId}`
export const MAX_FILE_TABS = 20

type PreviewPosition = {
  session: Session | undefined
  root: string | undefined
}
type PreviewAuthority = { position: PreviewPosition; readiness: SessionReadiness | undefined }
type FileRecord = { authority: PreviewAuthority; scope: symbol | undefined } & (
  | { file: SessionWorkspaceReadResult }
  | { error: string }
)
const noSubscription = () => () => {}
const noSnapshot = () => undefined
const emptyChanges: ReadonlyMap<string, SessionChange> = new Map()

function completeRevision(path: string, file: SessionWorkspaceReadResult): string | undefined {
  if (
    file.path === path &&
    !path.includes('\\') &&
    !path.includes('\0') &&
    !/^[A-Za-z]:/u.test(path) &&
    path.split('/').every((part) => part && part !== '.' && part !== '..') &&
    file.binary === false &&
    file.truncated === false &&
    typeof file.text === 'string' &&
    file.revision.length === 64 &&
    /^[0-9a-f]+$/u.test(file.revision)
  )
    return file.revision
}

type StoredTabs = {
  tabs: string[]
  active: string
  modes: Record<string, FileViewMode>
}

/** Layout preferences are per browser; storage that throws or is absent leaves the defaults. */
function stored(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
function store(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    /* the preference lasts for this panel only */
  }
}
function storedWidth(): number {
  const value = Number(stored(TREE_WIDTH_KEY))
  return Number.isFinite(value) && value >= TREE_MIN ? value : TREE_DEFAULT
}

/**
 * Stored tabs are untrusted: keep strings only, drop duplicates, cap the list and fall the active tab
 * back into it. A path that lost read access is kept and shows its read error; restoring grants nothing.
 */
function readStoredTabs(sessionId: string): StoredTabs | undefined {
  const raw = stored(FILE_TABS_KEY(sessionId))
  if (!raw) return undefined
  try {
    const value = JSON.parse(raw) as { tabs?: unknown; active?: unknown; modes?: unknown }
    const tabs = Array.isArray(value.tabs)
      ? [
          ...new Set(
            value.tabs
              .filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
              .slice(0, MAX_FILE_TABS),
          ),
        ]
      : []
    if (!tabs.length) return undefined
    const active =
      typeof value.active === 'string' && tabs.includes(value.active) ? value.active : (tabs[0] ?? '')
    const modes: Record<string, FileViewMode> = {}
    if (value.modes && typeof value.modes === 'object' && !Array.isArray(value.modes)) {
      const entries = value.modes as Record<string, unknown>
      for (const path of tabs) {
        const mode = entries[path]
        if (mode === 'source' || mode === 'preview') modes[path] = mode
      }
    }
    return { tabs, active, modes }
  } catch {
    return undefined
  }
}
function storeTabs(sessionId: string, value: StoredTabs) {
  try {
    localStorage.setItem(FILE_TABS_KEY(sessionId), JSON.stringify(value))
  } catch {
    /* the tabs last for this panel only */
  }
}

/** A path outside the workspace is absolute: no folder rows in the tree hold it. */
function outsideTree(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(path)
}

/** The folder rows that hold a workspace-relative path, outermost first. */
function treeFolders(path: string): string[] {
  if (!path || outsideTree(path)) return []
  const parts = path.split('/').filter(Boolean)
  return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/'))
}

/** Two open files with the same name are told apart by their parent folder. */
function tabNames(tabs: readonly string[]): Map<string, string> {
  const segments = new Map(tabs.map((path) => [path, path.split(/[\\/]/u).filter(Boolean)]))
  const counts = new Map<string, number>()
  for (const parts of segments.values()) {
    const name = parts.at(-1) ?? ''
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return new Map(
    [...segments].map(([path, parts]) => {
      const name = parts.at(-1) ?? path
      const parent = parts.at(-2)
      return [path, (counts.get(name) ?? 0) > 1 && parent ? `${parent}/${name}` : name] as const
    }),
  )
}

/** The panel's own width, not the window's: the dock can be dragged or expanded independently. */
function usePanelWidth() {
  const [element, setElement] = useState<HTMLElement | null>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    if (!element) return
    setWidth(element.getBoundingClientRect().width)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => entry && setWidth(entry.contentRect.width))
    observer.observe(element)
    return () => observer.disconnect()
  }, [element])
  return [element, setElement, width] as const
}

export function FilesPanel({ context, headerId }: { context: UiExtensionContext; headerId?: string }) {
  const [header, setHeader] = useState<HTMLElement | null>(null)
  useEffect(() => {
    setHeader(headerId ? document.getElementById(headerId) : null)
  }, [headerId])
  const { session, timeline, mention, workspace, panelVisible = true } = panelContext(context)
  const { t } = context
  useSyncExternalStore(fileViewerActions.subscribe, fileViewerActions.getSnapshot)
  const readsVisible = useWorkspaceReadVisibility(panelVisible)
  const authority = useMemo(() => ({ session, root: workspace?.path }), [session, workspace?.path])
  const opening = timeline && projectionOpenings.get(timeline)
  const filePosition = useMemo(() => ({ ...authority, opening }), [authority, opening])
  const readinessStore = context.session?.readiness
  const readiness = useSyncExternalStore(
    readinessStore?.subscribe ?? noSubscription,
    readinessStore?.getSnapshot ?? noSnapshot,
  )
  const previewAuthority = useMemo(() => ({ position: filePosition, readiness }), [filePosition, readiness])
  const [tabs, setTabs] = useState<string[]>([])
  const [active, setActive] = useState('')
  const [records, setRecords] = useState<ReadonlyMap<string, FileRecord>>(() => new Map())
  const [modes, setModes] = useState<Record<string, FileViewMode>>({})
  // Session id whose saved tabs were loaded: persistence must not write the pre-restore empty list.
  const [restoredFor, setRestoredFor] = useState('')
  const [limit, setLimit] = useState(false)
  const [marks, setMarks] = useState<{
    position: typeof filePosition
    scope: symbol | null | undefined
    files: ReadonlyMap<string, SessionChange>
  }>()
  const [refresh, setRefresh] = useState(0)
  const [reread, setReread] = useState(0)
  const [query, setQuery] = useState('')
  const [rules, setRules] = useState(false)
  const [wrap, setWrap] = useState(() => stored(WRAP_KEY) === 'true')
  const [treeWidth, setTreeWidth] = useState(storedWidth)
  const [panel, ref, width] = usePanelWidth()
  const activeIndex = tabs.indexOf(active)
  const split = activeIndex >= 0 && width >= FILES_SPLIT_WIDTH
  const maxTree = Math.max(TREE_MIN, width - PREVIEW_MIN)
  const shownWidth = Math.min(Math.max(treeWidth, TREE_MIN), maxTree)
  // Scroll offsets stay in memory only: a page reload changes the text height they would point into.
  const scroll = useRef<Record<string, number>>({})
  // A tab click or close moves focus once its DOM update has committed; the tree is the fallback.
  const focusAfter = useRef<string | 'tree' | null>(null)
  useLayoutEffect(() => {
    if (split) panel?.style.setProperty('--workbench-tree-width', `${shownWidth}px`)
    else panel?.style.removeProperty('--workbench-tree-width')
  }, [panel, split, shownWidth])
  const version = timeline?.upto
  const restored = restoredFor === session?.id
  const { directories, expanded, setExpanded, loading, error, retry } = useDirectoryListings(
    filePosition,
    refresh,
    version,
    readsVisible && restored,
  )
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new session resets the tree and restores its saved tabs.
  useEffect(() => {
    if (!session) return
    const saved = readStoredTabs(session.id)
    // The restored tab is highlighted only when its folders are open, so reveal its row as well.
    setExpanded(['', ...treeFolders(saved?.active ?? '')])
    setQuery('')
    setTabs(saved?.tabs ?? [])
    setActive(saved?.active ?? '')
    setModes(saved?.modes ?? {})
    setLimit(false)
    scroll.current = {}
    setRestoredFor(session.id)
  }, [session?.id])
  // Only the tab list, the active tab and the view modes are stored; reads and errors are not.
  useEffect(() => {
    if (!session || restoredFor !== session.id) return
    storeTabs(session.id, { tabs, active, modes })
  }, [session, restoredFor, tabs, active, modes])
  const openPath = useCallback(
    (path: string) => {
      if (!path) return
      if (tabs.includes(path)) {
        setActive(path)
        return
      }
      if (tabs.length >= MAX_FILE_TABS) {
        setLimit(true)
        return
      }
      setLimit(false)
      setTabs([...tabs, path])
      setActive(path)
    },
    [tabs],
  )
  // A file chip asks for a path: open its folders and show the file tab, or open the folder itself.
  const requested = context.selection as { path?: unknown; directory?: unknown } | undefined
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new request opens its folders and tab once.
  useEffect(() => {
    if (!session || typeof requested?.path !== 'string') return
    const path = requested.path
    // Outside the workspace only the read is tried; the workspace's visibility rules answer it.
    const parts = outsideTree(path) ? [] : path.split('/').filter(Boolean)
    const folders = parts.slice(0, requested.directory === true ? parts.length : -1)
    const ancestors = folders.map((_, index) => folders.slice(0, index + 1).join('/'))
    setQuery('')
    setExpanded((paths) => [...new Set([...paths, ...ancestors])])
    if (requested.directory !== true) openPath(path)
  }, [session, requested])
  // Only the active tab re-reads on refresh, retry and ledger changes; the others re-read when activated.
  const read = useMemo(
    () => ({ authority: previewAuthority, path: active, refresh, reread, version, t }),
    [previewAuthority, active, refresh, reread, version, t],
  )
  const attempt = useRef<{
    read: typeof read
    controller: AbortController
    scope: symbol | null | undefined
    finished: boolean
  }>()
  const [retryFor, setRetryFor] = useState<PreviewAuthority>()
  const scopeSource = useMemo(() => fileReadScope(session), [session])
  const subscribeScope = useCallback(
    (changed: () => void) => {
      if (!session) return noSubscription()
      return scopeSource.subscribe(() => {
        const next = scopeSource.snapshot()
        const previous = attempt.current
        if (
          previous?.read.authority.position.session === session &&
          previous.scope !== next &&
          !previous.finished
        )
          previous.controller.abort()
        changed()
      })
    },
    [session, scopeSource],
  )
  const scope = useSyncExternalStore(subscribeScope, scopeSource.snapshot, noSnapshot)
  const changes = marks?.position === filePosition && marks.scope === scope ? marks.files : emptyChanges
  // biome-ignore lint/correctness/useExhaustiveDependencies: manual refresh requests current marks.
  useLayoutEffect(() => {
    if (!readsVisible || !session || session.closed || scope === null) return
    const { root, opening } = filePosition
    const controller = new AbortController()
    const { signal } = controller
    const isCurrent = () => !signal.aborted && scopeSource.snapshot() === scope
    const count =
      typeof session.workspaceChangeSummary === 'function'
        ? observeChangesCount({ session, root, upto: version ?? 0, opening, scope }, signal)
        : undefined
    const readMarks = async () => {
      if (typeof session.workspaceChangeSummary === 'function') {
        const summary = await session.workspaceChangeSummary('marks', { signal })
        return summary.mode === 'marks' ? summary : undefined
      }
      if (typeof session.workspaceChanges === 'function')
        return await session.workspaceChanges({ scope: 'session' }, { signal })
    }
    void readMarks()
      .then((result) => {
        if (!isCurrent()) return
        setMarks(
          result && {
            position: filePosition,
            scope,
            files: new Map(
              result.files.map(({ path, kind, added, removed }) => [
                path,
                {
                  kind,
                  ...(added === undefined ? {} : { added }),
                  ...(removed === undefined ? {} : { removed }),
                },
              ]),
            ),
          },
        )
        if (result && 'mode' in result) count?.accept(result.count)
      })
      .catch((cause) => {
        if (!isCurrent()) return
        setMarks(undefined)
        count?.refuse(cause)
      })
    return () => controller.abort()
  }, [filePosition, session, scope, scopeSource, refresh, version, readsVisible])
  const savedRecord = records.get(active)
  const record =
    savedRecord?.authority === previewAuthority && savedRecord.scope === scope ? savedRecord : undefined

  // Scope publication retires every copy before paint, including those on inactive tabs.
  useLayoutEffect(() => {
    const previous = attempt.current
    if (previous?.read.authority === previewAuthority && previous.scope !== scope) {
      if (!previous.finished) previous.controller.abort()
      setRetryFor(previewAuthority)
    }
    setRecords((previous) => {
      const current = [...previous].filter(
        ([, value]) => value.authority === previewAuthority && value.scope === scope,
      )
      return current.length === previous.size ? previous : new Map(current)
    })
  }, [previewAuthority, scope])
  // biome-ignore lint/correctness/useExhaustiveDependencies: sample the cached file at dispatch; a read result or scope publication is never a read trigger.
  useLayoutEffect(() => {
    const { path, t, authority } = read
    const { session, root } = authority.position
    const { readiness } = authority
    if (!session || !path || !readsVisible || !restored || session.closed) return
    const startingScope = scopeSource.snapshot()
    const previous = attempt.current
    if (previous?.read === read && (previous.finished || previous.scope !== startingScope)) return
    if (readiness && (readiness.status !== 'ready' || readiness.sessionId !== session.id)) return
    const controller = new AbortController()
    const { signal } = controller
    const current = { read, controller, scope: startingScope, finished: false }
    attempt.current = current
    if (startingScope === null) {
      current.finished = true
      setRetryFor(authority)
      return
    }
    setRetryFor(undefined)
    const revision =
      startingScope !== undefined &&
      (root || session.cwd) &&
      record &&
      'file' in record &&
      record.scope === startingScope
        ? completeRevision(path, record.file)
        : undefined
    const isCurrent = () =>
      attempt.current === current &&
      !signal.aborted &&
      !session.closed &&
      scopeSource.snapshot() === startingScope &&
      readinessStore?.getSnapshot() === readiness
    if (record && 'error' in record)
      setRecords((previous) => {
        const next = new Map(previous)
        next.delete(path)
        return next
      })

    void (async () => {
      try {
        const pending =
          revision && typeof session.workspaceReadIfChanged === 'function'
            ? session.workspaceReadIfChanged(path, revision, { signal })
            : session.workspaceRead(path, { signal }).then((file) => ({ unchanged: false as const, file }))
        const result = await pending
        if (!isCurrent()) return
        if (result.unchanged && (!revision || result.path !== path || result.revision !== revision))
          throw new Error('Workspace revalidation result does not match the file read')
        current.finished = true
        setRecords((previous) => {
          if (!isCurrent()) return previous
          if (!result.unchanged)
            return new Map(previous).set(path, {
              authority,
              scope: startingScope,
              file: result.file,
            })
          const retained = previous.get(path)
          if (
            retained?.authority === authority &&
            retained.scope === startingScope &&
            'file' in retained &&
            retained.file.revision === revision
          )
            return previous
          return new Map(previous).set(path, { authority, scope: startingScope, error: t('workbench.error') })
        })
      } catch (cause) {
        // A failed read cannot establish continuing visibility (including deletion/revocation).
        if (!isCurrent()) return
        current.finished = true
        const error = appServerErrorMessage(cause, document.documentElement.lang) ?? t('workbench.error')
        setRecords((previous) =>
          isCurrent() ? new Map(previous).set(path, { authority, scope: startingScope, error }) : previous,
        )
      }
    })()
    return () => {
      if (!current.finished) controller.abort()
    }
  }, [read, readinessStore, readsVisible, restored, scopeSource])
  // The closed tab's neighbour takes focus; closing the last tab returns focus to the file tree.
  useLayoutEffect(() => {
    const target = focusAfter.current
    if (target === null) return
    focusAfter.current = null
    if (target === 'tree') {
      panel?.querySelector<HTMLElement>('[data-testid="workspace-file"]')?.focus()
      return
    }
    const element = [...(panel?.querySelectorAll<HTMLElement>('[data-testid="file-tab"]') ?? [])].find(
      (tab) => tab.dataset.path === target,
    )
    element?.querySelector<HTMLElement>('[data-testid="file-tab-select"]')?.focus()
    // No dependency list: a queued focus request is applied once the DOM of the commit above exists.
  })
  const mentionFolder = useCallback((path: string) => mention(path, true), [mention])
  const toggleFolder = useCallback(
    (path: string) =>
      setExpanded((paths) =>
        paths.includes(path)
          ? paths.filter((value) => value !== path && !value.startsWith(`${path}/`))
          : [...paths, path],
      ),
    [setExpanded],
  )
  const visible = useMemo(() => countVisible(directories, expanded, query), [directories, expanded, query])
  if (!session) return <SettingsState tone="empty">{t('workbench.session')}</SettingsState>
  const activatePath = (path: string) => {
    if (tabs.includes(path)) setActive(path)
  }
  const closePath = (path: string) => {
    const index = tabs.indexOf(path)
    if (index < 0) return
    const remaining = tabs.filter((entry) => entry !== path)
    const neighbour = remaining[index] ?? remaining[index - 1] ?? ''
    focusAfter.current = neighbour || 'tree'
    setLimit(false)
    setTabs(remaining)
    setRecords((previous) => {
      const next = new Map(previous)
      next.delete(path)
      return next
    })
    setModes((previous) => {
      const next = { ...previous }
      delete next[path]
      return next
    })
    delete scroll.current[path]
    if (active === path) setActive(neighbour)
  }
  const showMode = (mode: FileViewMode) => {
    if (!active) return
    setModes((previous) => ({ ...previous, [active]: mode }))
  }
  const rememberScroll = (top: number) => {
    if (active) scroll.current[active] = top
  }
  const rereadActive = () => setReread((value) => value + 1)
  const resize = (next: number, persist: boolean) => {
    const value = Math.round(Math.min(Math.max(next, TREE_MIN), maxTree))
    setTreeWidth(value)
    if (persist) store(TREE_WIDTH_KEY, String(value))
  }
  const toggleWrap = () =>
    setWrap((value) => {
      store(WRAP_KEY, String(!value))
      return !value
    })
  const root = directories['']
  const names = tabNames(tabs)
  return (
    <section
      ref={ref}
      className={`workbench-files${activeIndex >= 0 ? ' workbench-files-previewing' : ''}`}
      data-layout={split ? 'split' : 'stacked'}
      data-testid="files-panel"
      aria-label={t('workbench.files.title')}
    >
      {header &&
        createPortal(
          <>
            <Button
              type="text"
              size="small"
              title={t('workbench.files.refresh')}
              aria-label={t('workbench.files.refresh')}
              aria-busy={loading}
              onClick={() => setRefresh((value) => value + 1)}
            >
              <Icon name="refresh-cw" />
            </Button>
            <Menu
              label={t('workbench.files.more')}
              trigger={
                <IconButton name="ellipsis" label={t('workbench.files.more')} data-testid="files-more" />
              }
              items={[
                {
                  id: 'rules',
                  label: t('workbench.files.scope'),
                  testId: 'files-rules',
                  onSelect: () => setRules((value) => !value),
                },
                {
                  id: 'wrap',
                  label: t(wrap ? 'workbench.files.wrapOff' : 'workbench.files.wrapOn'),
                  testId: 'files-wrap',
                  onSelect: toggleWrap,
                },
              ]}
            />
          </>,
          header,
        )}
      {error !== undefined && (
        <SettingsState tone="error">
          {error || t('workbench.error')}
          <Button size="small" onClick={retry}>
            {t('workbench.retry')}
          </Button>
        </SettingsState>
      )}
      <div className="workbench-files-body">
        <div className="workbench-files-tree" data-testid="files-tree">
          <SearchBar
            className="workbench-files-filter"
            label={t('workbench.files.filter')}
            placeholder={t('workbench.files.filter')}
            value={query}
            onChange={setQuery}
            inputProps={{ 'data-testid': 'files-filter' }}
          />
          <div className="workbench-tree-scroll">
            <FileTree
              directories={directories}
              expanded={expanded}
              selected={active}
              query={query}
              changes={changes}
              t={t}
              select={openPath}
              mentionFolder={mentionFolder}
              toggle={toggleFolder}
            />
            {query.trim() && root && visible === 0 && (
              <p className="workbench-files-note" role="status">
                {t('workbench.files.noMatch')}
              </p>
            )}
            {root?.entries.length === 0 && (
              <EmptyState
                icon={<Icon name="folder" size={48} />}
                title={t('workbench.files.empty')}
                description={t('workbench.files.emptyHelp')}
              />
            )}
          </div>
          <footer className="workbench-files-footer">
            {Object.values(directories).some((value) => value.truncated) && (
              <p role="status" data-testid="files-truncated">
                {t('workbench.files.truncated')}
              </p>
            )}
            {root?.gitStatus === 'unavailable' && <p role="status">{t('workbench.git.unavailable')}</p>}
            <p className="workbench-files-summary">
              <span>{t('workbench.files.summary', { count: visible })}</span>
            </p>
            {rules && (
              <p className="workbench-files-rules" data-testid="files-rules-text">
                {t('workbench.files.ignore')}
              </p>
            )}
          </footer>
        </div>
        {split && (
          // biome-ignore lint/a11y/useSemanticElements: a focusable splitter is a separator with a value, not an <hr>.
          <div
            className="workbench-files-divider"
            role="separator"
            aria-orientation="vertical"
            aria-label={t('workbench.files.resize')}
            title={t('workbench.files.resizeHint')}
            aria-valuemin={TREE_MIN}
            aria-valuemax={maxTree}
            aria-valuenow={shownWidth}
            tabIndex={0}
            data-testid="files-divider"
            onDoubleClick={() => resize(TREE_DEFAULT, true)}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
              event.preventDefault()
              resize(shownWidth + (event.key === 'ArrowLeft' ? -16 : 16), true)
            }}
            onPointerDown={(event) => {
              event.preventDefault()
              const element = event.currentTarget
              element.setPointerCapture?.(event.pointerId)
              const origin = event.clientX
              const start = shownWidth
              element.dataset.dragging = 'true'
              let last = start
              const move = (next: PointerEvent) => {
                last = start + next.clientX - origin
                resize(last, false)
              }
              const end = (event: PointerEvent) => {
                delete element.dataset.dragging
                resize(event.type === 'pointerup' ? start + event.clientX - origin : last, true)
                element.removeEventListener('pointermove', move)
                element.removeEventListener('pointerup', end)
                element.removeEventListener('pointercancel', end)
              }
              element.addEventListener('pointermove', move)
              element.addEventListener('pointerup', end)
              element.addEventListener('pointercancel', end)
            }}
          />
        )}
        {activeIndex >= 0 && (
          <div className="workbench-file-pane" data-testid="file-pane">
            <FileTabs
              tabs={tabs}
              active={active}
              t={t}
              label={(path) => names.get(path) ?? path}
              closeLabel={(path) => t('workbench.files.tabs.close', { name: names.get(path) ?? path })}
              activate={activatePath}
              close={closePath}
            />
            {limit && (
              <p className="workbench-files-note" role="status" data-testid="files-tabs-limit">
                {t('workbench.files.tabs.limit', { count: MAX_FILE_TABS })}
              </p>
            )}
            <section
              className="workbench-file-preview"
              id="workbench-file-panel"
              aria-label={t('workbench.files.preview')}
            >
              <FilePreview
                context={context}
                path={active}
                file={record && 'file' in record ? record.file : undefined}
                error={
                  record && 'error' in record
                    ? record.error
                    : !record && retryFor === previewAuthority
                      ? t('workbench.error')
                      : ''
                }
                retry={rereadActive}
                change={changes.get(active)}
                workspace={workspace?.name}
                wrap={wrap}
                mention={mention}
                mode={modes[active] ?? 'source'}
                onModeChange={showMode}
                scrollTop={scroll.current[active] ?? 0}
                onScroll={rememberScroll}
              />
            </section>
          </div>
        )}
      </div>
    </section>
  )
}
