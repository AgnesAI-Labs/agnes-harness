import type { LocaleCatalog } from '@agnes/web-client'

const channelLocaleCatalog: LocaleCatalog = {
  en: {
    'channel.bot.bind': 'Bind {channel}',
    'channel.bot.reauthorize': 'Re-authorize {channel}',
    'channel.bot.approval':
      'Approve this request to reveal the QR code and create a conversation for the bot.',
    'channel.bot.reauthApproval': 'Approve this request to renew the same bot’s connection.',
    'channel.bot.conflict':
      'This bot conflicts with an existing binding. Review your connections and try again.',
    'channel.bot.unavailableAuth': 'The bot could not be bound. Try again.',
    'channel.bot.refused': 'The binding request was declined.',
    'channel.bot.unconfirmed': 'Binding could not be confirmed. Retry to check the same attempt.',
    'channel.bot.unavailable': 'This connection has another binding you cannot access.',
    'channel.bot.statusUnavailable': 'Connection status unavailable. Refresh to retry.',
    'channel.bot.recovery': 'The bot failed to start. You can unbind it.',
    'channel.connection.enter': 'Enter conversation',
    'channel.auth.starting': 'Preparing sign-in…',
    'channel.auth.qrLabel': 'Channel sign-in QR code',
    'channel.auth.qrInvalid': 'Unable to render QR code.',
    'channel.auth.qrHint': 'Scan this QR code with your mobile app to connect.',
    'channel.auth.waitingScan': 'Waiting for scan',
    'channel.auth.scanned': 'QR scanned — confirm sign-in on your device.',
    'channel.auth.verifyPrompt': 'Enter the verification code sent to your device.',
    'channel.auth.verifyPlaceholder': 'Verification code',
    'channel.auth.verifySubmit': 'Verify',
    'channel.auth.verifyInvalid': 'Enter a valid verification code ({min}-{max} characters).',
    'channel.auth.expiresIn': 'Expires in {seconds}s',
    'channel.auth.expired': 'Sign-in code expired. Try again to generate a new one.',
    'channel.auth.failed': 'Sign-in could not be completed. Please try again.',
    'channel.auth.cancelled': 'Sign-in cancelled.',
    'channel.auth.cancel': 'Cancel',
    'channel.auth.retry': 'Try again',
    'channel.status.ready': 'Ready',
    'channel.status.connected': 'Connected',
    'channel.status.connecting': 'Connecting',
    'channel.status.reconnecting': 'Reconnecting',
    'channel.status.degraded': 'Degraded',
    'channel.status.authExpired': 'Auth expired',
    'channel.status.failed': 'Failed',
    'channel.status.disconnected': 'Disconnected',
    'channel.status.loading': 'Loading',
    'channel.status.degradedHint': 'Connection is degraded; some features may be unavailable.',
    'channel.status.authExpiredHint':
      'Credentials expired. Re-authenticate or update credentials to reconnect.',
  },
  'zh-CN': {
    'channel.bot.bind': '绑定{channel}',
    'channel.bot.reauthorize': '重新授权{channel}',
    'channel.bot.approval': '批准后将显示二维码。扫码确认后会创建机器人的临时会话。',
    'channel.bot.reauthApproval': '请批准本次请求，为同一机器人恢复连接。',
    'channel.bot.conflict': '此机器人与已有绑定冲突。请检查连接后重试。',
    'channel.bot.unavailableAuth': '暂时无法完成机器人绑定，请重试。',
    'channel.bot.refused': '绑定请求已被拒绝。',
    'channel.bot.unconfirmed': '暂时无法确认绑定结果，重试可继续核对这次绑定。',
    'channel.bot.unavailable': '此连接包含你无法访问的绑定。',
    'channel.bot.statusUnavailable': '暂时无法读取连接状态，请刷新后重试。',
    'channel.bot.recovery': '机器人启动失败，可以解除绑定。',
    'channel.connection.enter': '进入对话',
    'channel.auth.starting': '正在准备登录…',
    'channel.auth.qrLabel': '频道登录二维码',
    'channel.auth.qrInvalid': '无法生成二维码。',
    'channel.auth.qrHint': '使用手机客户端扫描上方二维码完成连接。',
    'channel.auth.waitingScan': '等待扫码',
    'channel.auth.scanned': '已扫码，请在设备上确认登录。',
    'channel.auth.verifyPrompt': '请输入发送到设备的验证码。',
    'channel.auth.verifyPlaceholder': '输入验证码',
    'channel.auth.verifySubmit': '提交验证',
    'channel.auth.verifyInvalid': '请输入有效的验证码（{min}-{max} 位）。',
    'channel.auth.expiresIn': '剩余 {seconds} 秒过期',
    'channel.auth.expired': '登录码已过期，请重试获取新的登录码。',
    'channel.auth.failed': '登录未能完成，请重试。',
    'channel.auth.cancelled': '已取消登录。',
    'channel.auth.cancel': '取消',
    'channel.auth.retry': '重试',
    'channel.status.ready': '就绪',
    'channel.status.connected': '已连接',
    'channel.status.connecting': '连接中',
    'channel.status.reconnecting': '重连中',
    'channel.status.degraded': '连接降级',
    'channel.status.authExpired': '认证已过期',
    'channel.status.failed': '连接失败',
    'channel.status.disconnected': '未连接',
    'channel.status.loading': '读取中',
    'channel.status.degradedHint': '连接处于降级状态，部分功能可能暂不可用。',
    'channel.status.authExpiredHint': '凭据已过期，请重新认证或更新凭据以恢复连接。',
  },
}

export function channelText(
  key: string,
  vars?: Readonly<Record<string, string | number>>,
  language?: string,
): string {
  const lang =
    language ??
    (typeof document !== 'undefined' && document.documentElement.lang === 'zh-CN' ? 'zh-CN' : 'en')
  const dict = channelLocaleCatalog[lang === 'zh-CN' ? 'zh-CN' : 'en']
  const template = dict?.[key] ?? channelLocaleCatalog.en?.[key] ?? key
  if (!vars) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.hasOwn(vars, name) ? String(vars[name]) : match,
  )
}
