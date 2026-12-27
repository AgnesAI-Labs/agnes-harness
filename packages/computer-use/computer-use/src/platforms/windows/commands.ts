import { userInfo } from 'node:os'
import { join } from 'node:path'
import { executable, stopWindowsDesktop } from '@agnes/cua-windows'
import { probe } from '@agnes/cua-windows/device'
import type { WindowsPayload } from '@agnes/cua-windows/install'
import { windowsInstaller } from '@agnes/cua-windows/install'
import { AGH_DIR } from '@agnes/protocol'

export type Command =
  | 'install'
  | 'uninstall'
  | 'demo'
  | 'start'
  | 'permissions'
  | 'permissions accessibility'
  | 'permissions screenRecording'
  | 'status'
  | 'stop-all'
  | { method: 'list'; params: Record<string, never> }
  | {
      method: 'find' | 'open' | 'new' | 'activate' | 'hide' | 'restore' | 'quit'
      params: { query: string }
    }

export type IO = {
  env?: NodeJS.ProcessEnv
  stderr?: NodeJS.WritableStream & { isTTY?: boolean }
  stdin: NodeJS.ReadableStream & { isTTY?: boolean }
  stdout: NodeJS.WritableStream & { isTTY?: boolean }
}

function explain(status: Awaited<ReturnType<typeof probe>>) {
  const flag = (value: boolean | null) => (value === null ? '未确认' : value ? '已就绪' : '未就绪')
  return [
    `已验证 ${status.app} (${status.helperBuild})`,
    `辅助功能 ${flag(status.permissions.accessibility)} · 屏幕录制 ${flag(status.permissions.screenRecording)}`,
    status.connection !== 'verified'
      ? '本机组件连接失败（' + status.connection + '）。请核对配套版本后重新运行 status。'
      : status.ready
        ? '可运行 agh computer-use status 检查状态。'
        : '请解锁桌面并确认存在交互式桌面后重试。',
  ].join('\n')
}

export async function runWindowsCommand(command: Command, payload: WindowsPayload, io: IO, json: boolean) {
  const abort = new AbortController()
  const signal = abort.signal
  const env = io.env ?? process.env
  const home = env.AGH_HOME?.trim() ? env.AGH_HOME : join(userInfo().homedir, AGH_DIR)
  const profile = env.AGNES_PROFILE || 'local-dev'
  const installer = windowsInstaller(payload, { home, profile }, env)
  const print = (line: string) => {
    io.stdout.write(`${line}\n`)
  }

  try {
    if (command === 'stop-all') {
      const verified = installer.verify()
      const receipt = stopWindowsDesktop(join(verified.app, executable))
      print(
        json
          ? JSON.stringify(receipt)
          : receipt.isolated
            ? '已停止本机旧连接的电脑操作，但无法确认输入释放，已隔离新写入。'
            : '已停止本机旧连接的电脑操作。',
      )
      return receipt.isolated ? 1 : 0
    }
    if (command === 'uninstall') {
      const proof = installer.removal()
      const result = installer.uninstall(proof)
      print(result)
      return 0
    }
    if (command === 'install') installer.install(signal)
    if (typeof command === 'object' || command === 'demo' || command === 'start') throw Error('UNSUPPORTED')
    let verified: ReturnType<typeof installer.verify>
    try {
      verified = installer.verify()
    } catch (error) {
      if (command !== 'status' || !(error instanceof Error) || error.message !== 'NOT_INSTALLED') throw error
      print(
        json
          ? JSON.stringify({
              installed: false,
              ready: false,
              channel: payload.channel ?? 'debug',
              ...(env.AGH_DESKTOP_CHILD === '1' ? { firstInstall: installer.firstInstall() } : {}),
            })
          : '尚未安装，请运行 agh computer-use install。',
      )
      return 1
    }
    const status = await probe(verified)
    if (status.inputIsolated && command !== 'status') throw Error('CLEANUP_FAILED')
    if (command === 'permissions' || command.startsWith('permissions ')) {
      print(json ? JSON.stringify(status) : explain(status))
      return status.ready ? 0 : 1
    }
    print(json ? JSON.stringify(status) : explain(status))
    return status.ready || command === 'install' ? 0 : 1
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError' && signal.aborted) throw new Error('CANCELLED')
    throw error
  }
}
