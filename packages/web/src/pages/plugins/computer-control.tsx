import {
  Badge,
  Button,
  Disclosure,
  Icon,
  IconButton,
  ListRow,
  Menu,
  MetaText,
  PushPage,
  SettingsGroup,
  SettingsItem,
  SettingsSelect,
  SettingsState,
  StateSwitch,
  useDocumentLanguage,
  usePushStack,
} from '@agnes/web-ui'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { PluginView } from './admin-view.js'

export const desktopPackage = '@agnes/computer-use'
type Permission = 'accessibility' | 'screenRecording'
type State = {
  enabled: boolean
  update: boolean
  installed: boolean
  requested: boolean
  helper: boolean
  ready: boolean
  desktopPeer: 'verified' | 'mismatch' | 'unavailable'
  connection: 'verified' | 'timeout' | 'version' | 'unavailable' | 'expired'
  available: boolean
  permissions: Record<Permission, boolean | null>
  probeFailed: boolean
  helperUnverified: boolean
  inputIsolated: boolean
  guiding?: Permission
  animation: boolean
  mode: 'app' | 'step'
  history?: { id: string; until: number }[]
  grants: { id: string; name: string; bundle: string; term: 'session' | 'persistent' }[]
}
type Operation =
  | 'status'
  | 'enable'
  | 'disable'
  | 'permissions'
  | 'settings'
  | 'mode'
  | 'revoke'
  | 'animation'
type Bridge = { settings(action: Operation, value?: string | boolean): Promise<State> }
function bridge() {
  return (window as Window & { aghComputerUse?: Bridge }).aghComputerUse
}
export function hasComputerControl() {
  return typeof window !== 'undefined' && !!bridge()
}
const helperName = 'AGH Computer Use.app'
const changed = 'agh-control-changed'
function useControl(view: PluginView | undefined, details = false) {
  const pages = usePushStack()
  const inspecting = details && pages.stack.at(-1) === 'computer-control'
  const [state, set] = useState<State>()
  const [busy, pending] = useState<Operation>()
  const [requested, request] = useState<string>()
  const [failed, fail] = useState<Operation>()
  const [revoked, reportRevoked] = useState(false)
  const working = useRef(false)
  const generation = useRef(0)
  const zh = useDocumentLanguage() === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const refresh = useRef(view)
  refresh.current = view
  const run = useCallback(async (action: Operation, value?: string | boolean) => {
    const port = bridge()
    if (!port || working.current) return
    working.current = true
    generation.current++
    if (action === 'status') set((old) => old && { ...old, ready: false, connection: 'expired' })
    request(action === 'permissions' && typeof value === 'string' ? value : undefined)
    pending(action)
    fail(undefined)
    reportRevoked(false)
    try {
      const next = await port.settings(action, value)
      generation.current++
      set(next)
      if (action === 'revoke') {
        if (next.history?.some((row) => row.id === value) || next.grants.some((row) => row.id === value))
          fail(action)
        else reportRevoked(true)
      }
      if (action !== 'status') {
        window.dispatchEvent(new Event(changed))
        if (action === 'enable' || action === 'disable') await refresh.current?.refresh()
      }
      return next
    } catch {
      generation.current++
      set((old) => old && { ...old, ready: false, connection: 'unavailable' })
      fail(action)
    } finally {
      request(undefined)
      pending(undefined)
      working.current = false
    }
  }, [])
  useEffect(() => {
    const check = () => void run('status')
    check()
    window.addEventListener('focus', check)
    window.addEventListener(changed, check)
    return () => {
      window.removeEventListener('focus', check)
      window.removeEventListener(changed, check)
    }
  }, [run])
  // The permission command holds a lease until the native guide exits.
  // Keep showing current OS grants without enabling another concurrent guide.
  useEffect(() => {
    if (busy !== 'permissions' && !state?.guiding) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      const current = generation.current
      try {
        const next = await bridge()?.settings('status')
        if (active && current === generation.current && next && (working.current || !busy)) set(next)
      } catch {
        if (active && current === generation.current)
          set((old) => old && { ...old, ready: false, connection: 'unavailable' })
      }
      if (active) timer = setTimeout(poll, 1500)
    }
    timer = setTimeout(poll, 1000)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [busy, state?.guiding])
  // Refresh only the visible detail page. Never replay a permission request or a user action.
  useEffect(() => {
    if (!inspecting || !state?.enabled || !state.helper || state.guiding || busy) return
    const check = () => {
      if (!document.hidden) void run('status')
    }
    document.addEventListener('visibilitychange', check)
    const timer = state.connection === 'verified' ? setTimeout(check, 15000) : undefined
    return () => {
      document.removeEventListener('visibilitychange', check)
      clearTimeout(timer)
    }
  }, [inspecting, state, busy, run])
  // A status command is a short-lived connection, never an execution grant.
  useEffect(() => {
    if (state?.connection !== 'verified') return
    const timer = setTimeout(() => {
      set((old) => (old === state ? { ...old, ready: false, connection: 'expired' } : old))
    }, 30000)
    return () => clearTimeout(timer)
  }, [state])
  const disabled = !view?.canEffect('packages.activate') || !view.state.inventoryAuthoritative
  const name = t('电脑控制', 'Computer Use')
  const guiding = requested ?? state?.guiding
  const connection =
    busy === 'status'
      ? t('正在连接…', 'Connecting…')
      : state?.connection === 'verified'
        ? t('本次握手成功', 'Last handshake succeeded')
        : state?.connection === 'version'
          ? t(
              '版本不匹配，请成套更新 Desktop 和组件',
              'Version mismatch. Update Desktop and the helper together.',
            )
          : state?.connection === 'timeout'
            ? t('连接超时', 'Connection timed out')
            : state?.connection === 'expired'
              ? t('检查结果已过期', 'Check expired')
              : t('组件未响应或连接验证失败', 'No response or connection verification failed')
  const unavailable = state?.inputIsolated
    ? t(
        '无法确认上次输入已释放。请松开按键和鼠标按钮，核对上次操作结果，等控制结束后重新检查。',
        'Input release is unconfirmed. Release keys and mouse buttons, verify the last result, then check again after control ends.',
      )
    : t('请解锁 Mac，关闭其他权限窗口后重试', 'Unlock the Mac and close other permission windows')
  const status = failed
    ? failed === 'revoke'
      ? t('撤销结果未确认，请重新检查当前许可。', 'Revocation unconfirmed. Check current permissions again.')
      : t('操作未完成，请检查组件版本并重试', 'Setup failed. Check component versions and try again.')
    : !state
      ? t('正在检查…', 'Checking…')
      : state.update
        ? t('需要更新', 'Update required')
        : !state.installed
          ? t('尚未安装', 'Not installed')
          : !state.enabled
            ? state.requested
              ? t('启动失败', 'Startup failed')
              : t('未启用', 'Disabled')
            : state.helper && state.connection !== 'verified'
              ? connection
              : state.probeFailed
                ? state.helperUnverified
                  ? t(
                      '无法验证本机组件。请核对安装位置，并使用与 Desktop 配套的版本。',
                      'Cannot verify the helper. Check its installation path and use the build paired with Desktop.',
                    )
                  : t('权限检测失败', 'Permission check failed')
                : !state.helper
                  ? t('需要安装或更新本机组件', 'Install or update the helper')
                  : state.ready && state.desktopPeer === 'verified'
                    ? t('检查通过，操作仍需授权', 'Checks passed. Actions require approval.')
                    : guiding
                      ? t('正在等待系统授权', 'Waiting for system access')
                      : !state.available
                        ? unavailable
                        : state.permissions.accessibility && state.permissions.screenRecording
                          ? t(
                              '系统已授权，但执行组件不可用。请确认 Mac 已解锁、Desktop 与组件版本匹配后重新检查。',
                              'Access granted, but the helper is unavailable. Check that the Mac is unlocked and the helper matches Desktop, then check again.',
                            )
                          : t('需要配置权限', 'Permissions required')
  const toggle = (
    <StateSwitch
      label={name}
      checked={!!state?.requested && !state.update}
      busy={(!!busy && !state) || (!!busy && busy !== 'status')}
      disabled={disabled || !state || !!busy || !!guiding}
      onToggle={async (next) => {
        const result = await run(next ? 'enable' : 'disable')
        if (next && result?.enabled && !pages.stack.includes('computer-control'))
          pages.open('computer-control')
      }}
    />
  )
  return {
    name,
    connection,
    status,
    toggle,
    busy,
    disabled: disabled || !!busy || !!guiding,
    run,
    t,
    state,
    failed,
    revoked,
    guiding,
  }
}

export function ComputerRow({ view }: { view: PluginView }) {
  const pages = usePushStack()
  const { name, status, toggle, t, state, disabled, run } = useControl(view)
  const label = t('插件操作', 'Plugin actions')
  const open = () => pages.open('computer-control')
  const enabled = !!state?.requested && !state.update
  return (
    <ListRow
      className="plugin-row"
      data-testid="computer-control-row"
      data-tab="installed"
      data-plugin-id={desktopPackage}
      icon={<Icon name="monitor" size={20} />}
      iconTone="indigo"
      titleClassName="plugin-details-button"
      title={name}
      description={t('操作已授权的桌面应用。', 'Control approved desktop applications.')}
      meta={
        <MetaText>{t('包含：工具 · 1 个界面 · 服务', 'Includes tools · 1 interface · services')}</MetaText>
      }
      status={
        <>
          <Badge className="agnes-plugin-source-badge agnes-plugin-source-badge--builtin">
            {t('内置', 'Built in')}
          </Badge>
          <span className="plugins-capability-status">· {status}</span>
        </>
      }
      onOpen={open}
      actions={
        <>
          <div className="plugin-row-actions">{toggle}</div>
          <Menu
            label={label}
            trigger={<IconButton name="ellipsis" label={label} />}
            items={[
              { id: 'settings', label: t('设置', 'Settings'), onSelect: open },
              {
                id: 'refresh',
                label: t('重新检查', 'Check again'),
                disabled,
                onSelect: () => void run('status'),
              },
              {
                id: 'toggle',
                label: enabled ? t('停用', 'Disable') : t('启用', 'Enable'),
                disabled: disabled || !state,
                onSelect: async () => {
                  const result = await run(enabled ? 'disable' : 'enable')
                  if (!enabled && result?.enabled) open()
                },
              },
            ]}
          />
        </>
      }
    />
  )
}

export function ComputerPage({ view }: { view: PluginView | undefined }) {
  const { name, connection, status, toggle, t, run, busy, disabled, state, failed, revoked, guiding } =
    useControl(view, true)
  const permissions: [Permission, string, string][] = [
    [
      'accessibility',
      t('辅助功能（必需）', 'Accessibility (required)'),
      t('读取界面控件，执行点击和文字输入。', 'Read controls, click and enter text.'),
    ],
    [
      'screenRecording',
      t('屏幕录制（必需）', 'Screen Recording (required)'),
      t(
        '允许获取应用窗口画面。两项权限均开启后才能使用电脑控制。',
        'Allow window capture. Both permissions are required to use Computer Use.',
      ),
    ],
  ]
  return (
    <PushPage id="computer-control" title={name} description={status}>
      <div className="agnes-settings-stack" data-testid="computer-control-settings">
        <SettingsGroup>
          <SettingsItem
            icon="monitor"
            label={t('操作已授权的桌面应用', 'Control approved desktop apps')}
            description={t(
              '优先在后台操作。授权前请关闭含有敏感信息的窗口，应用的窗口标题和控件信息会发送给当前模型。',
              'Uses background controls. Close sensitive windows before approval. Window titles and controls are shared with your model.',
            )}
          >
            {toggle}
          </SettingsItem>
          {(failed || state?.update || state?.enabled) && (
            <SettingsItem
              label={t('本机组件连接', 'Helper connection')}
              description={state?.helper && !failed ? connection : status}
            >
              {state?.update || (state?.enabled && !state.probeFailed && !state.helper) ? (
                <Button disabled={disabled} onClick={() => void run('enable')}>
                  {t('更新并启用', 'Update and enable')}
                </Button>
              ) : (
                <Button disabled={!!busy} onClick={() => void run('status')}>
                  {state?.helper && state.connection !== 'verified'
                    ? t('重新连接', 'Reconnect')
                    : t('重新检查', 'Check again')}
                </Button>
              )}
            </SettingsItem>
          )}
          {state?.enabled && state.helper && !failed && state.connection === 'verified' && (
            <SettingsItem
              label={t('桌面客户端连接', 'Desktop connection')}
              description={
                state.desktopPeer === 'verified'
                  ? t('已验证当前桌面客户端', 'Desktop identity verified')
                  : state.desktopPeer === 'mismatch'
                    ? t(
                        '电脑控制组件与当前桌面客户端不匹配，请使用同一版本的组件和客户端。',
                        'The helper does not match this Desktop. Use a matching build of both.',
                      )
                    : t('无法验证桌面客户端，请重新检查。', 'Cannot verify Desktop. Check again.')
              }
            />
          )}
          {state?.enabled && state.helper && (
            <SettingsItem
              label={t('当前可执行能力', 'Current capabilities')}
              description={
                !failed && state.ready && state.connection === 'verified' && state.desktopPeer === 'verified'
                  ? t(
                      '可以申请操作，执行前将复查权限和目标。',
                      'Actions can be requested. Access and target are checked again before execution.',
                    )
                  : state.inputIsolated
                    ? status
                    : t(
                        '暂不可执行。请检查连接和下方系统权限。',
                        'Unavailable. Check the connection and system permissions below.',
                      )
              }
            />
          )}
        </SettingsGroup>
        {(failed || (busy && busy !== 'status' && busy !== 'permissions')) && (
          <SettingsState tone={failed ? 'error' : 'loading'}>
            {failed ? status : t('正在应用更改…', 'Applying changes…')}
          </SettingsState>
        )}
        <h3 className="plugins-page-builtin-label">{t('系统权限', 'System permissions')}</h3>
        {!state?.enabled && (
          <SettingsState>
            {t(
              '启用电脑控制后，请在系统设置中亲自开启所需权限。',
              'Enable Computer Use, then grant the required permissions in System Settings.',
            )}
          </SettingsState>
        )}
        <SettingsGroup>
          {permissions.map(([key, label, description]) => (
            <SettingsItem
              key={key}
              label={label}
              description={
                <>
                  <strong>{helperName}</strong> · {description}
                </>
              }
            >
              {!failed && state?.connection === 'verified' && state.permissions[key] === true ? (
                <>
                  <Badge tone="ok">
                    <Icon name="check" size={16} /> {t('已允许', 'Allowed')}
                  </Badge>
                  <IconButton
                    name="settings"
                    label={t('管理', 'Manage ') + label}
                    disabled={disabled}
                    onClick={() => void run('settings', key)}
                  />
                </>
              ) : guiding === key ? (
                <span role="status">{t('等待授权', 'Waiting for access')}</span>
              ) : !state || (busy === 'status' && !state.helper) ? (
                <span role="status">{t('检测中…', 'Checking…')}</span>
              ) : state.probeFailed || failed || (state.helper && state.connection !== 'verified') ? (
                <Button disabled={!!busy} onClick={() => void run('status')}>
                  {t('重新检测', 'Retry check')}
                </Button>
              ) : (
                <Button
                  disabled={
                    disabled ||
                    !state.enabled ||
                    !state.helper ||
                    !state.available ||
                    state.permissions[key] !== false
                  }
                  onClick={() => void run('permissions', key)}
                >
                  {t('申请权限', 'Request access')}
                </Button>
              )}
            </SettingsItem>
          ))}
        </SettingsGroup>
        {state?.enabled &&
          state.helper &&
          state.connection === 'verified' &&
          !state.probeFailed &&
          !failed &&
          Object.values(state.permissions).includes(false) && (
            <Disclosure
              variant="plain"
              summary={t('系统设置中已开启？', 'Already enabled in System Settings?')}
            >
              <SettingsItem
                label={t('检查当前版本的授权', 'Check access for this version')}
                description={t(
                  '请先按系统提示退出并重新打开应用。若更新后仍未生效，开关可能对应旧版本。请仅在未生效的权限列表中移除 AGH Computer Use，再添加 ~/Applications/AGH Computer Use.app 并打开开关。',
                  'Follow any macOS prompts to quit and reopen the app. After an update, the switch may still refer to an older build. In the affected permission list only, remove AGH Computer Use, then add ~/Applications/AGH Computer Use.app and turn it on.',
                )}
              >
                {!guiding && (
                  <Button disabled={!!busy} onClick={() => void run('status')}>
                    {t('重新检测权限', 'Recheck permissions')}
                  </Button>
                )}
              </SettingsItem>
            </Disclosure>
          )}
        <h3 className="plugins-page-builtin-label">{t('偏好设置', 'Preferences')}</h3>
        <SettingsGroup>
          <SettingsItem
            label={t('显示操作动画', 'Show action animations')}
            description={t(
              '在被控制的窗口显示边框和虚拟鼠标。',
              'Show a border and a virtual pointer on the controlled window.',
            )}
          >
            <StateSwitch
              label={t('显示操作动画', 'Show action animations')}
              checked={state?.animation ?? true}
              busy={busy === 'animation'}
              disabled={disabled || !state}
              onToggle={(next) => void run('animation', next)}
            />
          </SettingsItem>
          <SettingsItem
            label={t('授权模式', 'Permission mode')}
            description={
              state?.mode === 'step'
                ? t(
                    '打开和读取已授权的应用无需再次确认。修改内容或操作窗口前会逐步询问。',
                    'Open and read approved apps without another prompt. Ask before each edit or window action.',
                  )
                : t(
                    '允许打开、操作应用和临时读取单窗截图。粘贴、关闭窗口和新开实例需要单独确认。',
                    'Allow opening and controlling an app and viewing temporary window screenshots. Ask separately to paste, close a window or open a new instance.',
                  )
            }
          >
            <SettingsSelect
              aria-label={t('授权模式', 'Permission mode')}
              disabled={disabled || !state}
              value={state?.mode ?? 'app'}
              onChange={(event) => void run('mode', event.target.value)}
            >
              <option value="app">{t('按应用授权', 'By app')}</option>
              <option value="step">{t('按步骤授权', 'By step')}</option>
            </SettingsSelect>
          </SettingsItem>
        </SettingsGroup>
        <p>
          {t(
            '切换模式会断开连接并清除应用授权。',
            'Changing modes disconnects active sessions and clears app permissions.',
          )}
        </p>
        {revoked && <p role="status">{t('该许可已撤销。', 'Permission revoked.')}</p>}
        {!!state?.history?.length && (
          <SettingsGroup>
            {state.history.map((item) => (
              <SettingsItem
                key={item.id}
                label={t('会话脱敏图证', 'Masked chat screenshots')}
                description={t('到期时间 ', 'Expires ') + new Date(item.until).toLocaleString()}
              >
                <Button
                  disabled={disabled || !!failed}
                  aria-label={
                    t('撤销图证权限，到期时间 ', 'Revoke history expiring ') +
                    new Date(item.until).toLocaleString()
                  }
                  onClick={() => void run('revoke', item.id)}
                >
                  {t('撤销图证权限', 'Revoke history')}
                </Button>
              </SettingsItem>
            ))}
          </SettingsGroup>
        )}
        <h3 className="plugins-page-builtin-label">{t('应用权限', 'App permissions')}</h3>
        <SettingsGroup>
          {state?.grants.length ? (
            state.grants.map((grant) => (
              <SettingsItem
                key={grant.id}
                label={grant.name}
                description={
                  (grant.term === 'persistent'
                    ? t('始终允许', 'Always allowed')
                    : t('仅限授权会话', 'Session only')) +
                  ' · ' +
                  grant.bundle
                }
              >
                <Button
                  disabled={disabled || !!failed}
                  aria-label={
                    t('撤销应用权限 ', 'Revoke app access for ') + grant.name + ' · ' + grant.bundle
                  }
                  onClick={() => void run('revoke', grant.id)}
                >
                  {t('撤销应用权限', 'Revoke app access')}
                </Button>
              </SettingsItem>
            ))
          ) : (
            <SettingsItem
              label={t('尚未授权应用', 'No approved apps')}
              description={t('在对话中授权后，可在这里撤销。', 'Apps approved in chat will appear here.')}
            />
          )}
        </SettingsGroup>
      </div>
    </PushPage>
  )
}
