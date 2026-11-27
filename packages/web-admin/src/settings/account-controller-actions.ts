import type {
  ConfigAccountInput,
  ConfigModel,
  ConfigSnapshot,
  ConfigTestResult,
  ModelSettings,
} from '@agnes/protocol'
import type { Client } from '@agnes/sdk/browser'
import { catalogueErrorText } from './account-compatible.js'
import {
  type AccountRequestInput,
  buildSavePayload,
  collectAccountSaveInputs,
  executeAccountSave,
  resolveSavedAccountId,
  runOAuthModelCheck,
  validateStandardTestResult,
} from './account-controller-helpers.js'
import { endpointHost, fieldError } from './account-form.js'
import { isAuthFailureError, recordAccountVerification } from './account-smart-defaults.js'
import { reportAccountSaved } from './feedback.js'

type Translator = (key: string, vars?: Record<string, string | number>) => string

export async function runAccountConnectionTest(params: {
  automatic: boolean
  client: Client['config']
  isOAuth: boolean
  isCompatible: boolean
  oauthOperationId: string | undefined
  selectedModel: string
  baseUrl: string
  credentialConfigured: boolean
  readRequest(): AccountRequestInput
  ownsTest(): boolean
  getTested(): ConfigTestResult | undefined
  setTested(next: ConfigTestResult | undefined): void
  setTestPending(value: boolean): void
  setLastAuthFailed(value: boolean): void
  onCompatibleListed(result: ConfigTestResult): ConfigTestResult | undefined
  getCompatibleTested(): ConfigTestResult | undefined
  clearErrors(): void
  say(text: string, tone?: '' | 'progress' | 'ok' | 'warn'): void
  setError(error: unknown, notify?: boolean): void
  renderModels(models?: readonly ConfigModel[]): void
  updateButtons(): void
  tr: Translator
}): Promise<void> {
  if (params.oauthOperationId) {
    if (!params.selectedModel) return
    params.setTestPending(true)
    params.clearErrors()
    params.updateButtons()
    await runOAuthModelCheck({
      client: params.client,
      operationId: params.oauthOperationId,
      model: params.selectedModel,
      ownsTest: params.ownsTest,
      onVerified: () => {
        const current = params.getTested()
        if (current) params.setTested({ ...current, verified: true })
      },
      onError: (error) => params.setError(error),
      onDone: () => {
        params.setTestPending(false)
        params.updateButtons()
      },
      say: params.say,
      tr: params.tr,
    })
    return
  }
  let request: AccountRequestInput
  try {
    request = params.readRequest()
  } catch (error) {
    params.setError(error)
    return
  }
  params.setTestPending(true)
  params.clearErrors()
  params.say(params.tr('settings.step.second', { host: endpointHost(params.baseUrl) }), 'progress')
  params.updateButtons()
  try {
    const result = await params.client.test({
      ...request,
      ...(params.isOAuth && params.selectedModel ? { model: params.selectedModel } : {}),
    })
    if (!params.ownsTest()) return
    if (params.isOAuth) params.setTested(result)
    if (params.isCompatible) {
      params.setTested(params.onCompatibleListed(result))
      if (result.verified) params.say(params.tr('settings.step.third', { count: result.models.length }), 'ok')
      else params.say('')
      params.renderModels()
      return
    }
    const verdict = validateStandardTestResult({
      result,
      hasApiKey: Boolean(request.apiKey),
      credentialConfigured: params.credentialConfigured,
      catalogueErrorText,
      tr: params.tr,
    })
    if (verdict.authFailed) params.setLastAuthFailed(true)
    if (verdict.notConfigured) {
      params.say(params.tr('settings.state.notConfigured'))
      return
    }
    if (verdict.error) throw verdict.error
    params.setLastAuthFailed(false)
    params.setTested(result)
    params.say(params.tr('settings.step.third', { count: result.models.length }), 'ok')
    params.clearErrors()
    params.renderModels(result.models)
  } catch (error) {
    if (!params.ownsTest()) return
    if (isAuthFailureError(error)) params.setLastAuthFailed(true)
    const previous = params.getTested()
    params.setTested(
      params.isCompatible
        ? params.getCompatibleTested()
        : params.isOAuth && previous
          ? { ...previous, verified: false }
          : undefined,
    )
    params.renderModels()
    params.setError(error, !params.automatic)
  } finally {
    if (params.ownsTest()) {
      params.setTestPending(false)
      params.updateButtons()
    }
  }
}

export async function runAccountSaveFlow(params: {
  client: Client['config']
  oauthOperationId: string | undefined
  modelId: string
  verifiedByProbe: boolean
  isCompatible: boolean
  editingId: string | undefined
  expectedRevision: number | undefined
  accountName: HTMLInputElement | undefined
  hasModelSettingsControls: boolean
  readRequest(): AccountRequestInput
  readTimeouts(): Parameters<Client['config']['save']>[0]['networkTimeouts']
  readModelSettings(): ModelSettings
  readCompatibleModels(): readonly ConfigModel[]
  readDeclaredModels(): readonly ConfigModel[]
  isCurrent(strict?: boolean): boolean
  hasFormError(): boolean
  clearErrors(): void
  setSavePending(value: boolean): void
  say(text: string, tone?: '' | 'progress' | 'ok' | 'warn'): void
  setError(error: unknown): void
  setRefreshError(message: string): void
  clearApiKey(): void
  onCommitted(saved: ConfigSnapshot): void
  onSaved(saved: ConfigSnapshot): Promise<void>
  onError(error: unknown): void
  onFinishSuccess(): void
  updateButtons(): void
  tr: Translator
}): Promise<void> {
  let request: AccountRequestInput
  let defaultSettings: ModelSettings | undefined
  let networkTimeouts: Parameters<Client['config']['save']>[0]['networkTimeouts']
  try {
    ;({ request, networkTimeouts, defaultSettings } = collectAccountSaveInputs({
      readRequest: params.readRequest,
      readTimeouts: params.readTimeouts,
      readModelSettings: params.readModelSettings,
      hasModelSettingsControls: params.hasModelSettingsControls,
      accountName: params.accountName,
      editingId: params.editingId,
      fieldError,
      tr: params.tr,
    }))
  } catch (error) {
    params.setError(error)
    return
  }
  params.setSavePending(true)
  params.clearErrors()
  params.say(params.tr('settings.step.saving'))
  params.updateButtons()
  try {
    const saved = await executeAccountSave({
      client: params.client,
      oauthId: params.oauthOperationId,
      modelId: params.modelId,
      networkTimeouts,
      defaultSettings,
      savePayload: buildSavePayload({
        request,
        label: params.accountName && params.editingId ? params.accountName.value.trim() : undefined,
        modelId: params.modelId,
        networkTimeouts,
        isCompatible: params.isCompatible,
        compatibleModels: params.isCompatible ? params.readCompatibleModels() : [],
        declaredModels: params.isCompatible ? [] : params.readDeclaredModels(),
        defaultSettings,
        expectedRevision: params.expectedRevision,
      }),
      tr: params.tr,
    })
    recordAccountVerification({
      accountId: resolveSavedAccountId(saved, params.editingId),
      providerId: request.providerId,
      baseUrl: request.baseUrl,
      verifiedByProbe: params.verifiedByProbe,
    })
    if (!params.isCurrent(true)) {
      try {
        await params.onSaved(saved)
      } catch (error) {
        try {
          params.onError(error)
        } catch {
          // Error reporting is best effort after the dialog has gone stale.
        }
      }
      return
    }
    params.onCommitted(saved)
    reportAccountSaved(saved.effect)
    try {
      await params.onSaved(saved)
    } catch {
      params.setRefreshError(params.tr('settings.saved.refreshFailed'))
      return
    }
    if (params.isCurrent(false)) params.onFinishSuccess()
  } catch (error) {
    if (params.isCurrent(true)) params.setError(error)
  } finally {
    if (!params.isCurrent(true) || !params.hasFormError()) params.clearApiKey()
    params.setSavePending(false)
    if (params.isCurrent(false)) params.updateButtons()
  }
}

export async function runAccountRowAction(params: {
  client: Client['config']
  accountId: string
  action: ConfigAccountInput['action']
  expectedRevision: number
  isCurrent(): boolean
  setSavePending(value: boolean): void
  clearApiKey(): void
  updateButtons(): void
  onSaved(saved: ConfigSnapshot): Promise<void>
  setRefreshError(message: string): void
  onApplied(saved: ConfigSnapshot): void
  setError(error: unknown): void
  tr: Translator
}): Promise<void> {
  params.setSavePending(true)
  params.clearApiKey()
  params.updateButtons()
  try {
    const saved = await params.client.account({
      accountId: params.accountId,
      action: params.action,
      expectedRevision: params.expectedRevision,
    })
    reportAccountSaved(saved.effect)
    try {
      await params.onSaved(saved)
    } catch {
      if (params.isCurrent()) params.setRefreshError(params.tr('settings.saved.refreshFailed'))
    }
    if (params.isCurrent()) params.onApplied(saved)
  } catch (error) {
    if (params.isCurrent()) params.setError(error)
  } finally {
    params.setSavePending(false)
    if (params.isCurrent()) params.updateButtons()
  }
}

export async function runVerifyAndSave(params: {
  canRun: boolean
  endpointValid(): boolean
  readInput(): unknown
  setError(error: unknown): void
  needsTest(): boolean
  runTest(): Promise<void>
  canProceedAfterTest(): boolean
  getRevision(): number | undefined
  runSave(): Promise<void>
  hasFormError(): boolean
}): Promise<boolean> {
  if (!params.canRun) return false
  if (!params.endpointValid()) {
    try {
      params.readInput()
    } catch (error) {
      params.setError(error)
    }
    return false
  }
  if (params.needsTest()) await params.runTest()
  if (!params.canProceedAfterTest()) return false
  const previous = params.getRevision()
  await params.runSave()
  return params.getRevision() !== previous && !params.hasFormError()
}
