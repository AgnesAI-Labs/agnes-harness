import type { ConfigAccount, ConfigSnapshot } from '@agnes/protocol'
import {
  createDocumentLocaleSource,
  renderRegion,
  SettingsBlock,
  SettingsDrill,
  SettingsGroup,
  SettingsInfo,
  SettingsTag,
  type Translate,
  UiLocaleProvider,
  type UiLocaleSource,
  unmountRegion,
  useUiText,
  WEB_UI_LOCALE_NAMESPACE,
  webUiLocaleCatalog,
} from '@agnes/web-ui'
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { optionalElement } from './dialog.js'
import {
  getMediaSettingsBinding,
  MediaModelsPanel,
  type MediaSettingsBinding,
  setMediaSettingsBinding,
  subscribeMediaSettingsBinding,
} from './media-models.js'
import { ModelSlotsPanel, type ModelSlotsState, modelSlotsPanel, modelSlotsSettings } from './model-slots.js'
import { KIND_PROVIDERS } from './side-models/model.js'
import { SideModelsPanel, sideModelsPanel } from './side-models.js'
import { getVoiceSettingsBinding, subscribeVoiceSettingsBinding, VoiceSettingsPanel } from './voice.js'

let documentLocale: UiLocaleSource | undefined

function countByKind(accounts: readonly ConfigAccount[], kind: 'decision' | 'voice'): ConfigAccount[] {
  const providers = KIND_PROVIDERS[kind]
  return accounts.filter((account) => providers.includes(account.providerId as never))
}

function modelLabel(
  target: { route: string; model: string } | null | undefined,
  accounts: readonly ConfigAccount[],
): string | undefined {
  if (!target) return undefined
  const account = accounts.find((row) => row.route === target.route)
  const model = account?.models.find((row) => row.id === target.model)
  return model?.name || target.model
}

function SpecializedModelsInner() {
  const { t, locale } = useUiText(WEB_UI_LOCALE_NAMESPACE, webUiLocaleCatalog)
  const zh = locale.toLowerCase().startsWith('zh')
  const binding = useSyncExternalStore(subscribeMediaSettingsBinding, getMediaSettingsBinding)
  const voice = useSyncExternalStore(subscribeVoiceSettingsBinding, getVoiceSettingsBinding)
  const [fallbackConfig, setFallbackConfig] = useState<ConfigSnapshot | undefined>(binding?.configuration)
  const [slotsState, setSlotsState] = useState<ModelSlotsState | undefined>()
  const [voiceAccountRoute, setVoiceAccountRoute] = useState<string>('')

  useEffect(() => {
    if (binding?.configuration !== undefined) setFallbackConfig(binding.configuration)
  }, [binding?.configuration])

  useEffect(() => {
    if (!binding || binding.configuration !== undefined) return
    let live = true
    void binding.client.get().then(
      (snapshot) => {
        if (live) setFallbackConfig(snapshot)
      },
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [binding])

  const effectiveConfig = binding?.configuration ?? fallbackConfig
  const accounts = effectiveConfig?.accounts ?? []

  const refreshSlots = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = await modelSlotsSettings(undefined, signal)
      if (!signal?.aborted) setSlotsState(next)
    } catch {
      // Keep the drill row available even if auxiliary slots fail to read.
    }
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: account removals can prune slots on the backend.
  useEffect(() => {
    const controller = new AbortController()
    void refreshSlots(controller.signal)
    const onChanged = () => void refreshSlots(controller.signal)
    window.addEventListener('agnes:model-slots-changed', onChanged)
    return () => {
      controller.abort()
      window.removeEventListener('agnes:model-slots-changed', onChanged)
    }
  }, [refreshSlots, effectiveConfig?.revision])

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh voice selection summary when accounts change.
  useEffect(() => {
    if (!voice) return
    let live = true
    const load = () => {
      void voice.api.read().then(
        (snapshot) => {
          // An incomplete snapshot leaves the summary unchanged instead of throwing outside the
          // rejection handler, where nothing would catch it.
          if (live && snapshot?.settings) setVoiceAccountRoute(snapshot.settings.account)
        },
        () => undefined,
      )
    }
    load()
    window.addEventListener('agnes:voice-settings-changed', load)
    return () => {
      live = false
      window.removeEventListener('agnes:voice-settings-changed', load)
    }
  }, [voice, effectiveConfig?.revision])

  const decisionAccounts = useMemo(() => countByKind(accounts, 'decision'), [accounts])
  const readyDecisionAccounts = useMemo(
    () => decisionAccounts.filter((row) => row.enabled && row.credentialConfigured),
    [decisionAccounts],
  )
  const voiceAccounts = useMemo(() => countByKind(accounts, 'voice'), [accounts])
  const readyVoiceAccounts = useMemo(
    () => voiceAccounts.filter((row) => row.enabled && row.credentialConfigured),
    [voiceAccounts],
  )

  const auxiliaryHint = useMemo(() => {
    if (!slotsState) {
      return zh ? '后台摘要、自动审阅与验证模型' : 'Background summary, auto-review and verifier models'
    }
    const fastExplicit = modelLabel(slotsState.slots.fast, accounts)
    const fastAuto = modelLabel(slotsState.auto?.fast, accounts)
    const fastText = fastExplicit
      ? fastExplicit
      : fastAuto
        ? zh
          ? `自动（${fastAuto}）`
          : `Auto (${fastAuto})`
        : zh
          ? '未设置'
          : 'Not set'
    const verifierText = modelLabel(slotsState.slots.verifier, accounts) ?? (zh ? '未设置' : 'Not set')
    return zh ? `快速：${fastText} · 验证：${verifierText}` : `Fast: ${fastText} · Verifier: ${verifierText}`
  }, [slotsState, accounts, zh])

  const auxiliaryExplicit = !!(slotsState?.slots.fast || slotsState?.slots.verifier)

  const decisionHint = useMemo(() => {
    if (decisionAccounts.length > 0) {
      return zh
        ? `供工作流判断节点独立调用 · ${decisionAccounts.length} 个账户`
        : `Dedicated model for workflow decision nodes · ${decisionAccounts.length} ${decisionAccounts.length === 1 ? 'account' : 'accounts'}`
    }
    return zh
      ? '供工作流判断节点独立调用 · 尚未添加账户'
      : 'Dedicated model for workflow decision nodes · No accounts yet'
  }, [decisionAccounts.length, zh])

  const voiceHint = useMemo(() => {
    const selected = voiceAccountRoute
      ? readyVoiceAccounts.find((row) => row.route === voiceAccountRoute)
      : readyVoiceAccounts.length === 1
        ? readyVoiceAccounts[0]
        : undefined
    const voiceCountEn = `${voiceAccounts.length} ${voiceAccounts.length === 1 ? 'account' : 'accounts'}`
    if (selected) {
      return zh
        ? `默认：${selected.label} · 语音输入与朗读 · ${voiceAccounts.length} 个账户`
        : `Default: ${selected.label} · Voice input & read-aloud · ${voiceCountEn}`
    }
    if (voiceAccounts.length > 0) {
      return zh
        ? `语音输入、朗读与语音对话 · ${voiceAccounts.length} 个账户`
        : `Voice input, read-aloud & conversation · ${voiceCountEn}`
    }
    return zh
      ? '配置语音模型账户、语音输入与朗读偏好'
      : 'Configure voice model accounts, voice input and read-aloud preferences'
  }, [voiceAccountRoute, readyVoiceAccounts, voiceAccounts.length, zh])

  return (
    <SettingsBlock
      bare
      className="specialized-models-section"
      label={
        <>
          {zh ? '专项模型' : 'Specialized models'}
          <SettingsInfo
            text={
              zh
                ? '统一管理辅助模型、决策模型、语音模型、图像模型与视频模型配置。'
                : 'Manage auxiliary, decision, voice, image and video models in one place.'
            }
          />
        </>
      }
    >
      <SettingsGroup data-testid="specialized-models-group">
        <SettingsDrill
          id="auxiliary-models"
          data-testid="specialized-drill-auxiliary"
          icon="sliders-horizontal"
          label={zh ? '辅助模型' : 'Auxiliary models'}
          hint={auxiliaryHint}
          value={
            <SettingsTag tone={auxiliaryExplicit ? 'ok' : 'muted'}>
              {auxiliaryExplicit ? (zh ? '已配置' : 'Configured') : zh ? '自动' : 'Auto'}
            </SettingsTag>
          }
        >
          <ModelSlotsPanel inline t={t} accounts={accounts} />
        </SettingsDrill>

        <SettingsDrill
          id="decision-models"
          data-testid="specialized-drill-decision"
          icon="code"
          label={zh ? '决策模型' : 'Decision models'}
          hint={decisionHint}
          value={
            <SettingsTag tone={readyDecisionAccounts.length > 0 ? 'ok' : 'muted'}>
              {readyDecisionAccounts.length > 0 ? (zh ? '已配置' : 'Configured') : zh ? '未配置' : 'Not set'}
            </SettingsTag>
          }
        >
          {binding && (
            <SideModelsPanel
              kind="decision"
              client={binding.client}
              configuration={effectiveConfig}
              canSave={binding.canSave}
              {...(binding.credentials ? { credentials: binding.credentials } : {})}
              onSaved={binding.onSaved}
            />
          )}
        </SettingsDrill>

        <SettingsDrill
          id="voice-models"
          data-testid="specialized-drill-voice"
          icon="mic"
          label={zh ? '语音模型' : 'Voice models'}
          hint={voiceHint}
          value={
            <SettingsTag tone={readyVoiceAccounts.length > 0 ? 'ok' : 'muted'}>
              {readyVoiceAccounts.length > 0 ? (zh ? '已配置' : 'Configured') : zh ? '未配置' : 'Not set'}
            </SettingsTag>
          }
        >
          {voice ? (
            <VoiceSettingsPanel api={voice.api} {...(voice.models ? { models: voice.models } : {})} />
          ) : (
            binding && (
              <SideModelsPanel
                kind="voice"
                client={binding.client}
                configuration={effectiveConfig}
                canSave={binding.canSave}
                {...(binding.credentials ? { credentials: binding.credentials } : {})}
                onSaved={binding.onSaved}
              />
            )
          )}
        </SettingsDrill>

        {binding && <MediaModelsPanel {...binding} embedded />}
      </SettingsGroup>
    </SettingsBlock>
  )
}

/**
 * Unified Specialized models section rendered inside Settings → Models (`模型` tab),
 * consolidating Auxiliary, Decision, Voice (full voice settings), Image and Video models.
 */
export function SettingsModelExtras() {
  documentLocale ??= createDocumentLocaleSource({}).source
  return (
    <UiLocaleProvider source={documentLocale}>
      <SpecializedModelsInner />
    </UiLocaleProvider>
  )
}

/** Publishes the shared binding and mounts legacy side/auxiliary regions when present in standalone fixtures. */
export function createSideRegionsMount(tr: Translate) {
  let renderedSlots: HTMLElement | undefined
  let renderedSideModels: HTMLElement | undefined
  return (binding: MediaSettingsBinding): void => {
    setMediaSettingsBinding(binding)
    const slotsHost = optionalElement('config-auxiliary-models', 'div')
    if (renderedSlots && renderedSlots !== slotsHost) unmountRegion(renderedSlots)
    renderedSlots = slotsHost
    if (slotsHost) renderRegion(slotsHost, modelSlotsPanel(binding.configuration, tr))
    const sideHost = optionalElement('config-side-models', 'div')
    if (renderedSideModels && renderedSideModels !== sideHost) unmountRegion(renderedSideModels)
    renderedSideModels = sideHost
    if (sideHost) renderRegion(sideHost, sideModelsPanel(binding))
  }
}
