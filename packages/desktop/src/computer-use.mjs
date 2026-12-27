import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { inheritedEnvironment } from './runtime.mjs'

const source = 'bundled-plugins/computer-use'
const reference = `file:./${source}`
const packageId = '@agnes/computer-use'
const panes = {
  accessibility: 'Accessibility',
  screenRecording: 'ScreenCapture',
}

// Only the local Desktop main frame has this bridge. No command line, app path,
// package identity or home can be supplied by the renderer.
export function computerUseController(paths, dialog, zh, access, execute = promisify(execFile)) {
  if (!paths.macDevelopment && !paths.macRelease && !paths.windowsDevelopment && !paths.windowsRelease)
    throw new Error('Requires a paired platform build')
  const digest = JSON.parse(readFileSync(join(dirname(paths.entry), 'bundled-plugin-digests.json'), 'utf8'))[
    source
  ]
  if (!/^sha256-[a-f0-9]{64}$/.test(digest)) throw new Error('Missing bundled Computer Use digest')
  const text = (cn, en) => (zh ? cn : en)
  let busy = false
  let guide
  let initializing
  let probingHelper = false
  const blockingStartup = () => !!initializing && !probingHelper
  let setupFailed = false
  const lifetime = new AbortController()
  const windows = paths.windowsDevelopment || paths.windowsRelease
  async function run(...args) {
    const activating = windows && args[0] === 'plugins' && args[1] === 'add'
    lifetime.signal.throwIfAborted()
    const { stdout } = await execute(paths.node, [paths.entry, ...args], {
      cwd: paths.workspace,
      env: {
        ...inheritedEnvironment(),
        AGH_HOME: paths.home,
        ...(args[0] === 'computer-use' && args[1] === 'status' ? { AGH_DESKTOP_CHILD: '1' } : {}),
      },
      ...(args.includes('permissions')
        ? { signal: guide.signal }
        : { timeout: activating ? 120_000 : 60_000, signal: lifetime.signal }),
      maxBuffer: 4 * 1024 * 1024,
    })
    return stdout
  }
  async function plugin() {
    return JSON.parse(await run('package', 'status', '--json')).packages.find((row) => row.id === packageId)
  }
  const bundled = (row) => row?.source?.type === 'file' && row.source.ref === reference
  const active = (row) =>
    bundled(row) &&
    row.integrity === digest &&
    (row.actualIntegrity === undefined || row.actualIntegrity === digest) &&
    row.trusted === true &&
    row.desired === 'enabled' &&
    row.actual === 'running'
  async function enable(startup = false) {
    let interval = 350
    // The CLI verifies this reserved source against the shipped manifest before activation.
    try {
      await run('plugins', 'add', reference, '--yes')
    } catch (error) {
      lifetime.signal.throwIfAborted()
      const timedOut = error.killed && error.signal === 'SIGTERM' && error.code == null
      // The CLI also exits with code 1 when its own poll budget expires.
      // Only reconcile that ambiguous result for an initially inactive bundle.
      if (!windows || !(timedOut || (startup && error.code === 1))) throw error
      // The daemon owns activation. A timed-out CLI can leave it running.
      interval = 1500
      console.warn('Computer Use activation was not confirmed. Checking package status.')
    }
    for (let i = 0; i < 6; i++) {
      if (active(await plugin())) {
        // A missing or incompatible helper blocks control, not the built-in preference.
        // Installation does not request system permissions or approve any app.
        await run('computer-use', 'install', '--json')
        return
      }
      if (i < 5) await delay(interval, undefined, { signal: lifetime.signal })
    }
    throw Error('Activation failed')
  }
  function defaults() {
    initializing ??= initialize()
      .then(() => {
        setupFailed = false
      })
      .catch((error) => {
        setupFailed = true
        throw error
      })
      .finally(() => {
        probingHelper = false
        initializing = undefined
      })
    return initializing
  }
  async function initialize() {
    const row = await plugin()
    if (!row) return enable(true)
    if (!bundled(row)) return
    // Older Desktop builds staged the bundle untrusted. A user-disabled bundle retains trust.
    const staged =
      row.trusted === false && row.desired === 'installed-disabled' && row.actual === 'not-running'
    const upgrade = row.trusted === true && row.desired === 'enabled' && row.integrity !== digest
    if (staged || upgrade) return enable(true)
    if (!windows || !active(row)) return
    // A previous launch may have stopped between activation and the first install.
    // A running bundle stays usable during this optional probe. A failed probe
    // cannot establish a missing helper and must not latch a setup failure.
    probingHelper = true
    const device = await helperStatus().catch(() => {
      lifetime.signal.throwIfAborted()
    })
    if (
      device?.installed !== false ||
      device.firstInstall !== true ||
      device.channel !== (paths.windowsRelease ? 'release' : 'debug')
    )
      return
    probingHelper = false
    if (active(await plugin())) await run('computer-use', 'install', '--json')
  }
  async function helperStatus() {
    return JSON.parse(
      await run('computer-use', 'status', '--json').catch((error) => {
        if (error.code === 1 && error.stdout) return error.stdout
        throw error
      }),
    )
  }
  async function packageState() {
    const row = await plugin()
    return {
      row,
      enabled: active(row),
      update: !!row && (!bundled(row) || row.integrity !== digest),
    }
  }
  async function summary() {
    const { row, enabled, update } = await packageState()
    return {
      enabled,
      update,
      installed: !!row,
      requested: row?.desired === 'enabled',
      helper: false,
      ready: false,
      desktopPeer: 'unavailable',
      connection: 'unavailable',
      available: false,
      permissions: { accessibility: null, screenRecording: null },
      probeFailed: false,
      helperUnverified: false,
      inputIsolated: false,
      platform: process.platform,
      ...access.snapshot(),
    }
  }
  async function status() {
    const { row, enabled, update } = await packageState()
    let device
    let helperUnverified = false
    if (enabled) {
      try {
        device = await helperStatus().catch((e) => {
          // A verification error precedes the permission probe. Only expose
          // the known classification to the renderer, never the CLI text.
          if (e.code === 1 && typeof e.stderr === 'string' && e.stderr.length <= 4096)
            helperUnverified = JSON.parse(e.stderr)?.code === 'UNVERIFIED_HELPER'
          throw e
        })
      } catch {
        // A failed probe cannot establish a missing helper or a denied permission.
      }
    }
    const connection = ['verified', 'timeout', 'version'].includes(device?.connection)
      ? device.connection
      : 'unavailable'
    const desktopPeer = ['verified', 'mismatch'].includes(device?.desktopPeer)
      ? device.desktopPeer
      : 'unavailable'
    const verified = connection === 'verified' && device?.installed === true
    const generation = verified && typeof device.app === 'string' ? basename(dirname(device.app)) : ''
    const permissions = {}
    for (const key of Object.keys(panes)) {
      const value = device?.permissions?.[key]
      permissions[key] = verified && typeof value === 'boolean' ? value : null
    }
    const probeFailed =
      enabled &&
      device?.installed !== false &&
      (device?.installed !== true ||
        typeof device.ready !== 'boolean' ||
        typeof device.available !== 'boolean' ||
        Object.values(permissions).includes(null))
    return {
      enabled,
      update,
      installed: !!row,
      requested: row?.desired === 'enabled',
      helper: device?.installed === true,
      developmentHelper: paths.macDevelopment === true,
      ...(/^[a-f0-9]{64}$/.test(generation) && { helperGeneration: generation }),
      probeFailed,
      helperUnverified,
      inputIsolated: verified && device.inputIsolated === true,
      connection,
      desktopPeer,
      guiding: guide?.permission,
      ready:
        enabled &&
        device?.installed === true &&
        connection === 'verified' &&
        desktopPeer === 'verified' &&
        device.inputIsolated !== true &&
        device.ready === true &&
        device.available === true &&
        permissions.accessibility === true &&
        permissions.screenRecording === true,
      available: verified && device.available === true,
      permissions,
      platform: process.platform,
      ...access.snapshot(),
    }
  }
  async function confirm(message, detail, action) {
    const result = await dialog.showMessageBox({
      type: 'question',
      message,
      detail,
      buttons: [text('取消', 'Cancel'), action],
      defaultId: 0,
      cancelId: 0,
    })
    return result.response === 1
  }
  async function change(action, value) {
    if (action === 'enable') {
      await enable()
      setupFailed = false
      return
    }
    if (action === 'disable') {
      if (
        !(await confirm(
          text('停用电脑控制？', 'Disable Computer Use?'),
          text(
            '将断开连接并清除会话授权。长期授权和 macOS 系统权限会保留。',
            'Disconnect and clear session permissions. Persistent app grants and macOS permissions will remain.',
          ),
          text('停用', 'Disable'),
        ))
      )
        return
      const previous = await plugin()
      if (!previous) throw Error('Missing bundle')
      access.stop()
      await run('package', 'disable', packageId)
      const after = await plugin()
      if (after?.desired !== 'installed-disabled' || after.actual !== 'not-running')
        throw Error('Still active')
      return
    }
    if (action === 'systemInput' && typeof value === 'boolean') return access.systemInput(value)
    if (action === 'animation' && typeof value === 'boolean') return access.animation(value)
    if (action === 'revoke') return access.revoke(value)
    if (action === 'mode' && (value === 'app' || value === 'step')) {
      if (
        await confirm(
          text('更改授权模式？', 'Change authorization mode?'),
          text(
            '将断开连接并清除所有应用授权。切回原模式也不会恢复。',
            'Disconnect and clear all app permissions. Switching back will not restore them.',
          ),
          text('更改', 'Change'),
        )
      )
        access.mode(value)
      return
    }
    if ((action === 'permissions' || action === 'settings') && Object.hasOwn(panes, value)) {
      // The owner can close while the initial permission probe is still pending.
      const controller = new AbortController()
      guide = {
        permission: action === 'permissions' ? value : undefined,
        signal: controller.signal,
        cancel: () => controller.abort(),
      }
      try {
        const device = await status()
        controller.signal.throwIfAborted()
        if (!device.enabled || !device.helper || device.probeFailed) throw Error('Cannot verify access')
        if (action === 'settings') {
          if (device.permissions[value] === true) await access.settings(panes[value])
          return
        }
        if (device.permissions[value] === true) return
        if (device.permissions[value] !== false || !device.available) throw Error('Guide unavailable')
        await run('computer-use', 'permissions', value).catch((e) => {
          if (e.code !== 1) throw e
        })
      } finally {
        guide = undefined
      }
      return
    }
    throw Error('Unknown action')
  }
  return {
    defaults,
    dispose() {
      lifetime.abort()
      guide?.cancel()
    },
    cancelGuide: () => guide?.cancel(),
    status,
    summary,
    async enabled() {
      if (blockingStartup() || setupFailed) return false
      const row = await plugin()
      // The probe may have confirmed a missing helper while status was in flight.
      return !blockingStartup() && !setupFailed && active(row)
    },
    async handle(action, value) {
      // Serialize changes with recovery, but allow reads during the optional probe.
      const reading = action === 'status' || action === 'summary'
      if (initializing && (!reading || !probingHelper)) await initializing.catch(() => {})
      if (action === 'status') return status()
      if (action === 'summary') return summary()
      if (busy) throw Error('Busy')
      busy = true
      try {
        await change(action, value)
        return await status()
      } finally {
        busy = false
      }
    },
  }
}
