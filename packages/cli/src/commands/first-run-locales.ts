import { homeVersionMessage } from '@agnes/host'

/** CLI startup and home errors use fixed text, never an upstream error body. */
const en = {
  home: 'Home',
  configBaseUrl:
    'baseUrl: This endpoint is invalid for the serving adapter. Check the URL scheme, host and path.',
  configApiKey: 'apiKey: Enter the API key again to authorize sending it to the changed endpoint.',
  configCredentialRef:
    'credentialRef: Choose a credential again to authorize sending it to the changed endpoint.',
  daemonScope:
    'This AGH home already owns an App Server with different profile or data settings. Use the running configuration, or stop that server before changing it.',
  daemonBusy:
    'Another App Server or launcher owns this AGH home. Connect to the running server or wait for startup to complete.',
  profile: 'Profile',
  doctor: 'Doctor',
  ok: 'ready',
  warn: 'needs attention',
  fail: 'checks failed',
  port: 'The Web port is already in use. Choose another port with --port or stop the listener that owns it.',
  desktopOrigin:
    'The desktop daemon is already running on a different Web port. Reuse its port or stop the desktop daemon before changing AGH_DESKTOP_PORT.',
  desktopRuntime:
    'A daemon from an earlier or different desktop installation is running. Finish its tasks, then use the desktop daemon stop command from the installation guide and reopen the app.',
  desktopWebDisabled:
    'This profile disables the Web workbench. Enable the Web surface in the desktop profile and try again.',
  writable:
    'The AGH home is not writable. Choose a private writable directory with AGH_HOME; check ownership and permissions.',
  credentials:
    'The credential store is unavailable or unsafe. Check private directory mode 0700 and file mode 0600; run agh doctor.',
  version:
    'This home layout is unsupported. Set AGH_HOME to a new empty private directory; existing files were not changed.',
  unsafe:
    'The home or its parent directory contains unsafe links or files. Use a private regular directory and its physical absolute path (pwd -P on POSIX); check ownership before retrying.',
} as const
const zh: Record<keyof typeof en, string> = {
  home: '运行目录',
  configBaseUrl: 'baseUrl：此适配器不支持该端点，请检查 URL 协议、主机和路径。',
  configApiKey: 'apiKey：请重新输入 API key，授权将其发送到更改后的端点。',
  configCredentialRef: 'credentialRef：请重新选择凭据，授权将其发送到更改后的端点。',
  daemonScope:
    '此 AGH 运行目录已有 App Server，配置档或数据目录与本次请求不同。请使用现有配置，或先停止该服务再更改配置。',
  daemonBusy: '此 AGH 运行目录已由另一个 App Server 或启动器占用。请连接现有服务，或等待启动完成。',
  profile: '配置档',
  doctor: '运行诊断',
  ok: '就绪',
  warn: '需要关注',
  fail: '检查未通过',
  port: 'Web 端口已被占用。使用 --port 选择其他端口，或停止占用它的服务。',
  desktopOrigin:
    '桌面 daemon 正在使用其他 Web 端口。请沿用原端口，或先停止桌面 daemon，再更改 AGH_DESKTOP_PORT。',
  desktopRuntime:
    '桌面 daemon 仍在使用之前的应用包。请等后台任务结束，按安装指南停止桌面 daemon，再重开应用。',
  desktopWebDisabled: '此配置档已关闭 Web 工作台。请在桌面端配置档中启用 Web 界面后重试。',
  writable: 'AGH 运行目录不可写。通过 AGH_HOME 选择私有可写目录，并检查所有者和权限。',
  credentials: '凭据存储不可用或不安全。检查目录权限 0700、文件权限 0600，然后运行 agh doctor。',
  version: '此运行目录的布局不受支持。请通过 AGH_HOME 选择新的私有空目录；已有文件未被修改。',
  unsafe:
    '运行目录或其父目录包含不安全的链接或文件。请使用私有普通目录及其真实绝对路径（POSIX 可用 pwd -P），检查所有者后重试。',
}
export const firstRunText = (env: Readonly<Record<string, string | undefined>>, key: keyof typeof en) =>
  (env.AGNES_LOCALE === 'zh-CN' ? zh : en)[key]
export type StartupFailureDetail = {
  message: string
  code?: string
}

export function describeStartupFailure(
  error: unknown,
  env: Readonly<Record<string, string | undefined>>,
): StartupFailureDetail | undefined {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  const normalizedCode = typeof code === 'string' && code.length > 0 ? code : undefined
  const homeMessage = homeVersionMessage(error, env.AGNES_LOCALE)
  if (homeMessage) {
    return normalizedCode ? { message: homeMessage, code: normalizedCode } : { message: homeMessage }
  }
  if (code === 'E_DESKTOP_WEB_DISABLED') {
    return { message: firstRunText(env, 'desktopWebDisabled'), code }
  }
  if (code === 'E_DESKTOP_RUNTIME_MISMATCH') {
    return { message: firstRunText(env, 'desktopRuntime'), code }
  }
  if (code === 'E_DAEMON_WEB_ORIGIN_MISMATCH' && env.AGH_DESKTOP_CHILD === '1') {
    return { message: firstRunText(env, 'desktopOrigin'), code }
  }
  if (
    code !== 'E_DAEMON_SCOPE_CONFLICT' &&
    error &&
    typeof error === 'object' &&
    'cause' in error &&
    error.cause
  ) {
    const cause = describeStartupFailure(error.cause, env)
    if (cause) return cause
  }
  const key =
    code === 'E_DAEMON_SCOPE_CONFLICT'
      ? 'daemonScope'
      : ['E_DAEMON_BUSY', 'E_DAEMON_STARTUP_BUSY'].includes(String(code))
        ? 'daemonBusy'
        : code === 'EADDRINUSE'
          ? 'port'
          : [
                'EACCES',
                'EPERM',
                'EROFS',
                'ENOSPC',
                'CONFIG_CREDENTIAL_READ_ONLY',
                'CONFIG_CREDENTIAL_NO_SPACE',
              ].includes(String(code))
            ? 'writable'
            : code === 'E_HOME_VERSION'
              ? 'version'
              : code === 'E_HOME_UNSAFE'
                ? 'unsafe'
                : [
                      'CREDENTIAL_STORE_UNSAFE',
                      'CONFIG_CREDENTIAL_STORE',
                      'CONFIG_CREDENTIAL_PERMISSIONS',
                      'CONFIG_CREDENTIAL_INVALID',
                      'E_SECRET_UNRESOLVED',
                    ].includes(String(code))
                  ? 'credentials'
                  : undefined
  if (!key) return undefined
  return normalizedCode
    ? { message: firstRunText(env, key), code: normalizedCode }
    : { message: firstRunText(env, key) }
}

export function startupFailure(
  error: unknown,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  return describeStartupFailure(error, env)?.message
}

const doctorCatalog = {
  en: {
    'doctor.check.node': 'Node.js runtime',
    'doctor.check.native': 'Native helpers',
    'doctor.check.home': 'Home layout',
    'doctor.check.permissions': 'Private files and permissions',
    'doctor.check.credentials': 'Credential storage',
    'doctor.check.sandbox': 'Local command isolation',
    'doctor.check.connection': 'Daemon connection',
    'doctor.check.disk': 'Available disk space',
    'doctor.check.accounts': 'Model accounts',
    'doctor.check.plugins': 'Plugin integrity',
    'doctor.check.mcp': 'MCP command isolation',
    'doctor.fix.node': 'Use Node.js 24.10 or newer, then restart AGH.',
    'doctor.fix.native': 'Rebuild the native helpers or reinstall the matching AGH release.',
    'doctor.fix.home':
      'Run agh home info. If the layout is unsupported, set AGH_HOME to a new empty private directory. Existing files are left untouched.',
    'doctor.fix.permissions':
      'Check ownership: private directories need mode 0700 and credential/configuration files mode 0600. On Windows, check private ACLs.',
    'doctor.fix.credentials':
      'Open Settings → Models and re-enter the API key for an account whose credential is missing or unreadable. Diagnostics never show key values.',
    'doctor.fix.sandbox':
      'On Windows, run agh doctor windows-acl --cwd <workspace> to inspect the workspace write restriction. This restriction does not provide full command isolation. On macOS, check Seatbelt. On Linux, check bubblewrap, user namespaces and Landlock with agh doctor platform.',
    'doctor.fix.connection':
      'Start AGH with the same home and profile. If the Web port is busy, choose another with --port.',
    'doctor.fix.disk': 'Free space on the home volume. Review session data before removing any files.',
    'doctor.fix.accounts':
      'Add or repair and test a model account in Settings → Models, then choose a default model.',
    'doctor.fix.plugins':
      'Review plugin integrity in Settings. Restore the matching package before enabling it; do not delete the lock file.',
    'doctor.fix.mcp':
      'Local MCP commands require a working sandbox and their configured sandbox profile. Review MCP settings and trust before enabling a server.',
  },
  'zh-CN': {
    'doctor.check.node': 'Node.js 运行环境',
    'doctor.check.native': '原生辅助程序',
    'doctor.check.home': '运行目录布局',
    'doctor.check.permissions': '私有文件与权限',
    'doctor.check.credentials': '凭据存储',
    'doctor.check.sandbox': '本地命令隔离',
    'doctor.check.connection': 'Daemon 连接',
    'doctor.check.disk': '磁盘可用空间',
    'doctor.check.accounts': '模型账户',
    'doctor.check.plugins': '插件完整性',
    'doctor.check.mcp': 'MCP 命令隔离',
    'doctor.fix.node': '请使用 Node.js 24.10 或更新版本，然后重启 AGH。',
    'doctor.fix.native': '请重新构建原生辅助程序，或重新安装匹配的 AGH 版本。',
    'doctor.fix.home':
      '运行 agh home info。若布局不受支持，请通过 AGH_HOME 选择新的私有空目录。已有文件不会被修改。',
    'doctor.fix.permissions':
      '请检查所有者：私有目录权限应为 0700，凭据和配置文件应为 0600；Windows 请检查私有 ACL。',
    'doctor.fix.credentials':
      '在设置 → 模型中为凭据缺失或无法读取的账户重新填写 API key。诊断不会显示密钥内容。',
    'doctor.fix.sandbox':
      'Windows 可运行 agh doctor windows-acl --cwd <工作区>，只读检查工作区写限制。写限制不提供完整命令隔离。macOS 请检查 Seatbelt。Linux 可运行 agh doctor platform 检查 bubblewrap、用户命名空间和 Landlock。',
    'doctor.fix.connection':
      '使用相同的运行目录和配置档启动 AGH。Web 端口被占用时，可用 --port 选择其他端口。',
    'doctor.fix.disk': '释放运行目录所在磁盘的空间。处理任何文件前，请先审阅会话数据。',
    'doctor.fix.accounts': '在设置 → 模型中添加或修复并测试模型账户，然后选择默认模型。',
    'doctor.fix.plugins': '在设置中检查插件完整性；启用前先恢复匹配的插件包，不要删除锁文件。',
    'doctor.fix.mcp': '本地 MCP 命令需要可用的沙箱及配置的沙箱预设。启用服务前，请检查 MCP 设置与信任状态。',
  },
}
export function doctorText(env: Readonly<Record<string, string | undefined>>, key: string) {
  const catalog: Record<string, string> =
    env.AGNES_LOCALE === 'zh-CN' ? doctorCatalog['zh-CN'] : doctorCatalog.en
  return catalog[key] ?? firstRunText(env, 'doctor')
}
