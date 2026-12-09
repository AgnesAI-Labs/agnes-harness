import type { ConfigAccount, ConfigProvider } from '@agnes/protocol'
import {
  applyProviderSelectionValues,
  applyRelaySwitchValues,
  finalizeProviderSelection,
  finalizeRelaySwitch,
} from './account-controller-helpers.js'
import {
  cleanApiKey,
  isSameDraftOrigin,
  type PreservedAccountDraft,
  presetKeyFor,
  type RelayKeyDetection,
  type RelaySwitchTarget,
} from './account-smart-defaults.js'
import type { RelayPreset } from './account-tiles.js'
import type { SettingsElements } from './dialog.js'

type Translator = (key: string, vars?: Record<string, string | number>) => string

export type WelcomeProviderChoice = Readonly<{ id: string; preset?: RelayPreset | undefined }>

/** Coalesces relay switching, provider-wall selection, and direct welcome-wall tile entry. */
export function createAccountSelectionActions(ctx: {
  ui: Pick<SettingsElements, 'provider' | 'baseUrl' | 'apiKey'>
  getSelectedAccount(): ConfigAccount | undefined
  getPreservedDraft(): PreservedAccountDraft | undefined
  setPreservedDraft(next: PreservedAccountDraft | undefined): void
  setPreferredModelHint(next: string | undefined): void
  setActivePresetKey(next: string): void
  setLastTestAuthFailed(next: boolean): void
  setAccountStep(next: 'provider' | 'connection'): void
  getProviderId(): string
  isOAuth(): boolean
  isCompatible(): boolean
  endpointValid(): boolean
  authorizeDirect(id?: string, preset?: string, url?: string): void
  markCarried(sameOrigin: boolean, hasKey: boolean): void
  suggestLabel(label: string): void
  setPreserving(value: boolean): void
  renderKeyHint(): void
  updateButtons(): void
  resetDraftBaseline?(hasKeptKey: boolean): void
  say(text: string, tone?: '' | 'progress' | 'ok' | 'warn'): void
  runAutoTest(): void
  tr: Translator
}) {
  const finishProviderPick = (
    kept: PreservedAccountDraft | undefined,
    keptKey: string,
    presetKey: string,
    hasPreset: boolean,
  ) =>
    finalizeProviderSelection({
      kept,
      keptKey,
      providerId: ctx.getProviderId(),
      presetKey,
      baseUrl: ctx.ui.baseUrl.value,
      isOAuth: ctx.isOAuth(),
      isCompatible: ctx.isCompatible(),
      hasPreset,
      endpointValid: ctx.endpointValid(),
      setKeyAuthorized: (value) => ctx.markCarried(value, Boolean(keptKey && !ctx.isOAuth())),
      ui: ctx.ui,
      say: ctx.say,
      runAutoTest: ctx.runAutoTest,
      tr: ctx.tr,
    })

  const switchToRelay = (target: RelaySwitchTarget, detection: RelayKeyDetection) => {
    const preservedKey = cleanApiKey(ctx.ui.apiKey.value)
    const presetKey = target.id === 'custom' ? '' : presetKeyFor(target.providerId, target)
    ctx.setPreferredModelHint(detection.preferredModelHint)
    ctx.setPreservedDraft(undefined)
    ctx.setActivePresetKey(presetKey)
    ctx.authorizeDirect(target.providerId, presetKey, target.baseUrl)
    ctx.setLastTestAuthFailed(false)
    applyRelaySwitchValues({
      ui: ctx.ui,
      providerId: target.providerId,
      baseUrl: target.baseUrl,
      preservedKey,
      setPreserving: ctx.setPreserving,
    })
    finalizeRelaySwitch({
      target,
      preservedKey,
      ui: ctx.ui,
      suggestLabel: ctx.suggestLabel,
      renderKeyHint: ctx.renderKeyHint,
      updateButtons: ctx.updateButtons,
      say: ctx.say,
      runAutoTest: ctx.runAutoTest,
      tr: ctx.tr,
    })
  }

  const selectProvider = (id: string, preset?: RelayPreset) => {
    const kept = !ctx.getSelectedAccount() ? ctx.getPreservedDraft() : undefined
    const keptKey = kept?.key ?? ''
    const presetKey = presetKeyFor(id, preset)
    if (!keptKey) ctx.setPreferredModelHint(undefined)
    ctx.setLastTestAuthFailed(false)
    applyProviderSelectionValues({
      ui: ctx.ui,
      id,
      preset,
      keptKey,
      restoredBaseUrl: kept?.customBaseUrl,
      isOAuth: ctx.isOAuth,
      suggestLabel: ctx.suggestLabel,
      setPreserving: ctx.setPreserving,
    })
    ctx.setActivePresetKey(presetKey)
    if (!ctx.isOAuth()) ctx.setPreservedDraft(undefined)
    ctx.setAccountStep('connection')
    ctx.renderKeyHint()
    ctx.updateButtons()
    ctx.resetDraftBaseline?.(Boolean(keptKey))
    finishProviderPick(kept, keptKey, presetKey, Boolean(preset))
  }

  /** Applies a welcome-wall tile choice onto freshly synced fields without firing extra change events. */
  const applyInitialWelcomeChoice = (
    choice: WelcomeProviderChoice,
    kept: PreservedAccountDraft | undefined,
    presetKey: string,
  ): string => {
    const keptKey = kept?.key ?? ''
    if (choice.preset) ctx.ui.baseUrl.value = choice.preset.baseUrl
    else if (ctx.isCompatible()) ctx.ui.baseUrl.value = kept?.customBaseUrl ?? ''
    if (keptKey && !ctx.isOAuth()) ctx.ui.apiKey.value = keptKey
    if (!ctx.isOAuth()) ctx.setPreservedDraft(undefined)
    const hasKeptKey = Boolean(keptKey && !ctx.isOAuth())
    const sameOrigin =
      hasKeptKey && isSameDraftOrigin(kept, ctx.getProviderId(), ctx.ui.baseUrl.value, presetKey)
    ctx.markCarried(sameOrigin, hasKeptKey)
    return keptKey
  }

  const initialLabelBase = (
    choice: WelcomeProviderChoice | undefined,
    providers: readonly ConfigProvider[],
  ): string => choice?.preset?.label ?? providers.find((p) => p.id === ctx.getProviderId())?.label ?? ''

  return {
    switchToRelay,
    selectProvider,
    applyInitialWelcomeChoice,
    finishProviderPick,
    initialLabelBase,
  }
}
