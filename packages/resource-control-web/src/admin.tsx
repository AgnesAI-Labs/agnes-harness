import type {
  McpServerDescriptor,
  ResourceOperation,
  ResourceOperationReceipt,
  SkillDescriptor,
  SkillRootStatus,
  SkillScanReport,
} from '@agnes/protocol'
import {
  type ConfirmController,
  createConfirmController,
  createDocumentLocaleSource,
  createUiTranslator,
  isPageDialog,
  type LocaleTranslator,
  McpDetailContent,
  RESOURCE_DETAIL_LOCALE_NAMESPACE,
  RESOURCE_LIST_LOCALE_NAMESPACE,
  type ResourceDetailAction,
  ResourceListContent,
  type ResourceProgress,
  ResourceRoots,
  renderRegion,
  resourceDesiredEnabled,
  resourceDetailLocaleCatalog,
  resourceFailureKey,
  resourceFailureLabel,
  resourceListLocaleCatalog,
  SkillDetailContent,
  showDialogHost,
  UiLocaleProvider,
  type UiLocaleSource,
  unmountRegion,
} from '@agnes/web-ui'
import { $, type ResourceNotice, renderNotice } from './admin-dom.js'
import type { ResourceAdminMount, ResourceAdminOptions, ResourceScope, Tab } from './admin-options.js'
import { resourceAdminError as errorOf, ResourceAdminApi, ResourceAdminApiError } from './api.js'
import { RESOURCE_ADMIN_LOCALE_NAMESPACE, resourceAdminLocaleCatalog } from './locales/admin.js'
import { authorizeFromDetail } from './mcp-authorize.js'
import { writeMcpDefinition } from './mcp-definition-fields.js'
import { mcpReviewHandler } from './mcp-detail.js'
import { readMcpStatus, readMcpTools } from './mcp-detail-status.js'
import {
  createMcpForm,
  createMcpPickers,
  focusMcpDialog,
  keepToolDisclosure,
  McpFormValidationError,
  sandboxProfileOf,
  saveToolDisclosure,
  scheduleMcpWarm,
  syncMcpTransport,
} from './mcp-form.js'
import { mountMcpPresets } from './mcp-presets.js'
import { pollResourceOperation, watchResourcePanel } from './mcp-refresh.js'
import { mountMcpWizard } from './mcp-wizard.js'
import { type ResourceCompletion, ResourcePageFeedback } from './operation-feedback.js'
import { resourceActionMenu, skillDetailActions } from './skill-actions.js'
import { isSkillScanScopeError, normalizeWorkspaceId, SkillScanController } from './skill-scan.js'
import { SkillsPage } from './skills-page.js'

export { registerSkillPagePanels, type SkillPagePanels } from './skills-page.js'

import { type ResourceAdminSurface, renderSettingsChrome } from './settings-chrome.js'
import type { ResourceAdminContext } from './types.js'

export type { ResourceAdminSurface } from './settings-chrome.js'

let detail!: HTMLDialogElement
let dialog!: HTMLDialogElement
let form!: HTMLFormElement
let mcpTransport!: HTMLSelectElement
let mcpSecretKind!: HTMLSelectElement
let mcpForm!: ReturnType<typeof createMcpForm>
let mcpPickers: ReturnType<typeof createMcpPickers> | undefined
let mcpWizard: ReturnType<typeof mountMcpWizard> | undefined
let mcpPresets: ReturnType<typeof mountMcpPresets> | undefined
// The lists have independent lifetimes. Only the foreground list may use the shared dialogs.
let activePage: ResourceAdminPage | undefined
let releaseControls: (() => void) | undefined
let ensureMcpControls: (() => void) | undefined

export type { ResourceAdminMount, ResourceAdminOptions, ResourceScope } from './admin-options.js'

type Item = SkillDescriptor | McpServerDescriptor
type ResourceLoadState = 'idle' | 'loading' | 'ready' | 'empty' | 'error'

const resourceAdminCatalogs = {
  [RESOURCE_ADMIN_LOCALE_NAMESPACE]: resourceAdminLocaleCatalog,
  [RESOURCE_LIST_LOCALE_NAMESPACE]: resourceListLocaleCatalog,
  [RESOURCE_DETAIL_LOCALE_NAMESPACE]: resourceDetailLocaleCatalog,
} as const
let activeResourceText: LocaleTranslator = createUiTranslator(
  undefined,
  RESOURCE_ADMIN_LOCALE_NAMESPACE,
  resourceAdminLocaleCatalog,
)
let confirmController: ConfirmController | undefined
async function confirmEffect(summary: string, t: LocaleTranslator = activeResourceText): Promise<boolean> {
  confirmController ??= createConfirmController()
  return confirmController.ask({
    title: t('confirmation.title'),
    description: t('confirmation.description', { summary }),
    confirmLabel: t('confirmation.confirm'),
  })
}

/** Three-part detail layout: fixed header / scrolling body / fixed actions, keeping action buttons visible. */
class ResourceAdminPage {
  readonly lifetime = new AbortController()
  readonly elements: ResourceAdminSurface
  readonly #locale: UiLocaleSource
  readonly #localeStop: () => void
  readonly #localeCleanup?: () => void
  readonly #t: LocaleTranslator
  readonly #detailT: LocaleTranslator
  readonly #scan: SkillScanController
  #api: ResourceAdminApi | undefined
  #context: ResourceAdminContext | undefined
  #tab: Tab = 'skills'
  #items: Item[] = []
  #skillQuery = ''
  #skillRoots: SkillRootStatus[] = []
  #selected: string | undefined
  #detailTrigger: HTMLElement | undefined
  /** Changes with every list read and every change of scope. */
  #generation = 0
  /** Changes with the tab or the workspace only, so an operation outlives list reads. */
  #scope = 0
  readonly #feedback = new ResourcePageFeedback()
  #operations = new Map<string, ResourceOperation>()
  #activeOperation: string | undefined
  #activeSkillId: string | undefined
  #nextCursor: string | undefined
  #cursorStale = false
  #workspaceId: string | undefined
  #loadState: ResourceLoadState = 'idle'
  #reloadPromise: Promise<void> | undefined
  #loadMorePromise: Promise<void> | undefined
  #loadedTab: Tab | undefined
  #loadedWorkspace: string | undefined
  #notice: ResourceNotice = { raw: '', kind: '' }

  constructor(private readonly options: ResourceAdminOptions) {
    this.elements = options.surface ?? {
      list: $('resource-list', 'section'),
      notice: $('resource-notice', 'p'),
      refresh: $('skill-refresh', 'button'),
      create: $('mcp-create', 'button'),
    }
    this.#scan = new SkillScanController(options.onSkillScanReport)
    this.#workspaceId = normalizeWorkspaceId(options.workspaceId)
    this.#tab = options.tab ?? 'skills'
    this.#skillQuery =
      options.initialSkillQuery ?? new URLSearchParams(location.search).get('skill')?.slice(0, 128) ?? ''
    if (options.locale) this.#locale = options.locale
    else {
      const documentLocale = createDocumentLocaleSource(resourceAdminCatalogs)
      this.#locale = documentLocale.source
      this.#localeCleanup = documentLocale.dispose
    }
    this.#t = createUiTranslator(this.#locale, RESOURCE_ADMIN_LOCALE_NAMESPACE, resourceAdminLocaleCatalog)
    this.#detailT = createUiTranslator(
      this.#locale,
      RESOURCE_DETAIL_LOCALE_NAMESPACE,
      resourceDetailLocaleCatalog,
    )
    this.#localeStop = this.#locale.subscribe(() => {
      if (activePage === this) localizeResourceControls(this.#t)
      this.render()
    })
  }

  get text(): LocaleTranslator {
    return this.#t
  }
  get embedded(): boolean {
    return !!this.options.surface
  }
  locale(): 'en' | 'zh-CN' {
    return this.#locale.getSnapshot()
  }

  async confirm(summary: string): Promise<boolean> {
    if (activePage !== this) return false
    const owner = releaseControls
    const confirmed = await confirmEffect(summary, this.#t)
    return confirmed && releaseControls === owner && !this.lifetime.signal.aborted
  }

  showError(error: unknown): void {
    const value = errorOf(error)
    if (
      error instanceof ResourceAdminApiError &&
      value.code !== 'ADMIN_UNAVAILABLE' &&
      value.code !== 'RESOURCE_ADMIN_UNAVAILABLE'
    ) {
      this.setNotice(resourceFailureKey(value.code), 'error')
      return
    }
    this.setNotice('error.unavailable', 'error')
  }

  setNotice(key: string | undefined, kind = '', vars?: Readonly<Record<string, string | number>>): void {
    this.#notice = key ? { key, ...(vars ? { vars } : {}), kind } : { raw: '', kind }
    this.render()
  }

  setRawNotice(raw: string, kind = ''): void {
    this.#notice = { raw, kind }
    this.render()
  }
  /** Re-scopes to the workbench's current workspace (or clears the scope) and reloads. */
  async setWorkspace(workspaceId?: string): Promise<void> {
    if (this.#workspaceId !== normalizeWorkspaceId(workspaceId)) this.#clearScope()
    this.#workspaceId = normalizeWorkspaceId(workspaceId)
    await this.#ensureLoaded()
  }
  async sync(scope: ResourceScope, options: { refresh?: boolean } = {}): Promise<void> {
    const nextWorkspace = normalizeWorkspaceId(scope.workspaceId)
    const tabChanged = this.#tab !== scope.tab
    const workspaceChanged = this.#workspaceId !== nextWorkspace
    if (tabChanged || workspaceChanged) this.#clearScope()
    this.#tab = scope.tab
    this.#workspaceId = nextWorkspace
    if (tabChanged || workspaceChanged) this.#selected = undefined
    if (tabChanged || workspaceChanged) await this.#ensureLoaded()
    else if (options.refresh) await this.reload()
    // Hosts treat a settled sync as "loaded"; an unchanged scope still waits for the read in flight
    // (the first one connects the API client), or creation is offered before it can submit.
    else await this.#reloadPromise
  }
  async revalidateVisible(): Promise<void> {
    if (
      activePage !== this ||
      !this.#api ||
      this.#reloadPromise ||
      this.#nextCursor ||
      detail.open ||
      dialog?.open
    )
      return
    if (this.#tab === 'skills') return this.reload(true)
    const page = await this.#api.mcp()
    if (
      activePage === this &&
      this.#tab === 'mcp' &&
      !detail.open &&
      !dialog?.open &&
      JSON.stringify(page.items) !== JSON.stringify(this.#items)
    )
      await this.reload(true)
  }
  async start(): Promise<void> {
    await this.#ensureLoaded()
  }
  async #ensureLoaded(): Promise<void> {
    if (this.lifetime.signal.aborted) return
    if (this.#loadedTab !== this.#tab || this.#loadedWorkspace !== this.#workspaceId) {
      this.#loadedTab = undefined
      this.#loadedWorkspace = undefined
      this.#items = []
      this.#skillRoots = []
      this.#nextCursor = undefined
    }
    await this.reload()
    if (this.#loadedTab !== this.#tab || this.#loadedWorkspace !== this.#workspaceId) await this.reload()
  }
  async reload(preserveNotice = false): Promise<void> {
    if (this.lifetime.signal.aborted) return
    if (this.#reloadPromise) return this.#reloadPromise
    this.#reloadPromise = Promise.resolve()
      .then(() => this.#reload(preserveNotice))
      .finally(() => {
        this.#reloadPromise = undefined
        this.render()
      })
    return this.#reloadPromise
  }
  async #reload(preserveNotice: boolean): Promise<void> {
    const generation = ++this.#generation
    const requestTab = this.#tab
    const requestWorkspace = this.#workspaceId
    // The list shows its own placeholder while it reads; the notice line stays for outcomes.
    if (!preserveNotice || !this.#loadedTab) {
      this.#loadState = 'loading'
      if (!preserveNotice) this.#notice = { raw: '', kind: '' }
      this.render()
    }
    try {
      const context = this.#context ?? (await ResourceAdminApi.context())
      if (this.lifetime.signal.aborted) return
      this.#context = context
      this.#api = new ResourceAdminApi(context, fetch, requestWorkspace)
      const result = requestTab === 'skills' ? await this.#api.skills() : await this.#api.mcp()
      if (generation !== this.#generation) return
      if (requestTab !== this.#tab || requestWorkspace !== this.#workspaceId) return
      this.#items = result.items
      this.#skillRoots = requestTab === 'skills' && 'skillRoots' in result ? (result.skillRoots ?? []) : []
      if (requestTab === 'skills')
        this.#scan.observe('skillScanReport' in result ? result.skillScanReport : undefined)
      this.#nextCursor = result.nextCursor
      this.#cursorStale = false
      this.#loadedTab = this.#tab
      this.#loadedWorkspace = this.#workspaceId
      this.#loadState = this.#items.length ? 'ready' : 'empty'
      // Details are modal, so selecting opens them. Only clear selection when the selected resource disappears;
      // do not auto-select the first item as the old two-column drawer did, or merely entering a tab would open details.
      if (this.#selected !== undefined && !this.#items.some((item) => item.resourceId === this.#selected))
        this.#selected = undefined
      if (!preserveNotice && context.readOnly) this.#notice = { key: 'notice.read-only', kind: 'warning' }
    } catch (error) {
      if (generation === this.#generation) {
        this.#loadState = 'error'
        this.showError(error)
      }
    }
  }
  api(): ResourceAdminApi {
    if (!this.#api || this.lifetime.signal.aborted) throw new Error(this.#t('error.not-connected'))
    return this.#api
  }
  writable(): boolean {
    return !!this.#context && !this.#context.readOnly
  }
  select(resourceId: string, trigger?: HTMLElement): void {
    if (activePage !== this) return
    this.#selected = resourceId
    this.#detailTrigger = trigger
    this.render()
  }
  /** Open details once: repeated renders must not reopen them (showModal would throw InvalidStateError). */
  openDetail(label: string): void {
    detail.setAttribute('aria-label', label)
    // The page holding the detail names it in its address by this id.
    detail.dataset.resourceId = this.#selected ?? ''
    showDialogHost(detail)
  }
  #closeDetailDialog(): void {
    if (!detail.open) return
    try {
      detail.close()
    } catch {
      detail.removeAttribute('open')
    }
  }
  /** Return focus by resource ID: rendering may have replaced the original trigger row. */
  closeDetail(): void {
    if (activePage !== this) return
    const targetId = this.#detailTrigger?.dataset.resourceId
    this.#closeDetailDialog()
    this.#selected = undefined
    this.#detailTrigger = undefined
    this.render()
    if (!targetId) return
    for (const row of this.elements.list.querySelectorAll<HTMLElement>('.resource-row')) {
      if (row.dataset.resourceId !== targetId) continue
      row
        .querySelector<HTMLButtonElement>('.agh-list-row-title, .plugin-details-button')
        ?.focus({ preventScroll: true })
      return
    }
  }
  setTab(tab: Tab): void {
    if (this.#tab === tab) return
    this.#clearScope()
    this.#tab = tab
    this.#selected = undefined
    void this.#ensureLoaded()
  }
  async loadMore(): Promise<void> {
    if (!this.#nextCursor || this.#loadMorePromise || this.#reloadPromise || this.#activeOperation) return
    const cursor = this.#nextCursor
    const requestTab = this.#tab
    const requestWorkspace = this.#workspaceId
    const requestGeneration = this.#generation
    this.#loadMorePromise = (async () => {
      try {
        const result =
          requestTab === 'skills'
            ? this.#cursorStale
              ? await this.api().skillsThrough(this.#items.length)
              : await this.api().skills(cursor)
            : await this.api().mcp(cursor)
        if (
          requestGeneration !== this.#generation ||
          requestTab !== this.#tab ||
          requestWorkspace !== this.#workspaceId
        )
          return
        const known = new Set(this.#items.map((item) => item.resourceId))
        this.#items =
          this.#cursorStale && requestTab === 'skills'
            ? result.items
            : [...this.#items, ...result.items.filter((item) => !known.has(item.resourceId))]
        this.#cursorStale = false
        this.#nextCursor = result.nextCursor
        this.#loadState = this.#items.length ? 'ready' : 'empty'
      } catch (error) {
        if (
          requestGeneration !== this.#generation ||
          requestTab !== this.#tab ||
          requestWorkspace !== this.#workspaceId
        )
          return
        this.setNotice('notice.load-more-failed', 'error')
        this.showError(error)
      } finally {
        this.#loadMorePromise = undefined
        this.render()
      }
    })()
    await this.#loadMorePromise
  }
  async track(
    receipt: { operationId: string },
    completion?: ResourceCompletion,
    skillId?: string,
    deferSuccess = false,
  ): Promise<boolean> {
    const api = this.api()
    const scope = this.#scope
    const publish = this.#feedback.capture()
    this.#activeSkillId = skillId
    this.#activeOperation = receipt.operationId
    this.setNotice('notice.submitted')
    try {
      const op = await pollResourceOperation(
        () => api.operation(receipt.operationId),
        this.lifetime.signal,
        (op) => {
          this.#operations.set(op.operationId, op)
          this.render(false)
        },
      )
      if (!op) {
        if (!this.lifetime.signal.aborted && scope === this.#scope)
          this.setNotice('notice.running', 'warning')
        return false
      }
      this.#operations.set(op.operationId, op)
      if (skillId) {
        // A list read that began before the operation finished would put the old state back.
        await Promise.all([this.#reloadPromise, this.#loadMorePromise])
        const item = await api.skill(skillId)
        if (this.lifetime.signal.aborted || scope !== this.#scope) return false
        const index = this.#items.findIndex((item) => item.resourceId === skillId)
        if (index >= 0) this.#items[index] = item
        this.#cursorStale = !!this.#nextCursor
      }
      if (!publish(op, this.#t, completion, deferSuccess)) return false
      if (op.state === 'succeeded') {
        this.setNotice(undefined)
      } else if (op.lastSafeError?.message) this.setNotice(resourceFailureKey(op.lastSafeError.code), 'error')
      else this.setNotice('notice.failed', 'error')
      if (!skillId) {
        // A read that began before the operation finished cannot show its result.
        await this.#reloadPromise
        await this.reload(true)
      }
      // One skill was read by itself, so a list read that failed meanwhile says nothing about it.
      return (!!skillId || this.#loadState !== 'error') && op.state === 'succeeded'
    } finally {
      if (this.#activeOperation === receipt.operationId) {
        this.#activeOperation = undefined
        this.#activeSkillId = undefined
      }
      this.render()
    }
  }

  #clearScope(): void {
    this.#generation++
    this.#scope++
    this.#feedback.clear()
    this.#scan.clear()
    this.#activeOperation = undefined
    this.#activeSkillId = undefined
  }
  scanSkills(): Promise<SkillScanReport | undefined> {
    return this.#scan.run({
      reading: () => this.#reloadPromise ?? this.#loadMorePromise,
      allowed: () =>
        activePage === this &&
        this.#tab === 'skills' &&
        this.writable() &&
        this.#loadedTab === 'skills' &&
        this.#loadedWorkspace === this.#workspaceId &&
        (['ready', 'empty'].includes(this.#loadState) || !!this.#reloadPromise) &&
        !this.#activeOperation,
      refresh: () => this.api().refresh(),
      cancelled: (id) => this.#operations.get(id)?.state === 'cancelled',
      track: (receipt) => this.track(receipt, undefined, undefined, true),
      completed: (id) =>
        this.#feedback.completed(this.#operations.get(id), this.#t, this.#t('notice.scan-finished')),
    })
  }
  tab(): Tab {
    return this.#tab
  }

  render(renderList = true): void {
    if (this.lifetime.signal.aborted) return
    const { list, notice, refresh, create } = this.elements
    if (!this.embedded && activePage === this) renderSettingsChrome(this.#tab, this.#t)
    const failure = renderNotice(notice, this.#notice, this.#t, this.embedded)
    refresh.hidden = true
    const busy = this.#reloadPromise !== undefined || this.#loadMorePromise !== undefined
    refresh.disabled = !this.writable() || busy
    create.hidden = this.#tab !== 'mcp'
    // The Plugins menu forwards its click here even while an already loaded MCP list refreshes.
    create.disabled =
      !this.writable() || (busy && this.#loadedTab !== 'mcp') || this.#activeOperation !== undefined
    if (activePage === this) mcpPresets?.setAvailability({ hidden: create.hidden, disabled: create.disabled })
    list.dataset.state = this.#loadState
    list.setAttribute('aria-busy', String(this.#loadState === 'loading'))
    if (renderList) {
      renderRegion(
        list,
        <UiLocaleProvider source={this.#locale}>
          {this.#tab === 'skills' ? (
            <SkillsPage
              embedded={this.embedded}
              renderActions={this.options.renderActions}
              query={this.#skillQuery}
              onQuery={(query) => {
                this.#skillQuery = query
                this.options.onSkillQuery?.(query)
                this.render()
              }}
              onRefresh={() => refresh.click()}
              busy={busy || this.#activeOperation !== undefined}
              writable={this.writable()}
              locations={<ResourceRoots roots={this.#skillRoots} />}
            >
              {(onImport) => this.#resourceList(onImport)}
            </SkillsPage>
          ) : (
            this.#resourceList()
          )}
        </UiLocaleProvider>,
      )
    }
    if (activePage !== this) return
    const selected = this.#items.find((item) => item.resourceId === this.#selected)
    if (!selected) {
      this.#closeDetailDialog()
      clearResourceDetail()
      return
    }
    const operationId = this.#activeOperation
    let progress: ResourceProgress | undefined
    if (operationId) {
      const current = this.#operations.get(operationId)
      progress = {
        text:
          current?.progress === undefined
            ? this.#t('progress.waiting')
            : this.#t('progress.running', { progress: current.progress }),
        canCancel: this.writable() && current?.kind !== '_agnes/v1/skills.remove',
        cancelTitle:
          current?.kind === '_agnes/v1/skills.remove' ? this.#t('progress.delete-uncancellable') : undefined,
        onCancel: () =>
          void (async () => {
            if (await this.confirm(this.#t('progress.cancel-summary', { id: operationId })))
              await this.track(await this.api().cancel(operationId))
          })().catch((error) => this.showError(error)),
      }
    }
    detail.classList.toggle('agh-drawer', selected.kind === 'skill')
    if (selected.kind === 'skill') {
      renderRegion(
        detail,
        <UiLocaleProvider source={this.#locale}>
          <SkillDetailContent
            skill={selected}
            disabled={!this.writable() || this.#activeOperation !== undefined}
            actions={this.#detailActions(selected)}
            progress={progress}
            failure={failure}
            onAction={(action) => void this.#runAction(action)}
            onPrioritySave={(next) => void this.#savePriority(selected, next)}
            onClose={() => this.closeDetail()}
          />
        </UiLocaleProvider>,
      )
    } else {
      renderRegion(
        detail,
        <UiLocaleProvider source={this.#locale}>
          <McpDetailContent
            server={selected}
            disabled={!this.writable() || this.#activeOperation !== undefined}
            actions={this.#detailActions(selected)}
            progress={progress}
            failure={failure}
            onAction={(action) => void this.#runAction(action)}
            onStatus={() => readMcpStatus(this.api(), selected, this.#t, this.#detailT, this.locale())}
            onTools={(cursor) => readMcpTools(this.api(), selected.serverId, cursor)}
            onEdit={() => openMcpDialog(selected)}
            onClose={() => this.closeDetail()}
            onToolDisclosure={(mode) => void saveToolDisclosure(this, selected, mode)}
            {...mcpReviewHandler(this, selected, this.#context)}
            onAuthorize={() => void authorizeFromDetail(selected.serverId, this.#detailT, confirmEffect)}
          />
        </UiLocaleProvider>,
      )
    }
    this.openDetail(this.#itemName(selected))
  }

  /** Find the resource row in the **new** list; React keyed rows reuse DOM for precise focus restoration. */
  #rowOf(resourceId: string): HTMLElement | undefined {
    return (
      this.elements.list.querySelector<HTMLElement>(
        `.resource-row[data-resource-id="${CSS.escape(resourceId)}"]`,
      ) ?? undefined
    )
  }

  #resourceList(onImport?: () => void) {
    return (
      <ResourceListContent
        tab={this.#tab}
        loadState={this.#loadState}
        items={
          this.#tab === 'skills' && this.#skillQuery
            ? this.#items.filter((item) =>
                `${this.#itemName(item)} ${item.kind === 'skill' ? (item.description ?? '') : ''}`
                  .toLocaleLowerCase(this.locale())
                  .includes(this.#skillQuery.toLocaleLowerCase(this.locale())),
              )
            : this.#items
        }
        skillRoots={this.#skillRoots}
        busy={this.#activeOperation !== undefined}
        busyResourceId={this.#activeSkillId}
        selectedId={this.#selected}
        nextCursor={this.#nextCursor}
        loadingMore={this.#loadMorePromise !== undefined}
        emptyTitle={this.#t(this.#tab === 'skills' ? 'empty.skills.title' : 'empty.mcp.title')}
        emptyDescription={
          this.#tab === 'skills' ? this.#t('empty.skills.description') : this.#t('empty.mcp.description')
        }
        switchDisabled={!this.writable() || (this.#activeOperation !== undefined && !this.#activeSkillId)}
        itemNameOf={(item) => this.#itemName(item)}
        onOpen={this.#openItem}
        onToggleDesired={this.#toggleItem}
        onLoadMore={() => void this.loadMore()}
        onRetry={() => void this.reload()}
        mcpActions={(item) => ({
          edit: () => {
            this.closeDetail()
            openMcpDialog(item, this.#t)
          },
          test: () => {
            const action = this.#detailActions(item).find(
              (action) => action.label === this.#t('action.test-mcp'),
            )
            if (action) void this.#runAction(action)
          },
          remove: () => {
            const action = this.#detailActions(item).find(
              (action) => action.label === this.#t('action.remove-mcp'),
            )
            if (action) void this.#runAction(action)
          },
        })}
        onImport={onImport ?? (() => undefined)}
        filtered={!!this.#skillQuery}
        menuOf={this.#menuOf}
      />
    )
  }
  #openItem = (item: Item): void => this.select(item.resourceId, this.#rowOf(item.resourceId))
  #toggleItem = (item: Item, next: boolean): void => void this.toggleDesired(item, next)
  #menuOf = (item: Item) =>
    resourceActionMenu(this.#detailActions(item), (action) => void this.#runAction(action))
  #itemName = (item: Item): string => (item.kind === 'skill' ? item.name : item.displayName)

  async toggleDesired(item: Item, next: boolean): Promise<void> {
    // A list read does not hold a switch back: the request names the revision the user saw.
    if (this.#activeOperation || !this.writable()) return
    if (item.kind === 'skill' && item.sourceIdentity.scope === 'runtime') return
    const kind = item.kind === 'skill' ? 'Skill' : 'MCP'
    const summary = this.#t('action.request', {
      action: this.#t(next ? 'action.enable' : 'action.disable'),
      kind,
      name: this.#itemName(item),
      revision: `${item.revision.slice(0, 12)}…`,
    })
    const sandbox =
      item.kind === 'mcp' && item.definition.transport.kind === 'stdio'
        ? this.#t(`sandbox.${sandboxProfileOf(item.definition)}`)
        : ''
    if (!(await this.confirm(sandbox ? `${summary}\n${sandbox}` : summary))) return
    try {
      await this.#setDesired(item, next)
    } catch (error) {
      this.#activeOperation = undefined
      this.#activeSkillId = undefined
      this.showError(error)
    }
  }

  async #setDesired(item: Item, next: boolean): Promise<void> {
    if (next && item.trust !== 'trusted') {
      const trusted = await this.track(
        item.kind === 'skill'
          ? await this.api().skillTrust(item.resourceId, item.revision, 'trusted')
          : await this.api().mcpTrust(item.serverId, item.revision, 'trusted'),
        undefined,
        item.kind === 'skill' ? item.resourceId : undefined,
      )
      if (!trusted) return
      const current = this.#items.find((candidate) => candidate.resourceId === item.resourceId)
      if (!current || current.revision !== item.revision || current.trust !== 'trusted') {
        this.setNotice('notice.changed', 'warning')
        return
      }
      item = current
    }
    await this.track(
      item.kind === 'skill'
        ? await this.api().skillDesired(item.resourceId, item.revision, next ? 'enabled' : 'disabled')
        : next
          ? await this.api().mcpEnable(item.serverId, item.revision)
          : await this.api().mcpDisable(item.serverId, item.revision),
      undefined,
      item.kind === 'skill' ? item.resourceId : undefined,
    )
  }

  /** Route action specs through the shell confirmation flow: confirm → submit → track polling. */
  #detailActions(item: Item): readonly ResourceDetailAction[] {
    const disabled = !this.writable() || this.#activeOperation !== undefined
    const specs: ResourceDetailAction[] = []
    if (item.kind === 'skill')
      return skillDetailActions(
        item,
        disabled,
        this.#t,
        (next) => this.#setDesired(item, next),
        () => this.api().skillRemove(item.resourceId, item.revision),
        { className: 'agh-btn--danger' },
      )
    const server = item
    const revision = `${server.revision.slice(0, 12)}…`
    const add = (
      label: string,
      summary: string,
      run: () => Promise<{ operationId: string } | undefined>,
      extra?: Partial<ResourceDetailAction>,
    ): void => {
      specs.push({ label, summary, run, disabled, ...extra })
    }
    add(
      this.#t('action.test-mcp'),
      this.#t('action.test-mcp-summary', { name: server.displayName, revision }),
      () => this.api().mcpTest(server.serverId, server.revision),
    )
    const sandboxSummary =
      server.transportKind === 'stdio' ? `\n${this.#t(`sandbox.${sandboxProfileOf(server.definition)}`)}` : ''
    add(
      this.#t(resourceDesiredEnabled(server) ? 'action.disable' : 'action.enable'),
      this.#t('action.request', {
        action: this.#t(resourceDesiredEnabled(server) ? 'action.disable' : 'action.enable'),
        kind: 'MCP',
        name: server.displayName,
        revision,
      }) + sandboxSummary,
      async () => {
        await this.#setDesired(server, !resourceDesiredEnabled(server))
        return undefined
      },
    )
    add(
      this.#t('action.reconnect'),
      this.#t('action.reconnect-summary', { name: server.displayName, revision }),
      () => this.api().mcpReconnect(server.serverId, server.revision),
    )
    add(
      this.#t('action.remove-mcp'),
      this.#t('action.remove-mcp-summary', { name: server.displayName, revision }),
      () => this.api().mcpRemove(server.serverId, server.revision),
      { className: 'agh-btn--danger' },
    )
    return specs
  }

  async #runAction(action: ResourceDetailAction): Promise<void> {
    if (this.#activeOperation || !this.writable()) return
    try {
      if (await this.confirm(action.summary)) {
        const receipt = await action.run()
        if (receipt) await this.track(receipt)
      }
    } catch (error) {
      // Error path of the old button() helper: action failures must reach the page notice, never stay silent.
      this.showError(error)
      this.render()
    }
  }

  async #savePriority(skill: SkillDescriptor, next: number): Promise<void> {
    if (
      await this.confirm(
        this.#t('action.adjust-priority', {
          name: skill.name,
          current: skill.priority,
          next,
        }),
      )
    )
      await this.track(await this.api().skillPriority(skill.resourceId, skill.revision, skill.priority, next))
  }

  clearDetail(): void {
    this.#selected = undefined
    this.#detailTrigger = undefined
  }

  dispose(): void {
    if (this.lifetime.signal.aborted) return
    if (activePage === this) releaseControls?.()
    this.lifetime.abort()
    this.#clearScope()
    this.#localeStop()
    this.#localeCleanup?.()
    unmountRegion(this.elements.list)
  }
}

let editing: McpServerDescriptor | undefined
function openMcpDialog(server?: McpServerDescriptor, t: LocaleTranslator = activeResourceText): void {
  ensureMcpControls?.()
  editing = server
  form.reset()
  mcpPresets?.reset()
  if (server) writeMcpDefinition(server.definition)
  mcpWizard?.reset(!!server)
  syncTransport(t)
  $('mcp-dialog-title', 'h2').textContent = server
    ? t('form.title.edit', { name: server.displayName })
    : t('form.title.create')
  $('mcp-id', 'input').disabled = !!server
  $('mcp-error', 'p').textContent = ''
  showDialogHost(dialog)
  const focus = server
    ? $('mcp-name', 'input')
    : (document.getElementById('mcp-method-local') ?? $('mcp-name', 'input'))
  focusMcpDialog(dialog, focus, isPageDialog(dialog))
}
function syncTransport(t: LocaleTranslator = activeResourceText): void {
  syncMcpTransport(mcpTransport, mcpSecretKind, t)
  mcpPickers?.sync(t)
  syncMcpFieldFeedback()
}

/**
 * Binds the Skill / MCP admin surface to markup already present in the current document.
 * Importing this module never touches the DOM; the host decides when to mount.
 */
export function mountResourceAdmin(options: ResourceAdminOptions = {}): ResourceAdminMount {
  const page = new ResourceAdminPage(options)
  const setActive = (active: boolean) => {
    if (!active && activePage === page) releaseControls?.()
    if (active && activePage !== page && !page.lifetime.signal.aborted) {
      if (activePage?.elements.list === page.elements.list) activePage.dispose()
      else releaseControls?.()
      bindResourceControls(page)
      // The retained list already has its data. Only the shared controls need binding again.
      page.render(false)
    }
  }
  if (options.active !== false) setActive(true)
  const stopWatch = watchResourcePanel({
    root: page.elements.list,
    visible: () =>
      activePage === page &&
      !page.elements.list.closest('[hidden]') &&
      (page.embedded ||
        document.getElementById('mcp-tab')?.getAttribute('aria-selected') === 'true' ||
        document.getElementById('mcp-tab')?.getAttribute('aria-current') === 'page'),
    refreshOnReveal: () => page.tab() === 'mcp',
    refresh: () => page.revalidateVisible(),
  })
  page.lifetime.signal.addEventListener('abort', stopWatch, { once: true })
  return {
    ready: page.start(),
    reload: () => page.reload(),
    scanSkills: () => page.scanSkills(),
    dispose: () => page.dispose(),
    setActive,
    openMcpPreset() {
      if (activePage !== page || page.elements.create.disabled) return
      ensureMcpControls?.()
      mcpPresets?.button.click()
    },
    setWorkspace: (id) => page.setWorkspace(id),
    setTab: (tab) => page.setTab(tab),
    select: (resourceId) => page.select(resourceId),
    sync: (scope, options) => page.sync(scope, options),
  }
}

function bindResourceControls(page: ResourceAdminPage): void {
  activePage = page
  activeResourceText = page.text
  detail = $('resource-detail', 'dialog')
  const hasMcpForm = !page.embedded || page.tab() === 'mcp'
  // Modal details use the same cleanup path, including focus restoration, for backdrop clicks, Escape and Close details.
  // The dialogs and the form are shared between mounts: every listener leaves with its mount.
  const stop = new AbortController()
  const bound = { signal: stop.signal }
  detail.addEventListener(
    'cancel',
    (event) => {
      event.preventDefault()
      page.closeDetail()
    },
    bound,
  )
  detail.addEventListener(
    'click',
    (event) => {
      if (event.target === detail) page.closeDetail()
    },
    bound,
  )
  page.elements.refresh.addEventListener(
    'click',
    () =>
      void (async () => {
        if (await page.confirm(activeResourceText('action.refresh-skills'))) {
          await page.scanSkills()
        }
      })().catch((error) => {
        if (!isSkillScanScopeError(error)) page.showError(error)
      }),
    bound,
  )
  if (hasMcpForm) {
    ensureMcpControls = () => {
      if (!mcpWizard) bindMcpControls(page, stop)
    }
    page.elements.create.addEventListener('click', () => openMcpDialog(), bound)
    if (!page.embedded) ensureMcpControls()
    else scheduleMcpWarm(stop.signal, () => ensureMcpControls?.())
  }
  releaseControls = () => {
    stop.abort()
    activePage = undefined
    releaseControls = undefined
    page.clearDetail()
    if (detail.open) detail.close()
    clearResourceDetail()
    if (mcpWizard && dialog.open) dialog.close()
    ensureMcpControls = undefined
    editing = undefined
    mcpPickers?.destroy()
    mcpPickers = undefined
    mcpWizard?.dispose()
    mcpWizard = undefined
    mcpPresets?.dispose()
    mcpPresets = undefined
  }
}

function clearResourceDetail(): void {
  if (!detail.dataset.resourceId) return
  delete detail.dataset.resourceId
  unmountRegion(detail)
}

function bindMcpControls(page: ResourceAdminPage, stop: AbortController): void {
  let mcpSubmitting = false
  const createButton = page.elements.create
  const bound = { signal: stop.signal }
  dialog = $('mcp-dialog', 'dialog')
  form = $('mcp-form', 'form')
  mcpTransport = $('mcp-transport', 'select')
  mcpSecretKind = $('mcp-secret-kind', 'select')
  mcpForm = createMcpForm({
    transport: mcpTransport,
    secretKind: mcpSecretKind,
    text: () => activeResourceText,
  })
  mcpPickers = createMcpPickers(mcpTransport, mcpSecretKind)
  mcpWizard = mountMcpWizard(
    () => activeResourceText,
    () => syncTransport(),
  )
  mcpPresets = mountMcpPresets({
    form,
    toolbar: createButton.parentElement as HTMLElement,
    open: () => openMcpDialog(),
    fill: (definition) => {
      writeMcpDefinition(definition)
      mcpWizard?.filled()
      syncTransport()
    },
    locale: () => page.locale(),
    text: () => activeResourceText,
  })
  // Add/edit MCP dialogs also close on backdrop clicks.
  dialog.addEventListener(
    'click',
    (event) => {
      if (event.target === dialog) dialog.close()
    },
    bound,
  )

  $('mcp-cancel', 'button').addEventListener('click', () => dialog.close(), bound)
  mcpTransport.addEventListener('change', () => syncTransport(activeResourceText), bound)
  mcpSecretKind.addEventListener('change', () => syncTransport(activeResourceText), bound)
  // input/change bubble to form: text fields emit input for each character; selects emit change.
  // Wrap in an arrow function: addEventListener passes the Event object as the first argument.
  form.addEventListener('input', () => syncMcpFieldFeedback(), bound)
  form.addEventListener('change', () => syncMcpFieldFeedback(), bound)
  const submit = (event: SubmitEvent) => {
    event.preventDefault()
    if (mcpSubmitting) return
    mcpSubmitting = true
    const error = $('mcp-error', 'p')
    error.textContent = ''
    void (async () => {
      if (syncMcpFieldFeedback(true, activeResourceText).length) return
      const definition = keepToolDisclosure(definitionFromForm(activeResourceText), editing)
      const creating = !editing
      const summary = editing
        ? activeResourceText('action.update-mcp-summary', {
            name: editing.displayName,
            revision: `${editing.revision.slice(0, 12)}…`,
          })
        : activeResourceText('action.create-mcp-summary', { name: definition.displayName })
      const sandboxSummary =
        'sandboxProfile' in definition
          ? `\n${activeResourceText(`sandbox.${definition.sandboxProfile}`)}`
          : ''
      // A modal form closes before its confirmation; the draft remains in the mounted form. A form
      // shown as a page stays where it is, under the confirmation.
      if (!isPageDialog(dialog)) dialog.close()
      let confirmed = false
      try {
        confirmed = await page.confirm(summary + sandboxSummary)
      } finally {
        if (!confirmed && !stop.signal.aborted) showDialogHost(dialog)
      }
      if (!confirmed || stop.signal.aborted) return
      let receipt: ResourceOperationReceipt
      try {
        receipt = editing
          ? await page.api().mcpUpdate(editing.serverId, editing.revision, definition)
          : await page.api().mcpCreate(definition)
      } catch (cause) {
        if (!stop.signal.aborted) showDialogHost(dialog)
        throw cause
      }
      if (page.lifetime.signal.aborted) return
      if (!stop.signal.aborted) {
        editing = undefined
        if (dialog.open) dialog.close()
      }
      await page.track(receipt, {
        message: page.text(creating ? 'notice.created' : 'notice.updated', {
          name: definition.displayName,
        }),
      })
    })()
      .catch((cause) => {
        if (stop.signal.aborted) return
        if (dialog.open)
          error.textContent =
            cause instanceof McpFormValidationError
              ? cause.message
              : cause instanceof ResourceAdminApiError &&
                  ['ADMIN_UNAVAILABLE', 'RESOURCE_ADMIN_UNAVAILABLE'].includes(cause.details.code)
                ? activeResourceText('error.unavailable')
                : resourceFailureLabel(errorOf(cause).code, activeResourceText)
        else page.showError(cause)
      })
      .finally(() => {
        mcpSubmitting = false
      })
  }
  form.addEventListener('submit', submit, bound)
  mcpWizard?.localize()
  mcpPickers.sync(page.text, true)
  syncTransport(page.text)
  mcpPresets.setAvailability({ hidden: createButton.hasAttribute('hidden'), disabled: createButton.disabled })
}

function localizeResourceControls(t: LocaleTranslator): void {
  activeResourceText = t
  if (!mcpWizard) return
  mcpPickers?.sync(t, true)
  syncTransport(t)
  mcpPresets?.localize()
  mcpWizard?.localize()
  if (dialog.open)
    $('mcp-dialog-title', 'h2').textContent = editing
      ? t('form.title.edit', { name: editing.displayName })
      : t('form.title.create')
}

function syncMcpFieldFeedback(requireFilled = false, t: LocaleTranslator = activeResourceText) {
  return mcpForm.syncMcpFieldFeedback(requireFilled, t)
}
function definitionFromForm(t: LocaleTranslator = activeResourceText) {
  return mcpForm.definitionFromForm(t)
}
