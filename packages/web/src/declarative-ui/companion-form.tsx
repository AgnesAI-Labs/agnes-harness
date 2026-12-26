import {
  Button,
  Field,
  SettingsBlock,
  SettingsInput,
  SettingsSelect,
  SettingsState,
  SettingsToolbar,
} from '@agnes/web-ui'
import { useEffect, useState } from 'react'
import type { CompanionView } from './companion.js'
import type { CompanionClient, CompanionConfig, CompanionModel, CompanionSave } from './companion-client.js'
import {
  isCompanionLiveModel,
  isCompanionSave,
  type LiveProvider,
  liveEndpoints,
  openAiLiveModels,
  openAiLiveVoices,
} from './companion-models.js'
import { pluginUiLocale } from './presentation.js'

const text = (en: string, cn: string) => (pluginUiLocale() === 'zh-CN' ? cn : en)

export function companionError(message: string) {
  switch (message) {
    case 'approval-required':
      return text('Complete approval and try again', '请完成审批后重试')
    case 'running':
      return text('Operation in progress', '操作进行中')
    case 'refused':
      return text('Request refused', '请求被拒绝')
    case 'unknown':
      return text('Result unconfirmed', '结果待确认')
    default:
      return text('Unavailable', '暂不可用')
  }
}

type Loaded = {
  client: CompanionClient
  config: CompanionConfig
  models: CompanionModel[] | undefined
  saved: boolean
}

export function CompanionForm({ control }: { control: CompanionView }) {
  const { client } = control
  const [refresh, setRefresh] = useState({ saved: false })
  const [loaded, setLoaded] = useState<Loaded | null>()
  useEffect(() => {
    let active = true
    void Promise.all([client.config(), client.catalog().catch(() => undefined)]).then(
      ([config, models]) => {
        if (active) setLoaded({ client, config, models, ...refresh })
      },
      () => {
        if (active) setLoaded(null)
      },
    )
    return () => {
      active = false
    }
  }, [client, refresh])
  const reload = (saved: boolean) => {
    setLoaded(undefined)
    setRefresh({ saved })
    if (saved) control.run('status')
  }
  if (loaded?.client !== client)
    return <SettingsBlock state={loaded === null ? 'error' : 'loading'} onReload={() => reload(false)} />
  return <Editor {...loaded} reload={reload} />
}

const workspaceExample = 'wss://WorkspaceId.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime'
const liveDefaults = {
  aliyun: { model: 'qwen3.8-omni-flash-realtime', voice: 'Tina' },
  gemini: { model: 'gemini-live-1', voice: 'Puck' },
  volcengine: { model: '1.3.0.0', voice: 'zh_female_vv_jupiter_bigtts' },
  openai: { model: 'gpt-realtime', voice: 'marin' },
}
const endpoints = {
  openai: 'https://api.openai.com/v1',
  aliyun: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  gemini: 'https://generativelanguage.googleapis.com',
}
type Task = 'save' | 'live' | 'cua'
type Feedback = { task: Task; action: string; error?: string }

function feedbackText({ task, action, error }: Feedback) {
  if (error) return error
  if (action === 'saved')
    return text('Settings saved. New sessions will use these models.', '设置已保存，下次启动时生效。')
  if (action === 'conflict')
    return text(
      'Settings changed elsewhere. Reload before editing again.',
      '配置已在别处更改，请重新加载后再编辑。',
    )
  if (action === 'invalid') return text('Check the model settings and try again.', '请检查模型配置后重试。')
  if (task === 'live') {
    if (action === 'unconfigured') return text('Configure the voice model first.', '请先配置语音模型。')
    return action === 'ok'
      ? text('Voice connection succeeded', '语音模型连接成功')
      : text('Voice connection failed', '语音模型连接失败')
  }
  if (action === 'unconfigured') return text('Configure the execution model first.', '请先配置执行模型。')
  return action === 'ok'
    ? text('Execution connection succeeded', '执行模型连接成功')
    : text('Execution connection failed', '执行模型连接失败')
}

function Editor({ client, config, models, saved, reload }: Loaded & { reload(saved: boolean): void }) {
  const { profiles, manualOffTargets, live: activeLive, manual: activeManual, ...base } = config
  const { hasKey: activeLiveKey, ...initialLive } = activeLive
  const { hasKey: activeManualKey, ...initialManual } = activeManual
  const [changes, setChanges] = useState<CompanionSave>()
  const draft: CompanionSave = changes ?? { ...base, live: initialLive, manual: initialManual }
  const { live, mode, reuse, manual } = draft
  const [pending, setPending] = useState<Task>()
  const [feedback, setFeedback] = useState<Feedback | undefined>(
    saved ? { task: 'save', action: 'saved' } : undefined,
  )
  const conflict = feedback?.action === 'conflict'
  const disabled = !!pending || conflict
  const qwen = !live.provider || live.provider === 'aliyun'
  const savedLive = (provider: LiveProvider | undefined) =>
    !profiles || provider === activeLive.provider
      ? activeLive
      : profiles.live.find((item) => item.provider === provider)
  const savedManual = (provider: typeof manual.provider) =>
    !profiles || provider === activeManual.provider
      ? activeManual
      : profiles.manual.find((item) => item.provider === provider)
  const voice = savedLive(live.provider)
  const execution = savedManual(manual.provider)
  const changedLive = voice?.hasKey && (live.provider !== voice.provider || live.wsUrl !== voice.wsUrl)
  const changedManual =
    execution?.hasKey && (manual.provider !== execution.provider || manual.baseUrl !== execution.baseUrl)
  const needLiveKey = (changedLive || (!voice && activeLiveKey)) && live.apiKey === undefined
  const needManualKey = (changedManual || (!execution && activeManualKey)) && manual.apiKey === undefined
  const needVoice = !live.voice.trim()
  const needManualModel = !!(manual.apiKey ?? (execution?.hasKey && !changedManual)) && !manual.model.trim()
  const selected = models?.find((item) => item.route === reuse.route && item.id === reuse.model)
  const choice = reuse.route ? JSON.stringify([reuse.route, reuse.model]) : ''
  const invalidReuseThinking = !!(
    selected &&
    reuse.thinking &&
    !selected.thinkingLevels.includes(reuse.thinking)
  )
  const trimmedManualUrl = manual.baseUrl.replace(/\/+$/, '')
  const trimmedManualModel = manual.model.trim()
  const validManualUrl =
    !!manual.baseUrl &&
    /^https:\/\/[^\s?#\\/@]+(?:\/[^\s?#\\]*)?$/.test(manual.baseUrl) &&
    URL.canParse(manual.baseUrl)
  const supportsManualOff =
    manual.provider === 'openai' &&
    validManualUrl &&
    !!manualOffTargets?.some(
      (target) =>
        target.models.includes(trimmedManualModel) &&
        target.baseUrls.some((url) => url.replace(/\/+$/, '') === trimmedManualUrl),
    )
  const preservedInactiveManualOff =
    mode === 'reuse' &&
    config.revision > 0 &&
    manual.apiKey === undefined &&
    activeManual.reasoningEffort === 'off' &&
    manual.provider === activeManual.provider &&
    manual.baseUrl === activeManual.baseUrl &&
    trimmedManualModel === activeManual.model.trim()
  const invalidManualOff =
    manual.reasoningEffort === 'off' && !supportsManualOff && !preservedInactiveManualOff
  const valid = isCompanionSave(draft)
  const canSave =
    valid &&
    !needVoice &&
    !needManualModel &&
    !needLiveKey &&
    !needManualKey &&
    !invalidManualOff &&
    !(mode === 'reuse' && invalidReuseThinking)
  const validModel = isCompanionLiveModel(live.model, live.provider)
  const validVad = Number.isInteger(live.vadMs) && live.vadMs >= 200 && live.vadMs <= 5000

  function edit(patch: Partial<CompanionSave>) {
    if (patch.live && (patch.live.provider !== live.provider || patch.live.wsUrl !== live.wsUrl))
      delete patch.live.apiKey
    if (
      patch.manual &&
      (patch.manual.provider !== manual.provider || patch.manual.baseUrl !== manual.baseUrl)
    )
      delete patch.manual.apiKey
    setChanges({ ...draft, ...patch })
    setFeedback(undefined)
  }

  async function perform(task: Task) {
    setPending(task)
    setFeedback(undefined)
    try {
      const { action } = task === 'save' ? await client.save(draft) : await client.test(task)
      if (action === 'saved') reload(true)
      else setFeedback({ task, action })
    } catch (error) {
      setFeedback({ task, action: 'error', error: companionError((error as Error).message) })
    } finally {
      setPending(undefined)
    }
  }

  function keyField(purpose: 'live' | 'manual', needsKey: boolean) {
    const hasKey = (purpose === 'live' ? voice : execution)?.hasKey
    const { apiKey } = draft[purpose]
    const clear = apiKey === ''
    const replace = (value?: string) => {
      const next = { ...draft[purpose] }
      if (value === undefined) delete next.apiKey
      else next.apiKey = value
      edit({ [purpose]: next })
    }
    return (
      <Field
        label={
          purpose === 'live'
            ? qwen
              ? text('Qwen API key', '千问 API Key')
              : text('Live API key', '实时视听 API Key')
            : text('Execution API key', '执行模型 API Key')
        }
        labelAction={
          hasKey && (
            <Button
              size="small"
              appearance="ghost"
              htmlType="button"
              id={`skypilot-clear-${purpose}`}
              disabled={disabled}
              onClick={() => replace(clear ? undefined : '')}
            >
              {clear ? text('Undo', '撤销') : text('Remove key', '移除密钥')}
            </Button>
          )
        }
        error={
          needsKey &&
          (hasKey
            ? text(
                'Target changed. Enter a new key or remove the old one.',
                '目标已更改，请重新输入或移除原密钥。',
              )
            : text('Enter an API key for this provider.', '请填写该服务商的 API Key。'))
        }
        hint={clear && text('Key will be removed on save.', '保存后将移除密钥。')}
      >
        <SettingsInput
          id={`skypilot-${purpose}-key`}
          type="password"
          autoComplete="off"
          spellCheck={false}
          maxLength={4096}
          disabled={disabled || clear}
          placeholder={
            hasKey && !needsKey && !clear ? text('Saved · Leave blank to keep', '已保存，留空保留') : ''
          }
          ref={(node) => {
            // Restore typed keys on a mode switch without serializing them into markup.
            if (node && node.value !== (apiKey ?? '')) node.value = apiKey ?? ''
          }}
          onChange={(event) => replace(event.currentTarget.value || undefined)}
        />
      </Field>
    )
  }

  function testButton(task: 'live' | 'cua') {
    return (
      <Button
        htmlType="button"
        size="small"
        id={`skypilot-test-${task}`}
        aria-label={
          task === 'live'
            ? text('Test voice connection', '测试语音模型连接')
            : text('Test execution connection', '测试执行模型连接')
        }
        disabled={disabled || !!changes}
        loading={pending === task}
        onClick={() => void perform(task)}
      >
        {text('Test connection', '测试连接')}
      </Button>
    )
  }

  function result(task: Task) {
    if (feedback?.task !== task) return null
    return (
      <SettingsState tone={feedback.action === 'ok' || feedback.action === 'saved' ? 'success' : 'error'}>
        {feedbackText(feedback)}
      </SettingsState>
    )
  }

  return (
    <>
      <SettingsBlock
        label={
          live.provider
            ? text('Live audio and screen', '实时视听')
            : text('Qwen full-duplex voice', '千问全双工语音')
        }
        actions={testButton('live')}
      >
        <div className="companion-model-fields">
          {live.provider && (
            <Field
              className="companion-wide"
              label={text('Live provider', '实时视听服务商')}
              hint={text(
                'The selected provider receives audio, screen images and task context. Restart SkyPilot after saving.',
                '所选服务商会接收音频、屏幕画面和任务上下文。保存后请重新启动 SkyPilot。',
              )}
            >
              <SettingsSelect
                id="skypilot-live-provider"
                disabled={disabled}
                value={live.provider}
                onChange={(event) => {
                  const provider = event.currentTarget.value as LiveProvider
                  const wsUrl = provider === 'aliyun' ? '' : liveEndpoints[provider]
                  const { hasKey, ...saved } = savedLive(provider) ?? activeLive
                  edit({
                    live:
                      saved.provider === provider
                        ? saved
                        : { provider, wsUrl, ...liveDefaults[provider], vadMs: 600 },
                  })
                }}
              >
                <option value="aliyun">{text('Alibaba Cloud Bailian · Qwen', '阿里云百炼 · 千问')}</option>
                <option value="gemini">
                  {text('Google Gemini Live (up to 1 frame/s)', 'Google Gemini Live（画面每秒最多 1 帧）')}
                </option>
                <option value="volcengine">
                  {text(
                    'Volcengine SeedRealtime (no text prompts)',
                    '火山引擎 SeedRealtime（不支持文字提问）',
                  )}
                </option>
                <option value="openai">
                  {text(
                    'OpenAI Realtime (on-demand screenshots may miss changes)',
                    'OpenAI Realtime（按需截图，可能漏掉变化）',
                  )}
                </option>
              </SettingsSelect>
            </Field>
          )}
          <Field
            className="companion-wide"
            label={
              qwen
                ? text('Bailian workspace WSS URL', '百炼业务空间 WSS 地址')
                : text('Provider WSS URL', '服务商 WSS 地址')
            }
            hint={
              qwen
                ? text(
                    'Replace WorkspaceId with your workspace ID. Use cn-beijing or ap-southeast-1. Omit ?model.',
                    '将 WorkspaceId 替换为业务空间 ID，地域可用 cn-beijing 或 ap-southeast-1，无需添加 ?model 参数。',
                  )
                : live.provider === 'volcengine'
                  ? text(
                      'Ask questions using the microphone. Text prompts are unavailable.',
                      '请使用麦克风提问，暂不支持文字提问。',
                    )
                  : live.provider === 'openai' &&
                    text(
                      'Uses on-demand screenshots and may miss changes between them.',
                      '按需发送截图，可能遗漏两次截图之间的变化。',
                    )
            }
          >
            <SettingsInput
              id="skypilot-live-url"
              type="url"
              disabled={disabled}
              readOnly={!qwen}
              value={live.wsUrl}
              maxLength={2048}
              placeholder={qwen ? workspaceExample : undefined}
              onChange={(event) => edit({ live: { ...live, wsUrl: event.currentTarget.value } })}
            />
          </Field>
          <Field
            label={qwen ? text('Qwen realtime model', '千问实时模型') : text('Live model', '实时视听模型')}
            error={
              !validModel && text('Enter a Qwen Omni Realtime model ID.', '请输入千问 Omni 实时模型 ID。')
            }
          >
            {live.provider === 'openai' ? (
              <SettingsSelect
                id="skypilot-live-model"
                disabled={disabled}
                value={live.model}
                onChange={(event) => edit({ live: { ...live, model: event.currentTarget.value } })}
              >
                {openAiLiveModels.map((model) => (
                  <option key={model} value={model}>
                    {model}
                  </option>
                ))}
              </SettingsSelect>
            ) : (
              <SettingsInput
                id="skypilot-live-model"
                disabled={disabled}
                readOnly={!qwen}
                value={live.model}
                maxLength={256}
                onChange={(event) => edit({ live: { ...live, model: event.currentTarget.value } })}
              />
            )}
          </Field>
          {keyField('live', needLiveKey)}
          <Field
            label={text('Voice', '音色')}
            error={needVoice && text('Enter a voice name.', '请输入音色名称。')}
          >
            {live.provider === 'openai' ? (
              <SettingsSelect
                id="skypilot-voice"
                disabled={disabled}
                value={live.voice}
                onChange={(event) => edit({ live: { ...live, voice: event.currentTarget.value } })}
              >
                {openAiLiveVoices.map((voice) => (
                  <option key={voice} value={voice}>
                    {voice}
                  </option>
                ))}
              </SettingsSelect>
            ) : (
              <SettingsInput
                id="skypilot-voice"
                disabled={disabled}
                value={live.voice}
                maxLength={128}
                onChange={(event) => edit({ live: { ...live, voice: event.currentTarget.value } })}
              />
            )}
          </Field>
          {live.provider !== 'volcengine' && (
            <Field
              label={text('VAD silence (ms)', 'VAD 静音时长（毫秒）')}
              error={
                !validVad && text('Enter a whole number from 200 to 5000.', '请输入 200 至 5000 之间的整数。')
              }
            >
              <SettingsInput
                id="skypilot-vad"
                type="number"
                min={200}
                max={5000}
                disabled={disabled}
                value={live.vadMs || ''}
                onChange={(event) => edit({ live: { ...live, vadMs: Number(event.currentTarget.value) } })}
              />
            </Field>
          )}
        </div>
        {result('live')}
      </SettingsBlock>

      <SettingsBlock label={text('Execution model', '执行模型')} actions={testButton('cua')}>
        <p className="agnes-settings-note">
          {text(
            'Choose a fast model that supports images and tool calls. If available, turn off thinking to reduce waiting time.',
            '建议选择响应快、支持图片和工具调用的执行模型。如果模型支持，建议关闭思考，减少操作等待时间。',
          )}
        </p>
        <div className="companion-model-fields">
          <Field label={text('Model source', '模型来源')}>
            <SettingsSelect
              id="skypilot-mode"
              disabled={disabled}
              value={mode}
              onChange={(event) => edit({ mode: event.currentTarget.value as CompanionSave['mode'] })}
            >
              <option value="reuse">{text('Reuse an AGH model', '复用 AGH 模型')}</option>
              <option value="manual">{text('Set up manually', '手动配置')}</option>
            </SettingsSelect>
          </Field>
          {mode === 'reuse' ? (
            <>
              <Field
                label={text('AGH account and model', 'AGH 账号与模型')}
                hint={
                  !models
                    ? text(
                        'Could not load AGH models. Reload or set up manually.',
                        '无法加载 AGH 模型，请重新加载或手动配置。',
                      )
                    : !models.length &&
                      text(
                        'No available models support both images and tools.',
                        '暂无支持图片与工具调用的可用模型。',
                      )
                }
              >
                <SettingsSelect
                  id="skypilot-reuse"
                  value={choice}
                  disabled={disabled || !models}
                  onChange={(event) => {
                    const model = models?.find(
                      (item) => JSON.stringify([item.route, item.id]) === event.currentTarget.value,
                    )
                    edit({ reuse: { route: model?.route ?? '', model: model?.id ?? '', thinking: '' } })
                  }}
                >
                  <option value="">{text('Not set', '未配置')}</option>
                  {choice && !selected && (
                    <option disabled value={choice}>
                      {reuse.route} · {reuse.model} · {text('Unavailable', '暂不可用')}
                    </option>
                  )}
                  {models?.map((item) => {
                    const value = JSON.stringify([item.route, item.id])
                    return (
                      <option key={value} value={value}>
                        {item.route} · {item.name || item.id}
                      </option>
                    )
                  })}
                </SettingsSelect>
              </Field>
              {!!(selected?.thinkingLevels.length || reuse.thinking) && (
                <Field
                  label={text('Thinking level', '推理偏好')}
                  error={
                    invalidReuseThinking &&
                    text(
                      'This thinking level is no longer available for the selected model. Choose Default or another level.',
                      '当前模型已不提供此档位，请选择默认或其他可用档位。',
                    )
                  }
                >
                  <SettingsSelect
                    id="skypilot-thinking"
                    value={reuse.thinking}
                    disabled={disabled || !selected}
                    onChange={(event) => edit({ reuse: { ...reuse, thinking: event.currentTarget.value } })}
                  >
                    <option value="">{text('Default', '默认')}</option>
                    {invalidReuseThinking && (
                      <option disabled value={reuse.thinking}>
                        {reuse.thinking === 'off'
                          ? text('Thinking off (unavailable)', '关闭思考（当前不可用）')
                          : `${reuse.thinking} (${text('unavailable', '当前不可用')})`}
                      </option>
                    )}
                    {selected?.thinkingLevels.map((level) => (
                      <option key={level} value={level}>
                        {level === 'off' ? text('Thinking off', '关闭思考') : level}
                      </option>
                    ))}
                  </SettingsSelect>
                </Field>
              )}
            </>
          ) : (
            <>
              <Field label={text('Provider', '服务商')}>
                <SettingsSelect
                  id="skypilot-provider"
                  value={manual.provider}
                  disabled={disabled}
                  onChange={(event) => {
                    const provider = event.currentTarget.value as keyof typeof endpoints
                    const { hasKey, ...saved } = savedManual(provider) ?? activeManual
                    edit({
                      manual:
                        saved.provider === provider
                          ? saved
                          : { provider, baseUrl: endpoints[provider], model: '', reasoningEffort: 'low' },
                    })
                  }}
                >
                  <option value="openai">{text('OpenAI compatible', 'OpenAI 兼容')}</option>
                  <option value="aliyun">{text('Alibaba Cloud Bailian', '阿里云百炼')}</option>
                  <option value="gemini">{text('Gemini (Google API)', 'Gemini（Google 官方接口）')}</option>
                </SettingsSelect>
              </Field>
              <Field className="companion-wide" label={text('HTTPS base URL', 'HTTPS 服务地址')}>
                <SettingsInput
                  id="skypilot-manual-url"
                  type="url"
                  disabled={disabled}
                  readOnly={manual.provider === 'gemini'}
                  value={manual.baseUrl}
                  maxLength={2048}
                  onChange={(event) => edit({ manual: { ...manual, baseUrl: event.currentTarget.value } })}
                />
              </Field>
              <Field
                label={text('Model ID', '模型 ID')}
                error={
                  needManualModel && text('Enter the model ID for this key.', '请输入此密钥对应的模型 ID。')
                }
              >
                <SettingsInput
                  id="skypilot-manual-model"
                  disabled={disabled}
                  value={manual.model}
                  maxLength={256}
                  onChange={(event) => edit({ manual: { ...manual, model: event.currentTarget.value } })}
                />
              </Field>
              {keyField('manual', needManualKey)}
              <Field
                label={text('Reasoning effort', '推理强度')}
                error={
                  invalidManualOff &&
                  text(
                    'Thinking off is not confirmed for this URL and model. Choose another level or restore the previous setup.',
                    '当前地址和模型无法确认支持关闭思考，请选择其他档位或恢复原配置。',
                  )
                }
                hint={
                  manual.provider === 'aliyun'
                    ? text(
                        'Bailian requests already try to disable thinking by default when supported by the model; this effort setting is not sent.',
                        '当前百炼请求已默认尝试关闭思考，实际支持情况取决于模型，强度档位不参与请求。',
                      )
                    : manual.provider === 'gemini'
                      ? text(
                          'The current Gemini execution endpoint does not use this effort setting.',
                          '当前 Gemini 执行接口不使用此强度设置。',
                        )
                      : !supportsManualOff &&
                        !invalidManualOff &&
                        manualOffTargets !== undefined &&
                        !!trimmedManualModel &&
                        validManualUrl &&
                        text(
                          'Thinking off is not yet confirmed for this URL and model. You can also reuse an AGH model that offers it.',
                          '尚未确认这一组合支持关闭思考。也可以复用 AGH 中提供该选项的模型。',
                        )
                }
              >
                <SettingsSelect
                  id="skypilot-reasoning"
                  value={manual.reasoningEffort}
                  disabled={disabled}
                  onChange={(event) =>
                    edit({
                      manual: {
                        ...manual,
                        reasoningEffort: event.currentTarget.value as typeof manual.reasoningEffort,
                      },
                    })
                  }
                >
                  <option value="low">{text('Low', '低')}</option>
                  <option value="medium">{text('Medium', '中')}</option>
                  <option value="high">{text('High', '高')}</option>
                  {(supportsManualOff || manual.reasoningEffort === 'off') && (
                    <option disabled={!supportsManualOff} value="off">
                      {text('Thinking off', '关闭思考')}
                    </option>
                  )}
                </SettingsSelect>
              </Field>
            </>
          )}
        </div>
        {result('cua')}
      </SettingsBlock>
      <p className="agnes-settings-note">
        {text(
          'Save before testing. Tests use saved settings and never capture your screen.',
          '请先保存再测试。测试使用已保存的配置，不采集屏幕。',
        )}
      </p>
      {invalidManualOff && mode === 'reuse' && (
        <SettingsState tone="error">
          {text(
            'Return to manual setup to change Thinking off or reload settings.',
            '请回到手动配置，修正关闭思考的选择或重新加载。',
          )}
        </SettingsState>
      )}
      {(needManualKey || needManualModel) && mode === 'reuse' && (
        <SettingsState tone="error">
          {text('Check the model ID and key in manual setup.', '请检查手动配置中的模型 ID 和密钥。')}
        </SettingsState>
      )}
      {changes && !valid && validModel && validVad && !needVoice && !needManualModel && (
        <SettingsState tone="error">
          {text(
            'Check the workspace WSS and manual HTTPS URLs. Each key needs its own URL.',
            '请检查业务空间 WSS 地址和手动配置的 HTTPS 服务地址。填写密钥时需提供对应地址。',
          )}
        </SettingsState>
      )}
      {result('save')}
      <SettingsToolbar>
        <Button htmlType="button" id="skypilot-reload" disabled={!!pending} onClick={() => reload(false)}>
          {text('Reload settings', '重新加载')}
        </Button>
        <Button
          htmlType="button"
          id="skypilot-save"
          appearance="primary"
          loading={pending === 'save'}
          disabled={disabled || !changes || !canSave}
          onClick={() => void perform('save')}
        >
          {text('Save', '保存')}
        </Button>
      </SettingsToolbar>
    </>
  )
}
