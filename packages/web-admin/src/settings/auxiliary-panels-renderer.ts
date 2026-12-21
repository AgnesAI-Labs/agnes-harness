import type { ConfigSnapshot } from '@agnes/protocol'
import type { Client } from '@agnes/sdk/browser'
import { renderRegion, unmountRegion } from '@agnes/web-ui'
import { optionalElement } from './dialog.js'
import { setMediaSettingsBinding } from './media-models.js'
import { modelSlotsPanel } from './model-slots.js'
import { sideModelsPanel } from './side-models.js'

type Translator = (key: string, vars?: Record<string, string | number>) => string

/** Keeps auxiliary-slot and side-model panels mounted lazily once the advanced fold opens. */
export function createAuxiliaryPanelsRenderer(params: {
  client: Client['config']
  tr: Translator
  onSaved(saved: ConfigSnapshot): Promise<void>
}) {
  let renderedSlots: HTMLElement | undefined
  let renderedSideModels: HTMLElement | undefined
  let lastSlotsKey = ''
  let lastSideKey = ''
  let observedDisclosure: HTMLElement | undefined
  let observer: MutationObserver | undefined
  let slotsFrame: number | undefined
  let slotsTask: ReturnType<typeof setTimeout> | undefined
  let sideFrame: number | undefined
  let sideTask: ReturnType<typeof setTimeout> | undefined
  let latest:
    | {
        configuration: ConfigSnapshot | undefined
        canSave: boolean
        editingId: string | undefined
        localeKey: string
      }
    | undefined

  const cancelScheduled = () => {
    if (slotsFrame !== undefined) {
      cancelAnimationFrame(slotsFrame)
      slotsFrame = undefined
    }
    if (slotsTask !== undefined) {
      clearTimeout(slotsTask)
      slotsTask = undefined
    }
    if (sideFrame !== undefined) {
      cancelAnimationFrame(sideFrame)
      sideFrame = undefined
    }
    if (sideTask !== undefined) {
      clearTimeout(sideTask)
      sideTask = undefined
    }
  }

  const realBrowser = () =>
    typeof requestAnimationFrame === 'function' &&
    typeof document !== 'undefined' &&
    typeof navigator === 'object' &&
    !/jsdom|HappyDOM/i.test(navigator.userAgent) &&
    document.visibilityState !== 'hidden' &&
    /\[native code\]/.test(Function.prototype.toString.call(requestAnimationFrame))

  const isOpen = (disclosure: HTMLElement | null | undefined): boolean =>
    !disclosure || disclosure.dataset.open === 'true' || disclosure.hasAttribute('open')

  const renderNow = (
    configuration: ConfigSnapshot | undefined,
    canSave: boolean,
    editingId: string | undefined,
    localeKey = '',
  ): void => {
    latest = { configuration, canSave, editingId, localeKey }
    const guard = optionalElement('config-account-guard', 'p')
    if (guard) guard.hidden = !editingId || editingId !== configuration?.defaultAccountId
    const slotsHost = optionalElement('config-auxiliary-models', 'div')
    const sideHost = optionalElement('config-side-models', 'div')
    const disclosure =
      slotsHost?.closest<HTMLElement>('[data-testid="advanced-models"]') ??
      sideHost?.closest<HTMLElement>('[data-testid="advanced-models"]') ??
      undefined
    if (!isOpen(disclosure)) {
      if (disclosure && disclosure !== observedDisclosure && typeof MutationObserver === 'function') {
        observer?.disconnect()
        observedDisclosure = disclosure
        observer = new MutationObserver(() => {
          if (isOpen(disclosure) && latest) {
            observer?.disconnect()
            observer = undefined
            observedDisclosure = undefined
            const run = () => {
              if (latest && isOpen(disclosure))
                renderNow(latest.configuration, latest.canSave, latest.editingId, latest.localeKey)
            }
            if (realBrowser()) requestAnimationFrame(run)
            else run()
          }
        })
        observer.observe(disclosure, { attributes: true, attributeFilter: ['data-open', 'open'] })
      }
      return
    }
    const rev = configuration?.revision ?? -1
    const acctSig = configuration?.accounts?.map((a) => `${a.accountId}:${a.enabled}`).join(',') ?? ''
    if (renderedSlots && renderedSlots !== slotsHost) {
      unmountRegion(renderedSlots)
      lastSlotsKey = ''
    }
    renderedSlots = slotsHost
    if (renderedSideModels && renderedSideModels !== sideHost) {
      unmountRegion(renderedSideModels)
      lastSideKey = ''
    }
    renderedSideModels = sideHost
    const slotsKey = `${rev}|${acctSig}|${localeKey}`
    const sideKey = `${rev}|${acctSig}|${canSave}|${localeKey}`
    const slotsNeedMount = Boolean(slotsHost && slotsKey !== lastSlotsKey)
    const sideNeedsMount = Boolean(sideHost && sideKey !== lastSideKey)
    if (!slotsNeedMount && !sideNeedsMount) return
    const mountSlots = () => {
      if (!slotsHost || slotsHost !== renderedSlots || slotsKey === lastSlotsKey) return
      lastSlotsKey = slotsKey
      renderRegion(slotsHost, modelSlotsPanel(configuration, params.tr))
    }
    const mountSide = () => {
      if (!sideHost || sideHost !== renderedSideModels || sideKey === lastSideKey) return
      lastSideKey = sideKey
      renderRegion(
        sideHost,
        sideModelsPanel({
          client: params.client,
          configuration,
          canSave,
          onSaved: params.onSaved,
        }),
      )
    }
    cancelScheduled()
    if (!realBrowser()) {
      if (slotsNeedMount) mountSlots()
      if (sideNeedsMount) mountSide()
      return
    }
    const scheduleSide = () => {
      if (!sideNeedsMount) return
      sideFrame = requestAnimationFrame(() => {
        sideFrame = undefined
        sideTask = setTimeout(() => {
          sideTask = undefined
          mountSide()
        }, 0)
      })
    }
    if (slotsNeedMount) {
      slotsFrame = requestAnimationFrame(() => {
        slotsFrame = undefined
        slotsTask = setTimeout(() => {
          slotsTask = undefined
          mountSlots()
          scheduleSide()
        }, 0)
      })
    } else {
      scheduleSide()
    }
  }
  let lastBinding: { configuration: ConfigSnapshot | undefined; canSave: boolean } | undefined
  const publish = (configuration: ConfigSnapshot | undefined, canSave: boolean, force = false): void => {
    const writable = configuration !== undefined && canSave
    if (
      !force &&
      lastBinding &&
      lastBinding.configuration === configuration &&
      lastBinding.canSave === writable
    )
      return
    lastBinding = { configuration, canSave: writable }
    setMediaSettingsBinding({
      client: params.client,
      configuration,
      canSave: writable,
      onSaved: params.onSaved,
    })
  }
  publish(undefined, false, true)
  return Object.assign(renderNow, { publish })
}
