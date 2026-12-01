import type { PackageInstalledDescriptor } from '@agnes/protocol'
import { Badge } from './ui/badge.js'
import { Button } from './ui/button.js'
import { MetaText } from './ui/tag.js'
import { type LocaleCatalog, useUiText } from './ui-locale.js'

type Status = NonNullable<PackageInstalledDescriptor['primaryStatus']>
const catalog: LocaleCatalog = {
  en: {
    ready: 'Enabled',
    blocked: 'Needs attention',
    'restart-required': 'After restart',
    'historical-only': 'Inactive for new conversations',
    disabled: 'Disabled',
    untrusted: 'Permissions to review',
    trust: 'Review permissions',
    enable: 'Enable',
    'configure-credential': 'Set up',
    'install-dependency': 'Install dependency',
    restart: 'Restart instructions',
    repin: 'Review pins',
    'setup-needed': 'Setup needed',
    'reason.trust-required': 'Review what this plugin can access before enabling it.',
    'reason.restart-required': 'The change takes effect after a restart.',
    'reason.historical-only': 'Existing conversations keep using their current version.',
    'reason.dependency-missing': 'This plugin needs another plugin to work.',
    'reason.policy-blocked': 'Check this plugin’s permissions in its details.',
    'reason.activation-failed': 'Open details to see how to get this plugin working.',
    'reason.starting': 'Setting up the plugin.',
    'reason.observation-unavailable': 'The current state will appear when it can be checked.',
    'reason.not-running': 'Open the plugin details to check its setup.',
    'reason.ready-with-history': 'Existing conversations keep using their current version.',
    unconfirmed: 'Check this plugin’s details for its current state.',
  },
  'zh-CN': {
    ready: '已启用',
    blocked: '需要检查',
    'restart-required': '重启后生效',
    'historical-only': '新对话已停用',
    disabled: '已停用',
    untrusted: '待确认权限',
    trust: '查看权限',
    enable: '启用',
    'configure-credential': '去配置',
    'install-dependency': '安装依赖',
    restart: '重启说明',
    repin: '审阅固定版本',
    'setup-needed': '待补齐配置',
    'reason.trust-required': '确认插件可以访问哪些内容，再决定是否启用。',
    'reason.restart-required': '变更将在重启后生效。',
    'reason.historical-only': '已有对话继续使用原来的版本。',
    'reason.dependency-missing': '此插件需要另一个插件才能使用。',
    'reason.policy-blocked': '请在插件详情中查看需要确认的权限。',
    'reason.activation-failed': '打开详情查看如何恢复使用。',
    'reason.starting': '正在准备插件。',
    'reason.observation-unavailable': '检查完成后会显示当前状态。',
    'reason.not-running': '打开插件详情检查设置。',
    'reason.ready-with-history': '已有对话继续使用原来的版本。',
    unconfirmed: '打开插件详情查看当前状态。',
  },
}

/** One backend-owned primary status. No client-side readiness or authorization inference. */
export function PluginPrimaryStatus({
  status,
  action,
}: {
  status: Status | undefined
  action?: { disabled: boolean; run(): void | Promise<void> } | undefined
}) {
  const { t } = useUiText('@agnes/web-ui/plugin-primary-status', catalog)
  const state = status?.state ?? 'blocked'
  const setup = status?.nextAction === 'configure-credential' || status?.reasonCode === 'dependency-missing'
  const reasonKey = `reason.${status?.reasonCode}`
  const reason = t(reasonKey)
  // Healthy enabled/disabled rows speak through their switch; only non-nominal states carry extra reason copy.
  const explanation =
    state === 'ready' || state === 'disabled' ? '' : reason !== reasonKey ? reason : t('unconfirmed')
  return (
    <div data-testid="plugin-primary-status" data-state={state}>
      <Badge
        tone={
          state === 'ready'
            ? 'ok'
            : state === 'untrusted' || state === 'blocked'
              ? 'bad'
              : state === 'restart-required'
                ? 'warn'
                : 'off'
        }
      >
        {t(setup ? 'setup-needed' : state)}
      </Badge>
      {explanation && (
        <>
          {' '}
          <MetaText data-testid="plugin-status-reason">{explanation}</MetaText>
        </>
      )}
      {status && status.nextAction !== 'none' && action && (
        <Button
          size="small"
          disabled={action.disabled}
          onClick={(event) => {
            event.stopPropagation()
            void action.run()
          }}
        >
          {t(status.nextAction)}
        </Button>
      )}
    </div>
  )
}
