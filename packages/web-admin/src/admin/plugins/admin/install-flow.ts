import type { PackageInstalledDescriptor, PackageOperation, PackagePreview } from '@agnes/protocol'
import type { PluginRuntimeState } from '@agnes/web-foundation/client-modules/runtime-status'
import { AdminApiError, type PluginAdminApi } from '../api.js'
import {
  ADMIN_FEATURES,
  type AdminError,
  hasFeature,
  type InstallReviewState,
  type PluginRuntimeSource,
} from '../types.js'
import { canCombineUpdate, runtimeOperationOutcome } from './model.js'
import type { PreviewMode } from './operation-storage.js'
import type { PluginAdminPage } from './page.js'

export type ConfirmedAdditiveUi = { api: PluginAdminApi; reviewId: string }

export function additiveReviewChanged(t: (key: string) => string): AdminApiError {
  return new AdminApiError({
    code: 'ADDITIVE_UI_REVIEW_CHANGED',
    message: t('additive.reviewChanged'),
  })
}

/**
 * Confirming a first-install preview also covers trust for that exact package. A re-read of the
 * package list does not take the offer back: the confirmation waits for the finished list.
 */
export function canEnableInstall(page: PluginAdminPage, preview: PackagePreview, mode: PreviewMode): boolean {
  return (
    mode === 'install' &&
    !!preview.capabilityHash &&
    page.can('packages.trust') &&
    page.canPrepare('packages.activate')
  )
}

export function additivePreviewApi(
  page: PluginAdminPage,
  preview: PackagePreview,
  mode: PreviewMode,
): PluginAdminApi | undefined {
  if (preview.additiveUiEligible !== true) return undefined
  const { api, state } = page.viewContext()
  if (
    !hasFeature(state.context, ADMIN_FEATURES.additiveUi) ||
    !page.canEffect('packages.activate') ||
    !page.canEffect('packages.trust') ||
    !page.canEffect('packages.install')
  )
    return undefined
  if (mode === 'install')
    return canEnableInstall(page, preview, mode) && hasFeature(state.context, ADMIN_FEATURES.runtimeIdentity)
      ? api
      : undefined
  const current = page.installedPackage(preview.id)
  return current && canCombineUpdate(page, current, preview) ? api : undefined
}

/** Trust this exact version if needed, then enable it when the trust operation lands. */
export async function trustAndEnable(
  page: PluginAdminPage,
  item: PackageInstalledDescriptor,
  additive?: ConfirmedAdditiveUi,
): Promise<void> {
  const capabilityHash = item.capabilityHash
  if (item.trusted) return submitEnable(page, item, additive)
  const api = page.effectApi('packages.trust')
  if (additive && additive.api !== api) return page.showError(additiveReviewChanged(page.viewContext().t))
  if (!api || !page.canEffect('packages.activate') || !capabilityHash) return
  const receipt = await page.submitPackage(item.id, () => api.trust(item.id, item.integrity, capabilityHash))
  page.track(receipt.operationId, { packageId: item.id }, async () => {
    const current = page.installedPackage(item.id)
    if (!current || current.integrity !== item.integrity || current.capabilityHash !== capabilityHash) {
      page.showError({
        code: 'E_PACKAGE_STATE',
        message:
          'The plugin version or capability scope has changed. Review the latest details before enabling it again.',
      })
      return
    }
    await submitEnable(page, current, additive)
  })
}

async function submitEnable(
  page: PluginAdminPage,
  item: PackageInstalledDescriptor,
  additive: ConfirmedAdditiveUi | undefined,
): Promise<void> {
  const api = page.effectApi('packages.activate')
  if (!api) return
  if (additive && additive.api !== api) return page.showError(additiveReviewChanged(page.viewContext().t))
  const activeIntegrity = page.activeIntegrity(item)
  if (
    activeIntegrity === undefined &&
    (additive || hasFeature(page.viewContext().state.context, ADMIN_FEATURES.runtimeIdentity))
  ) {
    page.showError({
      code: 'RUNTIME_IDENTITY_UNKNOWN',
      message: 'The actual runtime summary has not been confirmed, so this plugin cannot be safely enabled.',
    })
    return
  }
  const receipt = await page.submitPackage(item.id, () =>
    activeIntegrity === undefined
      ? api.enable(item.id)
      : api.enableChecked(item.id, item.integrity, activeIntegrity, additive?.reviewId),
  )
  page.track(receipt.operationId, { packageId: item.id })
}

export async function waitForBrowserUi({
  runtime,
  packageId,
  expectedRevision,
  disabled,
  snapshot,
}: {
  runtime: PluginRuntimeSource
  packageId: string
  expectedRevision: string
  disabled: boolean
  snapshot(): Iterable<PluginRuntimeState>
}): Promise<boolean> {
  try {
    await runtime.invalidate()
    const deadline = Date.now() + 4_000
    while (Date.now() < deadline) {
      const states: PluginRuntimeState[] = []
      for (const state of snapshot()) if (state.packageId === packageId) states.push(state)
      const outcome = runtimeOperationOutcome(states, expectedRevision, disabled)
      if (outcome === 'settled') return true
      if (outcome === 'failed') return false
      await new Promise<void>((resolve) => setTimeout(resolve, 50))
    }
  } catch {
    // A successful package operation does not confirm that the browser UI loaded.
  }
  return false
}

/** Unknown sources acquire their package identity only after the ordinary backend inspection. */
export function resolvedPreviewMode(
  mode: PreviewMode,
  preview: PackagePreview,
  installed: readonly PackageInstalledDescriptor[],
): PreviewMode {
  return mode === 'install' && installed.some((row) => row.id === preview.id) ? 'update' : mode
}

/** Why an operation stopped, as the page shows it. */
export const operationFailure = (operation: PackageOperation): AdminError => ({
  code: operation.error?.code ?? 'E_PACKAGE_STATE',
  message: operation.error?.safeMessage ?? 'The operation could not be completed.',
  blockers: operation.error?.blockers,
  sourceFailure: operation.error?.sourceFailure,
})

type Review = {
  busy: boolean
  error?: AdminError | undefined
  enableAfter?: boolean
  /** The install or update its confirmation started. */
  operationId?: string | undefined
}

/**
 * What the full plugins page shows of an install while it runs: a check on the catalog card that
 * asked (keyed by package id) or on the add form, then the review page of the finished check, busy
 * until the confirmed operation settles. Nothing here opens a dialog or moves the page.
 */
export class InstallFlow {
  readonly #checking = new Set<string>()
  readonly #checks = new Map<string, string>()
  readonly #failures = new Map<string, AdminError>()
  review: Review | undefined
  /** The check the add form waits on. */
  sourceCheck: string | undefined
  /** The running operations were asked for; they never open by themselves. */
  operationsShown = false

  checking(key: string): boolean {
    return this.#checking.has(key)
  }

  failure(key: string): AdminError | undefined {
    return this.#failures.get(key)
  }

  begin(key: string): void {
    this.#checking.add(key)
    this.#failures.delete(key)
  }

  accepted(key: string, operationId: string): void {
    this.#checks.set(operationId, key)
  }

  stopped(key: string, error: AdminError): void {
    this.#checking.delete(key)
    this.#failures.set(key, error)
  }

  /** A check settled; the card that asked for it, if any, is no longer checking. */
  settle(operationId: string): string | undefined {
    const key = this.#checks.get(operationId)
    this.#checks.delete(operationId)
    if (key) this.#checking.delete(key)
    return key
  }

  /** The review settles with the operation it started, or undefined for another operation. */
  reviewed(operation: PackageOperation): boolean {
    return !!this.review?.operationId && this.review.operationId === operation.operationId
  }

  beginReview(enableAfter: boolean): Review | undefined {
    if (!this.review || this.review.busy) return
    this.review = { ...this.review, busy: true, enableAfter }
    return this.review
  }

  /** A late submission cannot attach its receipt or refusal to another review. */
  settleReview(review: Review, operationId: string | undefined, error?: AdminError): void {
    if (this.review !== review) return
    this.review = operationId
      ? { ...review, operationId }
      : { busy: false, error, enableAfter: review.enableAfter ?? false }
  }

  state(
    preview: PackagePreview | undefined,
    mode: PreviewMode,
    current: PackageInstalledDescriptor | undefined,
    combined: boolean,
    enables: boolean,
  ): InstallReviewState | undefined {
    const review = this.review
    if (!preview || !review) return undefined
    return {
      preview,
      mode,
      current,
      combined,
      enables,
      enableAfter: review.enableAfter ?? false,
      busy: review.busy,
      error: review.error,
    }
  }
}
