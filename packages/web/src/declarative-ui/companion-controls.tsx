import {
  Button,
  SettingsBlock,
  SettingsDrill,
  SettingsItem,
  SettingsTag,
  Tooltip,
  useSettingsSubpages,
} from '@agnes/web-ui'
import { useLayoutEffect, useSyncExternalStore } from 'react'
import { COMPANION_MODELS, type CompanionView } from './companion.js'
import { CompanionForm, companionError } from './companion-form.js'
import { pluginUiDocument } from './entries.js'
import { pluginUiLocale } from './presentation.js'

const view = pluginUiDocument.companion

function labels({ entry, status, error, busy }: CompanionView) {
  const locale = pluginUiLocale()
  const name = entry.title[locale] ?? entry.title.en
  const zh = locale === 'zh-CN'
  const text = (en: string, cn: string) => (zh ? cn : en)
  const start = status?.running ? text('Focus', '显示') : text('Start', '启动')
  const stop = text(`Stop ${name}`, `停止 ${name}`)
  const retry = text(`Refresh ${name} status`, `刷新 ${name} 状态`)
  const action = !status ? retry : `${status.configured ? start : text('Configure', '配置')} ${name}`
  const unsupported = text(
    `${name} requires the Agnes Harness desktop app on an Apple Silicon Mac running macOS 14 or later.`,
    `${name} 需要在搭载 Apple 芯片、运行 macOS 14 或更高版本的 Mac 上，通过 Agnes Harness 桌面客户端使用。`,
  )
  const state = busy
    ? text('Working…', '处理中…')
    : error
      ? companionError(error)
      : !status
        ? text('Unavailable', '暂不可用')
        : !status.supported
          ? text('Unsupported', '当前环境不支持')
          : !status.configured
            ? text('Not set', '未配置')
            : status.running
              ? text('Running', '运行中')
              : text('Ready', '已就绪')
  const detail = !busy && !error && status?.supported === false ? unsupported : state
  return { name, action, stop, state, detail, retry }
}

export function CompanionButton() {
  const control = useSyncExternalStore(view.subscribe, view.getSnapshot)
  if (!control) return null
  const { status, busy, error, run } = control
  const { name, action, state, detail } = labels(control)
  const label =
    !busy && !error && status?.supported === false
      ? detail
      : `${status?.supported === false ? name : action} · ${state}`
  return (
    <div
      className="sidebar-companion"
      data-configured={status?.configured === true}
      data-running={status?.running}
      data-error={!!error}
    >
      <Tooltip title={label}>
        <Button
          appearance="ghost"
          htmlType="button"
          aria-label={label}
          disabled={busy || status?.supported === false}
          onClick={() => run(status ? 'launch' : 'status')}
        >
          <img src="/skypilot.png" alt="" draggable={false} />
        </Button>
      </Tooltip>
    </div>
  )
}

export function CompanionModels() {
  const control = useSyncExternalStore(view.subscribe, view.getSnapshot)
  const { stack, close } = useSettingsSubpages()
  useLayoutEffect(() => {
    if (control === null && stack[0] === COMPANION_MODELS) close()
  }, [control, stack, close])
  if (!control) return null
  const { status, busy, run } = control
  const { name, action, stop, state, detail, retry } = labels(control)
  return (
    <SettingsDrill
      id={COMPANION_MODELS}
      data-testid="specialized-drill-skypilot"
      icon="audio-lines"
      label={name}
      value={<SettingsTag tone={status?.configured && !control.error ? 'ok' : 'muted'}>{state}</SettingsTag>}
    >
      <SettingsBlock>
        <SettingsItem label={name} description={<span role="status">{detail}</span>}>
          {status?.supported && status.configured && (
            <Button htmlType="button" disabled={busy} onClick={() => run('launch')}>
              {action}
            </Button>
          )}
          {status?.running && (
            <Button htmlType="button" disabled={busy} onClick={() => run('stop')}>
              {stop}
            </Button>
          )}
          {(!status || control.error) && (
            <Button htmlType="button" disabled={busy} onClick={() => run('status')}>
              {retry}
            </Button>
          )}
        </SettingsItem>
      </SettingsBlock>
      {status?.supported && <CompanionForm control={control} />}
    </SettingsDrill>
  )
}
