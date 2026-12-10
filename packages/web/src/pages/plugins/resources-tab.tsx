import type { SkillScanReport } from '@agnes/protocol'
import type { ResourceAdminMount } from '@agnes/resource-control-web/admin'
import {
  Banner,
  Button,
  Icon,
  Menu,
  setResourcePackageNames,
  setResourceSkillRunner,
  usePushStack,
  useUiText,
} from '@agnes/web-ui'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { usePageProgress } from './admin-view.js'
import { type HostedOpen, HostedPage, useHostedDialog } from './hosted-pages.js'
import { PLUGIN_ACTIONS_NAMESPACE, pluginActionsCatalog } from './polish-locale.js'
import { pluginPage, pluginPageId } from './route.js'
import { SkillFolders } from './skill-folders.js'
import { SkillRunPage } from './skill-run.js'

type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string

function hasNativeRaf(): boolean {
  return (
    typeof requestAnimationFrame === 'function' &&
    typeof document !== 'undefined' &&
    typeof navigator === 'object' &&
    !/jsdom|HappyDOM/i.test(navigator.userAgent) &&
    document.visibilityState !== 'hidden' &&
    /\[native code\]/.test(Function.prototype.toString.call(requestAnimationFrame))
  )
}

/**
 * Skills and MCP servers. The resource controller owns the list, the detail and the add-server
 * dialog; this tab lends it a list, a status line and the two toolbar buttons it drives.
 */
export function ResourcesTab({
  tab,
  t,
  workspaceId: sessionWorkspaceId,
  canSave,
  packageName,
  packageRevision,
  active = true,
  actionsHost,
  onSkillsChanged,
}: {
  tab: 'skills' | 'mcp'
  active?: boolean
  actionsHost?: HTMLElement | null
  t: Text
  workspaceId: string | undefined
  canSave: boolean
  /** The display name of an installed plugin, so a skill row can say where it comes from. */
  packageName(id: string): string | undefined
  packageRevision?: unknown
  onSkillsChanged?: () => void
}) {
  // MCP resources belong to the profile; only Skills follow the session workspace.
  const workspaceId = tab === 'skills' ? sessionWorkspaceId : undefined
  const { t: actionText } = useUiText(PLUGIN_ACTIONS_NAMESPACE, pluginActionsCatalog)
  const skillQuery = useRef<string>()
  const addControl = useRef<HTMLButtonElement>(null)
  const skillActions = useRef<HTMLDivElement>(null)
  const visible = useRef(active)
  visible.current = active

  const names = useRef(packageName)
  names.current = packageName
  const skillsChanged = useRef(onSkillsChanged)
  skillsChanged.current = onSkillsChanged
  const initialReportSeen = useRef(false)
  // A skill that is on can be run in a new session from its row's menu (this replaces Run skill in settings).
  const pages = usePushStack()
  const openPage = useRef(pages.open)
  openPage.current = pages.open
  useEffect(() => {
    if (!active || tab !== 'skills') return
    setResourcePackageNames((id) => names.current(id))
    setResourceSkillRunner((name) => openPage.current(pluginPageId({ kind: 'run', id: name })))
    return () => {
      setResourcePackageNames(undefined)
      setResourceSkillRunner(undefined)
    }
  }, [active, tab])
  const list = useRef<HTMLElement>(null)
  const notice = useRef<HTMLParagraphElement>(null)
  const refresh = useRef<HTMLButtonElement>(null)
  const create = useRef<HTMLButtonElement>(null)
  const mounted = useRef<ResourceAdminMount>()
  const scope = useRef({ tab, workspaceId, packageRevision })
  if (
    scope.current.tab !== tab ||
    scope.current.workspaceId !== workspaceId ||
    scope.current.packageRevision !== packageRevision
  )
    scope.current = { tab, workspaceId, packageRevision }
  const [scanReport, setScanReport] = useState<SkillScanReport>()
  const [failed, setFailed] = useState(false)
  // The controller's first read has finished: a link to one resource can be followed from here.
  const [loadedScope, setLoadedScope] = useState<typeof scope.current>()
  const loaded = loadedScope === scope.current
  // Adding an MCP server needs only a finished read of this tab's list, which connects the API
  // client. A new package revision re-syncs that list in the background; withdrawing the add
  // controls meanwhile would silently drop a click on them.
  const creatable = loadedScope?.tab === tab && loadedScope.workspaceId === workspaceId
  usePageProgress(active && !loaded && !failed)
  useEffect(() => {
    let alive = true
    void import('@agnes/resource-control-web/admin').then(
      ({ mountResourceAdmin }) => {
        if (!alive || !list.current || !notice.current || !refresh.current || !create.current) return
        const current = scope.current
        const actionSlot = actionsHost && skillActions.current
        mounted.current = mountResourceAdmin({
          tab: current.tab,
          active: visible.current,
          ...(actionSlot ? { renderActions: (actions) => createPortal(actions, actionSlot) } : {}),
          ...(skillQuery.current !== undefined ? { initialSkillQuery: skillQuery.current } : {}),
          onSkillQuery: (query) => {
            skillQuery.current = query
          },

          onSkillScanReport: (report) => {
            if (!alive) return
            setScanReport(report)
            if (initialReportSeen.current) skillsChanged.current?.()
            else initialReportSeen.current = true
          },
          ...(current.workspaceId ? { workspaceId: current.workspaceId } : {}),
          surface: {
            list: list.current,
            notice: notice.current,
            refresh: refresh.current,
            create: create.current,
          },
        })
        void mounted.current.ready.finally(() => {
          if (!alive) return
          const latest = scope.current
          if (latest === current) {
            setLoadedScope(current)
            return
          }
          const controller = mounted.current
          if (!controller) return
          void controller
            .sync(
              latest.workspaceId ? { tab: latest.tab, workspaceId: latest.workspaceId } : { tab: latest.tab },
            )
            .finally(() => {
              if (alive) setLoadedScope(latest)
            })
        })
      },
      () => {
        if (alive) setFailed(true)
      },
    )
    return () => {
      alive = false
      const leaving = mounted.current
      mounted.current = undefined
      // The controller unmounts its regions synchronously; let this commit finish first.
      queueMicrotask(() => leaving?.dispose())
    }
  }, [actionsHost])
  useEffect(() => {
    if (active && hasNativeRaf()) {
      const frame = requestAnimationFrame(() => {
        if (visible.current === active) mounted.current?.setActive?.(active)
      })
      return () => cancelAnimationFrame(frame)
    }
    queueMicrotask(() => {
      if (visible.current === active) mounted.current?.setActive?.(active)
    })
  }, [active])
  useEffect(() => {
    let current = true
    const requestedScope = scope.current
    if (requestedScope.packageRevision !== packageRevision) return
    const run = () => {
      const controller = mounted.current
      if (current && controller)
        void controller.sync(workspaceId ? { tab, workspaceId } : { tab }).then(() => {
          if (current) setLoadedScope(requestedScope)
        })
    }
    // Defer resource-region reconciliation past the tab switch paint frame so tab motion stays smooth.
    if (typeof requestAnimationFrame !== 'undefined') {
      const frame = requestAnimationFrame(run)
      return () => {
        current = false
        cancelAnimationFrame(frame)
      }
    }
    queueMicrotask(run)
    return () => {
      current = false
    }
  }, [tab, workspaceId, packageRevision])
  const kind = tab === 'skills' ? 'skill' : 'mcp'
  const detail = useHostedDialog({
    id: 'resource-detail',
    enabled: active,
    ready: loaded,
    owns: (segment) => pluginPage(segment)?.kind === kind,
    pageOf: (host) => pluginPageId({ kind, id: host.dataset.resourceId ?? '' }),
    open: (segment): HostedOpen => {
      const page = pluginPage(segment)
      if (!mounted.current || !loaded) return 'pending'
      if (page?.kind !== kind) return 'missing'
      mounted.current.select(page.id)
      // A resource that is not in the list does not open: leave its page instead of showing nothing.
      return document.querySelector<HTMLDialogElement>('#resource-detail')?.open ? 'opened' : 'missing'
    },
  })
  const form = useHostedDialog({
    id: 'mcp-dialog',
    returnFocus: () => addControl.current ?? create.current,
    enabled: active,
    ready: loaded,
    owns: (segment) => tab === 'mcp' && segment === 'add-mcp',
    pageOf: () => 'add-mcp',
    open: (): HostedOpen => {
      if (!loaded) return 'pending'
      if (!create.current || create.current.disabled) return 'missing'
      create.current.click()
      return 'opened'
    },
  })
  const title = (segment: string) =>
    segment === 'add-mcp'
      ? (document.getElementById('mcp-dialog-title')?.textContent ?? t('mcp.add'))
      : (detail?.getAttribute('aria-label') ?? '')
  return (
    <div className="plugins-page-resources" data-resource-tab={tab}>
      {tab === 'skills' &&
        actionsHost &&
        createPortal(
          <div ref={skillActions} className="plugins-page-skill-action-slot" hidden={!active} />,
          actionsHost,
        )}
      {pages.stack
        .filter((segment) => (tab === 'mcp' && segment === 'add-mcp') || pluginPage(segment)?.kind === kind)
        .map((segment) => (
          <HostedPage
            key={segment}
            segment={segment}
            host={segment === 'add-mcp' ? form : detail}
            title={title(segment)}
          />
        ))}
      {failed && <Banner tone="error">{t('resource.failed')}</Banner>}
      <div className="plugins-page-toolbar" data-kind="mcp" hidden={tab !== 'mcp' || !!actionsHost}>
        <p className="agnes-settings-page-description">{t('mcp.description')}</p>
        <div className="resource-toolbar-actions">
          <Button ref={refresh} htmlType="button" size="small" hidden>
            {t('mcp.refreshSkills')}
          </Button>
          <Button
            ref={create}
            htmlType="button"
            appearance="primary"
            data-testid="mcp-create"
            disabled={!creatable || !canSave}
            icon={<Icon name="plus" />}
          >
            {t('mcp.add')}
          </Button>
        </div>
      </div>
      {active &&
        tab === 'mcp' &&
        actionsHost &&
        createPortal(
          <Menu
            label={actionText('tools')}
            trigger={
              <Button
                ref={addControl}
                data-testid="mcp-actions"
                appearance="primary"
                icon={<Icon name="plus" />}
                disabled={!creatable || !canSave}
                className="plugins-page-primary"
              >
                {actionText('tools')}
              </Button>
            }
            items={[
              {
                id: 'tool',
                label: actionText('addTool'),
                testId: 'mcp-add-service-action',
                onSelect: () => {
                  if (hasNativeRaf()) requestAnimationFrame(() => create.current?.click())
                  else create.current?.click()
                },
              },
              {
                id: 'preset',
                label: actionText('preset'),
                testId: 'mcp-add-preset-action',
                onSelect: () => {
                  if (hasNativeRaf()) requestAnimationFrame(() => mounted.current?.openMcpPreset())
                  else mounted.current?.openMcpPreset()
                },
              },
            ]}
          />,
          actionsHost,
        )}
      <p ref={notice} className="admin-notice" role="status" aria-live="polite" hidden />
      <section ref={list} className="plugin-list" aria-live="polite" />
      {tab === 'skills' && (
        <SkillFolders
          key={workspaceId ?? 'user'}
          t={t}
          canSave={canSave && loaded}
          scanReport={scanReport}
          onSaved={async () => {
            if (!mounted.current) throw new Error('Resource admin is not connected.')
            return mounted.current.scanSkills()
          }}
        />
      )}
      {pages.stack.map((segment) => {
        const page = pluginPage(segment)
        return active && tab === 'skills' && page?.kind === 'run' ? (
          <SkillRunPage key={segment} name={page.id} t={t} />
        ) : null
      })}
    </div>
  )
}
