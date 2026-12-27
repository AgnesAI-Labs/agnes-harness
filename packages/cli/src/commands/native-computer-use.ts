import type { ParsedArgs } from '../args.js'
import type { MainIO } from '../bin.js'
import { ExitCode, UsageError } from '../errors.js'
import { localWindowsBuild, macUsage, releaseMacBuild, windowsUsage } from '../mac-build.js'
import { validateNativeCommand } from './computer-use.js'

const messages: Record<string, string> = {
  NOT_INSTALLED: '请先运行 agh computer-use install。',
  UPDATE_DEFERRED: '本机组件暂时无法更新。请核对共享安装的登记配置及是否存在未完成的更新。',
  UNVERIFIED_HELPER: localWindowsBuild
    ? '请核对 %LOCALAPPDATA%\\Agnes Harness\\Computer Use 中的 AGH Computer Use.exe，保留已有文件并移走冲突副本后重新安装。'
    : '安装目录或应用与本版不匹配。请核对 ~/Library/Application Support/Agnes Harness/Computer Use 中的 AGH Computer Use.app（开发版为 AGH Computer Use Dev.app），保留已有文件并移走冲突副本后重新安装。',
  UNTRUSTED_DISTRIBUTION: '构建制品未通过签名验证，请核对安装包来源和版本。',
  HELPER_RUNNING: '应用正在使用，请先结束配对并关闭权限窗口。',
  DESKTOP_UNAVAILABLE: '无法验证当前桌面或引导程序。请解锁屏幕并关闭其他配对和引导窗口。',
  PERMISSIONS_REQUIRED: '请运行 agh computer-use permissions，分别允许辅助功能和屏幕录制。',
  APP_NOT_FOUND: '未找到应用。请检查名称、Bundle ID、安装位置和签名。',
  NOT_RUNNING: '目标应用未运行。',
  AMBIGUOUS: '存在多个匹配项，未选择任何实例。',
  UNSUPPORTED: '该应用不支持此操作或未创建独立实例。',
  UNKNOWN_OUTCOME: '操作结果未确认，不会自动重试。',
  TTY_REQUIRED: '请在本机交互式终端中运行。',
  PAIRING_REQUIRED: '未完成本机配对。',
  CLEANUP_FAILED: '未能确认输入已释放。请检查按键、鼠标和目标应用，切勿自动重试。',
  STOP_UNCONFIRMED: '未确认本机急停或输入释放。请松开按键和鼠标按钮，检查配套应用与连接。',
  CANCELLED: '操作已停止。停止前发出的输入仍可能生效。',
  BLOCKED: '操作被拒绝，可能是控件不支持或观察已过期。请重新检查目标。',
  DEVELOPER_TOOLS_REQUIRED: '需要安装 Xcode 或命令行开发工具。',
  CHECK_EFFECT: '操作结果未确认，不会自动重试。',
}

export async function runNativeCommand(p: ParsedArgs, io: MainIO) {
  if (p.help) {
    io.stdout.write(
      `${[
        ...(localWindowsBuild && !releaseMacBuild ? windowsUsage : macUsage),
        ...(releaseMacBuild
          ? ['请在 Desktop 的插件页启用电脑控制并在对话中授权。']
          : localWindowsBuild
            ? ['Windows 本机开发版。install 安装，status 检查状态，stop-all 停止旧连接。']
            : [
                'macOS 本机开发版。install 安装，permissions 引导授权，demo 仅操作两个临时窗口。',
                'actions 使用同一 AGH_HOME 的可见 Desktop 会话审批。每行输入一条文本模型 JSON，exit 退出。',
                '先 findApps，再用返回的 id 调 getApp。listWindows 为空时经单次批准 show，再重新列窗并 getState。',
                'start 配对你选择的应用，每次写入单独确认。uninstall 需在终端确认。',
              ]),
      ].join('\n')}\n`,
    )
    return ExitCode.OK
  }
  const usageText = localWindowsBuild && !releaseMacBuild ? windowsUsage : macUsage
  try {
    if (p.command === 'doctor' && p.positional.length !== 1) throw new UsageError(usageText.join('\n'))
    const command = validateNativeCommand(
      p.command === 'doctor' ? { ...p, command: 'computer-use', positional: ['status'] } : p,
    )
    if (releaseMacBuild && (typeof command === 'object' || command === 'demo' || command === 'start'))
      throw new UsageError(usageText.join('\n'))
    const { runPackagedCommand } = await import('@agnes/computer-use')
    return await runPackagedCommand(command, io, !!p.json)
  } catch (error) {
    const usage = error instanceof UsageError
    const code = usage
      ? 'USAGE'
      : error instanceof Error && /^[A-Z_]{2,42}$/.test(error.message)
        ? error.message
        : 'FAILED'
    const message = usage
      ? usageText.join('\n')
      : (messages[code] ?? '操作未正常返回。若已发出输入，可能已部分生效。')
    io.stderr.write(`${p.json ? JSON.stringify({ code, message }) : `${code} · ${message}`}\n`)
    return usage ? ExitCode.USAGE : code === 'CANCELLED' ? ExitCode.SIGINT : ExitCode.ERROR
  }
}
