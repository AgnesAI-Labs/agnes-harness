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
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import type { PluginView } from './admin-view.js'
import {
  type Bridge,
  controlController,
  controlStateOf,
  emptyControlSnapshot,
  type Operation,
  type Permission,
  subscribeNothing,
} from './computer-control-state.js'

export const desktopPackage = '@agnes/computer-use'
function bridge() {
  return (window as Window & { aghComputerUse?: Bridge }).aghComputerUse
}
export function hasComputerControl() {
  return typeof window !== 'undefined' && !!bridge()
}
function useControl(view: PluginView | undefined, details = false) {
  const pages = usePushStack()
  const port = bridge()
  const controller = port ? controlController(port) : undefined
  const snapshot = useSyncExternalStore(
    controller?.subscribe ?? subscribeNothing,
    controller?.getSnapshot ?? (() => emptyControlSnapshot),
  )
  const state = controlStateOf(snapshot)
  const busy = snapshot.busy
  const failed = snapshot.failed
  const revoked = snapshot.revoked
  const requested = snapshot.requested
  const errors = {
    package: snapshot.package.error,
    device: snapshot.device.error,
    preferences: snapshot.preferences.error,
  }
  const queryError = errors.package || errors.device
  const zh = useDocumentLanguage() === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const refresh = useRef(view)
  refresh.current = view
  const run = useCallback(async (action: Operation, value?: string | boolean) => {
    const current = bridge()
    if (!current) return
    const result = await controlController(current).run(action, value)
    if (result && action !== 'status' && action !== 'summary') {
      if (action === 'enable' || action === 'disable') await refresh.current?.refresh()
    }
    return result
  }, [])
  useEffect(() => {
    if (!controller) return
    if (details) {
      void controller.status()
      const check = () => {
        void controller.status()
      }
      window.addEventListener('focus', check)
      return () => {
        window.removeEventListener('focus', check)
      }
    }
    // The plugin list reads the cached state; only an empty cache asks for the package summary.
    void controller.summary()
  }, [controller, details])
  // The permission command holds a lease until the native guide exits.
  // Keep showing current OS grants without enabling another concurrent guide.
  useEffect(() => {
    if (!controller || (busy !== 'permissions' && !state?.guiding)) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      await controller?.poll()
      if (active) timer = setTimeout(poll, 1500)
    }
    timer = setTimeout(poll, 1000)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [busy, state?.guiding, controller])
  const disabled = !view?.canEffect('packages.activate') || !view.state.inventoryAuthoritative
  const name = t('电脑控制', 'Computer Use')
  const guiding = requested ?? state?.guiding
  const windows = state?.platform === 'win32'
  const connection =
    state?.connection === 'version'
      ? t(
          '版本不匹配，请成套更新 Desktop 和组件',
          'Version mismatch. Update Desktop and the helper together.',
        )
      : state?.connection === 'timeout'
        ? t('连接超时', 'Connection timed out')
        : t('组件未响应或连接验证失败', 'No response or connection verification failed')
  const unavailable = state?.inputIsolated
    ? t(
        '无法确认上次输入已释放。请松开按键和鼠标按钮，等控制结束后重新检查输入释放状态。',
        'Input release is unconfirmed. Release keys and mouse buttons, then check again for input release after control ends.',
      )
    : windows
      ? t(
          '请解锁桌面并确认存在交互式桌面后重试。',
          'Unlock the desktop and retry in an interactive desktop session.',
        )
      : t('请解锁 Mac，关闭其他权限窗口后重试', 'Unlock the Mac and close other permission windows')
  const status = failed
    ? failed === 'revoke'
      ? t('撤销结果未确认，请重新检查当前许可。', 'Revocation unconfirmed. Check current permissions again.')
      : t('操作未完成，请检查组件版本并重试', 'Setup failed. Check component versions and try again.')
    : queryError
      ? t('检查失败，请重试', 'Check failed. Try again.')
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
              : !state.checked
                ? t('已启用', 'Enabled')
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
                      : state.desktopPeer === 'mismatch'
                        ? t(
                            '电脑控制组件与当前桌面客户端不匹配，请使用同一版本的组件和客户端。',
                            'The helper does not match this Desktop. Use a matching build of both.',
                          )
                        : state.ready && state.desktopPeer === 'verified'
                          ? t('检查通过，操作仍需授权', 'Checks passed. Actions require approval.')
                          : guiding
                            ? t('正在等待系统授权', 'Waiting for system access')
                            : !state.available
                              ? unavailable
                              : state.permissions.accessibility && state.permissions.screenRecording
                                ? t(
                                    '系统已授权，但执行组件不可用。请确认桌面已解锁、Desktop 与组件版本匹配后重新检查。',
                                    'Access granted, but the helper is unavailable. Check that the desktop is unlocked and the helper matches Desktop, then try again.',
                                  )
                                : t('需要配置权限', 'Permissions required')
  const toggle = (
    <StateSwitch
      label={name}
      checked={!!state?.requested && !state.update}
      busy={(!!busy && !state) || (!!busy && busy !== 'status' && busy !== 'summary')}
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
    queryError,
    errors,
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
  const {
    name,
    status,
    toggle,
    t,
    run,
    busy,
    disabled,
    state,
    failed,
    revoked,
    guiding,
    queryError,
    errors,
  } = useControl(view, true)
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
  const helperName = state?.developmentHelper ? 'AGH Computer Use Dev.app' : 'AGH Computer Use.app'
  const helperPath = state?.helperGeneration ? `${state.helperGeneration}/${helperName}` : helperName
  const windows = state?.platform === 'win32'
  const runtimeProblem =
    !!state?.enabled &&
    state.checked &&
    (state.connection !== 'verified' ||
      !state.helper ||
      state.probeFailed ||
      state.inputIsolated ||
      !state.available ||
      state.desktopPeer === 'mismatch')
  const attention = failed !== undefined || queryError || !!state?.update || runtimeProblem
  const updateAction =
    !queryError &&
    (!!state?.update || (!!state?.enabled && state.checked && !state.probeFailed && !state.helper))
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
        </SettingsGroup>
        {attention && (
          <SettingsState tone="error">
            <span>{status}</span>
            {updateAction ? (
              <Button size="small" disabled={disabled || !!busy} onClick={() => void run('enable')}>
                {t('更新并启用', 'Update and enable')}
              </Button>
            ) : (
              <Button size="small" disabled={!!busy} onClick={() => void run('status')}>
                {state?.helper && state.connection !== 'verified'
                  ? t('重新连接', 'Reconnect')
                  : t('重新检查', 'Check again')}
              </Button>
            )}
          </SettingsState>
        )}
        {busy && busy !== 'status' && busy !== 'permissions' && busy !== 'summary' && (
          <SettingsState tone="loading">{t('正在应用更改…', 'Applying changes…')}</SettingsState>
        )}
        {!windows && (
          <>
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
                  {!failed &&
                  !queryError &&
                  state?.connection === 'verified' &&
                  state.permissions[key] === true ? (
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
                  ) : state.probeFailed ||
                    failed ||
                    queryError ||
                    (state.helper && state.connection !== 'verified') ? (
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
              !queryError &&
              Object.values(state.permissions).includes(false) && (
                <Disclosure
                  variant="plain"
                  summary={t('系统设置中已开启？', 'Already enabled in System Settings?')}
                >
                  <SettingsItem
                    label={t('检查当前版本的授权', 'Check access for this version')}
                    description={t(
                      `请先按系统提示退出并重新打开应用。若更新后仍未生效，开关可能对应旧版本。请仅在未生效的权限列表中移除旧条目，再添加 ~/Library/Application Support/Agnes Harness/Computer Use/${helperPath} 并打开开关。`,
                      `Follow any macOS prompts to quit and reopen the app. After an update, the switch may still refer to an older build. In the affected permission list only, remove the old entry, then add ~/Library/Application Support/Agnes Harness/Computer Use/${helperPath} and turn it on.`,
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
          </>
        )}
        <h3 className="plugins-page-builtin-label">{t('偏好设置', 'Preferences')}</h3>
        {errors.preferences && (
          <SettingsState tone="error">
            <span>{t('偏好设置检查失败，请重试。', 'Could not check preferences. Try again.')}</span>
            <Button size="small" disabled={!!busy} onClick={() => void run('status')}>
              {t('重新检查', 'Check again')}
            </Button>
          </SettingsState>
        )}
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
            label={t('允许请求使用系统鼠标和键盘', 'Allow system mouse and keyboard requests')}
            description={t(
              '允许在已授权的前台应用中移动真实鼠标或发送系统按键。按应用授权时不再逐次询问。切换会断开当前控制连接。',
              'Allow real pointer movement and system keystrokes in approved foreground apps. App mode does not prompt per action. Changing this disconnects active controls.',
            )}
          >
            <StateSwitch
              label={t('允许请求使用系统鼠标和键盘', 'Allow system mouse and keyboard requests')}
              checked={state?.systemInput === true}
              busy={busy === 'systemInput'}
              disabled={disabled || !state || errors.preferences}
              onToggle={(next) => void run('systemInput', next)}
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
                    '允许打开、操作应用和临时读取单窗截图。授权期间，粘贴、关闭窗口和新开实例等操作无需再次确认。',
                    'Allow opening and controlling an app and viewing temporary window screenshots. While access lasts, Agnes can paste, close windows and open new instances without asking again.',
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
        {errors.preferences && (
          <SettingsState tone="error">
            <span>{t('应用权限检查失败，请重试。', 'Could not check app permissions. Try again.')}</span>
            <Button size="small" disabled={!!busy} onClick={() => void run('status')}>
              {t('重新检查', 'Check again')}
            </Button>
          </SettingsState>
        )}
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
