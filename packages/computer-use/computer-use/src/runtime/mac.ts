import { execFile } from 'node:child_process'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { promisify } from 'node:util'
import { macControlStamp, stopMacDesktop } from '@agnes/cua-macos'
import { AGH_DIR } from '@agnes/protocol'
import { type AppCommand, runAppCommand } from './mac-app.js'
import { desktopLocator } from './mac-approval.js'
import { consoleSession, demo } from './mac-console.js'
import { probe, scopedPayload, withLease } from './mac-device.js'
import { executable, requireSafe } from './mac-files.js'
import type { HandoffViewer } from './mac-handoff-control.js'
import { type MacPayload, macArchitecture, macInstaller } from './mac-install.js'
import { macNativeAction as createNativeAction } from './mac-row.js'
import { type VerifiedMac, withMacSession } from './mac-session.js'

export { desktopHistoryRoute } from './history-view.js'
export type { HandoffViewer, MacPayload }

type Command =
  | AppCommand
  | 'install'
  | 'uninstall'
  | 'demo'
  | 'start'
  | 'permissions'
  | 'permissions accessibility'
  | 'permissions screenRecording'
  | 'status'
  | 'stop-all'
type IO = {
  env?: NodeJS.ProcessEnv
  stderr?: NodeJS.WritableStream & { isTTY?: boolean }
  stdin: NodeJS.ReadableStream & { isTTY?: boolean }
  stdout: NodeJS.WritableStream & { isTTY?: boolean }
}

function explain(status: Awaited<ReturnType<typeof probe>>) {
  const p = status.permissions
  if (status.inputIsolated)
    return '无法确认上次输入已释放。请松开按键和鼠标按钮，核对上次操作结果，等控制结束后重新检查。'
  const flag = (value: boolean | null) => (value === null ? '未确认' : value ? '已允许' : '未检测到')
  return [
    `已验证 ${status.app} (${status.helperBuild})`,
    `辅助功能 ${flag(p.accessibility)} · 屏幕录制${flag(p.screenRecording)}`,
    status.connection !== 'verified'
      ? '本机组件连接失败（' + status.connection + '）。请核对配套版本后重新运行 status。'
      : !status.available
        ? '请解锁桌面并关闭其他配对或权限窗口后重试。'
        : status.ready
          ? '可运行 agh computer-use demo 自检，或用 agh computer-use start 配对应用。'
          : p.accessibility && p.screenRecording
            ? '系统已授权，但执行组件不可用。请确认 Mac 已解锁、AGH 与组件版本匹配后重新检查。'
            : '运行 agh computer-use permissions 打开权限引导，按系统提示重启后重新检查。',
  ].join('\n')
}

async function interactive<T>(
  io: IO,
  abort: AbortController,
  run: (ask: (prompt: string) => Promise<string>) => Promise<T>,
) {
  if (!io.stdin.isTTY || !io.stdout.isTTY) throw new Error('TTY_REQUIRED')
  const rl = createInterface({ input: io.stdin, output: io.stdout, terminal: true, historySize: 0 })
  const stop = () => abort.abort()
  rl.once('SIGINT', stop)
  rl.once('close', stop)
  try {
    return await run((prompt) => rl.question(prompt, { signal: abort.signal }))
  } finally {
    rl.off('close', stop)
    rl.close()
  }
}

async function perform(command: Command, payload: MacPayload, io: IO, json: boolean, abort: AbortController) {
  if (typeof command === 'object') {
    if (payload.channel === 'release') throw new Error('DESKTOP_REQUIRED')
    if (!io.stdin.isTTY || !io.stderr?.isTTY || (!json && !io.stdout.isTTY)) throw new Error('TTY_REQUIRED')
  }
  const { homedir: home, uid } = userInfo()
  macArchitecture()
  requireSafe(uid !== 0 && uid === process.getuid?.())
  const env = io.env ?? process.env
  const installer = macInstaller(payload, home, {
    home: env.AGH_HOME?.trim() ? env.AGH_HOME : join(env.HOME?.trim() ? env.HOME : home, AGH_DIR),
    profile: env.AGNES_PROFILE || 'local-dev',
  })
  const print = (line: string) => {
    io.stdout.write(`${line}\n`)
  }
  const { signal } = abort
  if (command === 'stop-all') {
    const receipt = await withLease(home, false, async () =>
      stopMacDesktop(join(installer.verify().app, executable)),
    ).catch(() => {
      throw Error('STOP_UNCONFIRMED')
    })
    print(
      json
        ? JSON.stringify(receipt)
        : [
            '已停止本机旧连接的电脑操作。已投递操作的结果仍需核对。',
            receipt.isolated
              ? '无法确认输入释放，已隔离新写入。请人工检查按键和配套进程。'
              : '已确认无遗留按下记录。',
          ].join(''),
    )
    return receipt.isolated ? 1 : 0
  }
  if (command === 'uninstall') {
    const proof = await withLease(home, false, async () => installer.removal())
    const scope = proof.otherOwners
      ? `仅移除当前配置，另有 ${proof.otherOwners} 个使用者，保留共享应用`
      : `移除最后一个配置及 ${installer.app}`
    const answer = await interactive(io, abort, (ask) =>
      ask(`${scope}（${proof.build}），保留系统权限记录。输入 uninstall 确认 > `),
    )
    if (answer !== 'uninstall') throw new Error('CANCELLED')
    signal.throwIfAborted()
    const result = installer.uninstall(proof)
    print(
      result === 'retained'
        ? '已从当前配置移除，其他实例仍可使用共享应用。'
        : '应用已移除。可在系统设置的“隐私与安全性”中移除权限记录。',
    )
    return 0
  }
  if (command === 'install') installer.install(signal)
  return withLease(home, false, async () => {
    signal.throwIfAborted()
    let verified: VerifiedMac
    try {
      verified = installer.verify()
    } catch (error) {
      if (command !== 'status' || !(error instanceof Error) || error.message !== 'NOT_INSTALLED') throw error
      print(
        json
          ? JSON.stringify({ installed: false, ready: false, channel: payload.channel ?? 'debug' })
          : '尚未安装，请运行 agh computer-use install。',
      )
      return 1
    }
    const desktopControl =
      typeof command === 'object' || command === 'demo' || command === 'start'
        ? macControlStamp(join(verified.app, executable))
        : undefined
    let socket: string | null | undefined
    if (command === 'status' && env.AGH_DESKTOP_CHILD === '1') {
      try {
        socket = desktopLocator(env.AGH_HOME || join(home, AGH_DIR))?.socket ?? null
      } catch {
        socket = null
      }
    }
    let status = await probe(verified, socket)
    if (status.inputIsolated && command !== 'status' && command !== 'install')
      throw new Error('CLEANUP_FAILED')
    if (typeof command === 'object') {
      requireSafe(desktopControl && io.stderr)
      if (!status.available) throw new Error('DESKTOP_UNAVAILABLE')
      if (!status.ready) throw new Error('PERMISSIONS_REQUIRED')
      const result = await runAppCommand(
        join(verified.app, executable),
        verified.executableSha256,
        command,
        desktopControl,
        io.stderr,
        signal,
      )
      print(JSON.stringify(result, null, json ? undefined : 2))
      return 0
    }
    const selected =
      command === 'permissions screenRecording'
        ? 'screenRecording'
        : command === 'permissions accessibility'
          ? 'accessibility'
          : status.permissions.accessibility
            ? 'screenRecording'
            : 'accessibility'
    if (command.startsWith('permissions') && !status.permissions[selected]) {
      if (!status.available) throw new Error('DESKTOP_UNAVAILABLE')
      print('请在系统设置中开启对应权限，生效后引导将自动关闭。')
      await promisify(execFile)(
        '/usr/bin/open',
        ['-n', '-W', verified.app, '--args', '--permissions', selected, '--owner', String(process.pid)],
        {
          signal,
          env: {},
          maxBuffer: 4096,
        },
      )
      status = await probe(installer.verify())
    }
    if (command !== 'demo' && command !== 'start') {
      print(json ? JSON.stringify(status) : explain(status))
      return status.ready || command === 'install' ? 0 : 1
    }
    requireSafe(desktopControl)
    if (!status.available) throw new Error('DESKTOP_UNAVAILABLE')
    if (!status.ready) throw new Error('PERMISSIONS_REQUIRED')
    if (command === 'demo') {
      const result = await withMacSession(
        { ...verified, desktopControl },
        { kind: 'sample' },
        AbortSignal.any([signal, AbortSignal.timeout(20000)]),
        demo,
      )
      print(
        json
          ? JSON.stringify(result)
          : '自检通过。已在两个临时窗口中验证文字输入、复选框切换和已有草稿保护。',
      )
      return 0
    }
    await interactive(io, abort, (ask) =>
      withMacSession(
        { ...verified, desktopControl },
        {
          kind: 'local-user',
          showPairingCode: (code) =>
            print(
              `请核对 Mac 弹窗中的配对码 ${code}，选择测试应用并允许本次连接。点击菜单栏的“停止控制”结束。`,
            ),
          onExit: () => abort.abort(),
        },
        signal,
        (act, id) => consoleSession(act, id, () => ask('agh › '), print),
      ),
    )
    print('配对已结束。')
    return 0
  })
}

export async function runMacCommand(command: Command, payload: MacPayload, io: IO, json: boolean) {
  const abort = new AbortController()
  const stop = () => abort.abort()
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
  for (const name of signals) process.once(name, stop)
  try {
    return await perform(command, payload, io, json, abort)
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      if (abort.signal.aborted) throw new Error('CANCELLED')
      if (command === 'start') throw new Error('PAIRING_REQUIRED')
    }
    throw error
  } finally {
    for (const name of signals) process.off(name, stop)
  }
}

export function macNativeAction(
  payload: MacPayload,
  profile: string,
  home: string,
  viewer?: HandoffViewer | 'session',
) {
  return createNativeAction(scopedPayload(payload, { profile, home }), profile, home, viewer)
}
