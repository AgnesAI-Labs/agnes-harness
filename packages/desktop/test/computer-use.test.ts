import { createHash, createPublicKey, verify } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { duplexPair } from 'node:stream'
import { expect, it, onTestFinished, vi } from 'vitest'
import { macApproval } from '../../computer-use/computer-use/src/platforms/macos/approval.js'
import { desktopApproval } from '../../computer-use/computer-use/src/runtime/desktop-approval.js'
import { defaultHelper } from '../scripts/bundle-cu.mjs'
import { computerAccess } from '../src/computer-access.mjs'
import { computerTransport } from '../src/computer-transport.mjs'
import { computerUseController } from '../src/computer-use.mjs'

it('selects a native Desktop helper only for supported targets and respects explicit channels', () => {
  for (const arch of ['x64', 'arm64']) {
    expect(defaultHelper('darwin', arch)).toBe('mac')
    expect(defaultHelper('linux', arch)).toBeUndefined()
    expect(defaultHelper('darwin', arch, 'release')).toBeUndefined()
  }
  expect(defaultHelper('win32', 'x64')).toBe('windows')
  expect(defaultHelper('win32', 'arm64')).toBeUndefined()
  expect(defaultHelper('win32', 'x64', 'off')).toBeUndefined()
})

it.each([
  'timeout',
  'pending',
  'restart',
  'removed',
  'disabled',
  'foreign',
  'untrusted',
  'wrong-digest',
  'cancel',
  'failure',
  'probe-failure',
  'slow-probe',
  'switching-version',
  'disabled-during-probe',
  'wrong-channel',
])(
  'recovers only confirmed Windows CU activation (%s)',
  async (mode) => {
    const dir = mkdtempSync(join(tmpdir(), 'agh-cu-recovery-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    const digest = `sha256-${'a'.repeat(64)}`
    writeFileSync(
      join(dir, 'bundled-plugin-digests.json'),
      JSON.stringify({ 'bundled-plugins/computer-use': digest }),
    )
    const commands: string[] = []
    const existing = [
      'restart',
      'removed',
      'probe-failure',
      'slow-probe',
      'switching-version',
      'disabled-during-probe',
      'wrong-channel',
    ].includes(mode)
    const probing = Promise.withResolvers<void>()
    const resumeProbe = Promise.withResolvers<void>()
    let holdRead = false
    const resumeRead = Promise.withResolvers<void>()
    const installing = Promise.withResolvers<void>()
    const finishInstall = Promise.withResolvers<void>()
    let installed = false
    let reads = 0
    const controller = computerUseController(
      {
        entry: join(dir, 'agnes.mjs'),
        home: dir,
        workspace: dir,
        node: process.execPath,
        windowsRelease: true,
      },
      {},
      true,
      { snapshot: () => ({}) },
      async (_node: string, [_entry, ...args]: string[], options: { timeout: number }) => {
        const cmd = args.slice(0, 2).join(' ')
        commands.push(cmd)
        if (cmd === 'plugins add') {
          if (mode === 'failure') throw Object.assign(Error('DENIED'), { code: 1, stderr: 'DENIED' })
          if (mode === 'pending')
            throw Object.assign(Error('pending'), {
              code: 1,
              stderr: 'command failed',
            })
          if (mode === 'cancel') controller.dispose()
          expect(options.timeout).toBeGreaterThan(60_000)
          throw Object.assign(Error('timeout'), { killed: true, signal: 'SIGTERM', code: null })
        }
        if (cmd === 'package status') {
          reads++
          if (holdRead) {
            holdRead = false
            await resumeRead.promise
          }
          const row = {
            id: '@agnes/computer-use',
            source: {
              type: 'file',
              ref: mode === 'foreign' ? 'file:./other' : 'file:./bundled-plugins/computer-use',
            },
            desired:
              mode === 'disabled' || (mode === 'disabled-during-probe' && reads > 1)
                ? 'installed-disabled'
                : 'enabled',
            actual: mode === 'timeout' && reads === 2 ? 'starting' : 'running',
            trusted: mode !== 'untrusted',
            integrity:
              mode === 'switching-version' && reads === 1
                ? 'previous'
                : mode === 'wrong-digest'
                  ? 'different'
                  : digest,
            actualIntegrity: mode === 'switching-version' ? (reads < 3 ? 'previous' : digest) : undefined,
          }
          return {
            stdout: JSON.stringify({
              packages: mode === 'failure' || (!existing && reads === 1) ? [] : [row],
            }),
          }
        }
        if (cmd === 'computer-use status') {
          if (mode === 'probe-failure') throw Error('UNVERIFIED_HELPER')
          if (mode === 'slow-probe') {
            probing.resolve()
            await resumeProbe.promise
          }
          if (!installed)
            throw Object.assign(Error('missing'), {
              code: 1,
              stdout: JSON.stringify({
                installed: false,
                ready: false,
                channel: mode === 'wrong-channel' ? 'debug' : 'release',
                firstInstall: mode !== 'removed',
              }),
            })
          return { stdout: '{"installed":true}' }
        }
        if (cmd !== 'computer-use install') throw Error(cmd)
        if (mode === 'slow-probe') {
          installing.resolve()
          await finishInstall.promise
        }
        if (mode === 'switching-version') expect(reads).toBeGreaterThanOrEqual(3)
        installed = true
        return { stdout: '{"installed":true}' }
      },
    )
    if (mode === 'slow-probe') {
      const startup = controller.defaults()
      await probing.promise
      expect(await controller.enabled()).toBe(true)
      expect((await controller.handle('summary')).enabled).toBe(true)
      holdRead = true
      const inFlight = controller.enabled()
      resumeProbe.resolve()
      await installing.promise
      resumeRead.resolve()
      expect(await inFlight).toBe(false)
      expect(await controller.enabled()).toBe(false)
      finishInstall.resolve()
      await startup
      expect(await controller.enabled()).toBe(true)
    } else if (
      mode === 'timeout' ||
      mode === 'restart' ||
      mode === 'pending' ||
      mode === 'switching-version'
    ) {
      await Promise.all([controller.defaults(), controller.defaults()])
      await controller.defaults()
      expect(commands.filter((c) => c === 'computer-use install')).toHaveLength(1)
      expect(await controller.enabled()).toBe(true)
    } else {
      if (existing) await controller.defaults()
      else await expect(controller.defaults()).rejects.toThrow()
      if (mode === 'probe-failure') expect(await controller.enabled()).toBe(true)
      expect(commands).not.toContain('computer-use install')
    }
    expect(commands.filter((c) => c === 'plugins add')).toHaveLength(
      existing && mode !== 'switching-version' ? 0 : 1,
    )
    if (mode === 'cancel') expect(reads).toBe(1)
    if (mode === 'failure') expect(reads).toBe(7)
  },
  15_000,
)

it.each([
  'first-install',
  'windows-install',
  'staged',
  'helper-unavailable',
  'disabled',
  'foreign',
  'upgrade',
  'mismatch',
  'enable',
  'locked',
  'permissions',
  'child-blocked',
  'probe-error',
  'unverified-helper',
  'input-isolated',
  'incomplete-probe',
  'close-during-probe',
  'guide',
  'screen-missing',
  'disable',
  'disable-cancel',
  'wrong-build',
])('keeps Desktop permission grants separate from plugin activation (%s)', async (mode) => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-control-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const digest = 'sha256-' + 'a'.repeat(64)
  writeFileSync(
    join(dir, 'bundled-plugin-digests.json'),
    JSON.stringify({ 'bundled-plugins/computer-use': digest }),
  )
  const paths = {
    entry: join(dir, 'agnes.mjs'),
    node: process.execPath,
    macDevelopment: mode !== 'windows-install',
    windowsRelease: mode === 'windows-install',
    home: dir,
    workspace: dir,
  }
  const messages: string[] = []
  const details: string[] = []
  const dialog = {
    async showMessageBox({ message, detail }: { message: string; detail: string }) {
      messages.push(message)
      details.push(detail)
      return { response: mode === 'disable-cancel' ? 0 : 1 }
    },
  }
  const commands: string[] = []
  const opened = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<void>()
  let screenRecording = false
  let animation = true
  let systemInput = false
  let disconnected = false
  let unavailable = mode === 'helper-unavailable'
  const controller = computerUseController(
    paths,
    dialog,
    true,
    {
      snapshot: () => ({ mode: 'app', grants: [], animation, systemInput }),
      systemInput: (value: boolean) => {
        systemInput = value
      },
      animation: (value: boolean) => {
        animation = value
      },
      stop: () => {
        disconnected = true
      },
      settings: (pane: string) => commands.push('open ' + pane),
    },
    async (_node: string, [entry, ...args]: string[], options: { env: NodeJS.ProcessEnv }) => {
      expect(entry).toBe(paths.entry)
      expect(options.env.AGH_HOME).toBe(dir)
      commands.push(args.join(' '))
      if (unavailable && args[0] === 'computer-use') {
        if (args[1] === 'install') throw Error('UPDATE_DEFERRED')
        return { stdout: '{"installed":false,"ready":false}' }
      }
      if (args[0] === 'package') {
        const activated = commands.includes('plugins add file:./bundled-plugins/computer-use --yes')
        const staged = !activated && mode === 'staged'
        const disabled =
          staged ||
          (!activated && mode === 'disabled') ||
          commands.includes('package disable @agnes/computer-use')
        const row = {
          id: '@agnes/computer-use',
          source: {
            type: 'file',
            ref: mode === 'foreign' ? 'file:./other' : 'file:./bundled-plugins/computer-use',
          },
          actual: disabled ? 'not-running' : 'running',
          desired: disabled ? 'installed-disabled' : 'enabled',
          trusted: !staged,
          integrity:
            mode === 'mismatch' || mode === 'wrong-build' || (mode === 'upgrade' && !activated)
              ? 'other'
              : digest,
        }
        return {
          stdout: JSON.stringify({
            packages:
              (mode === 'first-install' || mode === 'windows-install' || mode === 'helper-unavailable') &&
              !activated
                ? []
                : [row],
          }),
        }
      }
      if (mode === 'guide' || mode === 'close-during-probe' || mode === 'incomplete-probe') {
        if (args[1] === 'permissions') {
          opened.resolve()
          if (mode === 'guide') await closed.promise
          screenRecording = true
        }
        return {
          stdout: JSON.stringify({
            installed: true,
            available: true,
            connection: 'verified',
            desktopPeer: 'verified',
            app: `/fixture/${'a'.repeat(64)}/AGH Computer Use.app`,
            ready: mode === 'incomplete-probe' ? undefined : screenRecording,
            permissions: { accessibility: true, screenRecording },
          }),
        }
      }
      if (mode === 'windows-install' && args[1] === 'status')
        return {
          stdout: JSON.stringify({
            installed: true,
            available: true,
            ready: true,
            connection: 'verified',
            desktopPeer: 'verified',
            permissions: { accessibility: true, screenRecording: true },
          }),
        }
      if (args[1] === 'status' && mode === 'input-isolated')
        throw Object.assign(new Error(), {
          code: 1,
          stdout: JSON.stringify({
            installed: true,
            connection: 'verified',
            desktopPeer: 'verified',
            permissions: { accessibility: true, screenRecording: true },
            available: false,
            ready: false,
            inputIsolated: true,
          }),
        })
      if (args[1] === 'status' && mode === 'unverified-helper')
        throw Object.assign(new Error(), {
          code: 1,
          stderr: JSON.stringify({ code: 'UNVERIFIED_HELPER', message: 'untrusted detail' }),
        })
      if (args[1] === 'status' && mode === 'probe-error') throw new Error('Probe unavailable')
      if (args[1] === 'status' && mode === 'screen-missing')
        return {
          stdout: JSON.stringify({
            installed: true,
            available: true,
            ready: true,
            connection: 'verified',
            desktopPeer: 'verified',
            permissions: { accessibility: true, screenRecording: false },
          }),
        }
      if (args[1] === 'status' && mode === 'locked')
        throw Object.assign(new Error(), {
          code: 1,
          stdout: JSON.stringify({
            installed: true,
            ready: false,
            connection: 'verified',
            desktopPeer: 'verified',
            available: false,
            permissions: { accessibility: true, screenRecording: true },
          }),
        })
      if (mode === 'permissions' && args[1] === 'permissions') throw Object.assign(new Error(), { code: 1 })
      if ((mode === 'permissions' || mode === 'child-blocked') && args[1] === 'status')
        throw Object.assign(new Error(), {
          code: 1,
          stdout: JSON.stringify({
            installed: true,
            available: true,
            ready: true, // An inconsistent or stale ready bit cannot override a failed connection.
            connection: mode === 'permissions' ? 'verified' : 'timeout',
            permissions: { accessibility: mode === 'child-blocked', screenRecording: true },
          }),
        })
      return { stdout: '{"installed":true,"available":true,"ready":true}' }
    },
  )
  if (mode === 'guide') expect((await controller.status()).helperGeneration).toBe('a'.repeat(64))
  if (mode === 'helper-unavailable') {
    const startup = controller.defaults()
    expect(await controller.enabled()).toBe(false)
    await expect(startup).rejects.toThrow('UPDATE_DEFERRED')
    expect(await controller.enabled()).toBe(false)
    expect(await controller.status()).toMatchObject({
      enabled: true,
      helper: false,
      ready: false,
      grants: [],
    })
    await expect(controller.handle('permissions', 'accessibility')).rejects.toThrow()
    unavailable = false
    await controller.handle('enable')
    expect(await controller.enabled()).toBe(true)
    expect(messages).toEqual([])
    return
  }
  if (mode !== 'mismatch' && mode !== 'wrong-build') await controller.defaults()
  const activate = 'plugins add file:./bundled-plugins/computer-use --yes'
  if (mode === 'first-install' || mode === 'windows-install' || mode === 'staged' || mode === 'upgrade') {
    expect(await controller.status()).toMatchObject({
      installed: true,
      enabled: true,
      requested: true,
      ready: mode === 'windows-install',
      grants: [],
    })
    expect(commands).toContain(activate)
    expect(commands).toContain('computer-use install --json')
    expect(commands.some((c) => c.startsWith('computer-use permissions') || c.startsWith('open '))).toBe(
      false,
    )
    await controller.defaults()
    expect(commands.filter((c) => c === activate)).toHaveLength(1)
    expect(messages).toEqual([])
    return
  }
  if (mode === 'disabled' || mode === 'foreign') {
    expect(await controller.enabled()).toBe(false)
    expect(commands).not.toContain(activate)
    expect(commands).not.toContain('computer-use install --json')
    if (mode === 'disabled') expect(await controller.handle('enable')).toMatchObject({ enabled: true })
    expect(messages).toEqual([])
    return
  }
  if (mode === 'screen-missing') {
    await expect(controller.handle('systemInput', 'true')).rejects.toThrow()
    expect(await controller.handle('systemInput', true)).toMatchObject({ systemInput: true })
    await expect(controller.handle('animation', 'false')).rejects.toThrow()
    expect(await controller.handle('animation', false)).toMatchObject({ animation: false })
    expect(disconnected).toBe(false)
    expect(messages).toEqual([])
    expect(await controller.status()).toMatchObject({
      ready: false,
      permissions: { accessibility: true, screenRecording: false },
    })
    await controller.handle('permissions', 'accessibility')
    expect(commands).not.toContain('computer-use permissions accessibility')
    expect(commands).not.toContain('open Accessibility')
    await controller.handle('settings', 'accessibility')
    expect(commands).toContain('open Accessibility')
  } else if (mode === 'close-during-probe') {
    const pending = controller.handle('permissions', 'screenRecording')
    controller.cancelGuide()
    await expect(pending).rejects.toThrow()
    expect(commands).not.toContain('computer-use permissions screenRecording')
  } else if (mode === 'guide') {
    const pending = controller.handle('permissions', 'screenRecording')
    await opened.promise
    expect(await controller.status()).toMatchObject({
      guiding: 'screenRecording',
      ready: false,
      permissions: { accessibility: true, screenRecording: false },
    })
    await expect(controller.handle('permissions', 'screenRecording')).rejects.toThrow()
    closed.resolve()
    expect(await pending).toMatchObject({ ready: true, guiding: undefined })
  } else if (mode === 'input-isolated') {
    expect(await controller.status()).toMatchObject({
      inputIsolated: true,
      ready: false,
      available: false,
      permissions: { accessibility: true, screenRecording: true },
    })
  } else if (mode === 'incomplete-probe') {
    expect(await controller.status()).toMatchObject({ ready: false, probeFailed: true })
    await expect(controller.handle('permissions', 'screenRecording')).rejects.toThrow()
    expect(commands).not.toContain('computer-use permissions screenRecording')
  } else if (mode === 'probe-error' || mode === 'unverified-helper') {
    expect((await controller.status()).helperUnverified).toBe(mode === 'unverified-helper')
    expect(await controller.status()).toMatchObject({
      ready: false,
      permissions: { accessibility: null, screenRecording: null },
    })
    await expect(controller.handle('permissions', 'screenRecording')).rejects.toThrow()
    expect(commands).not.toContain('computer-use permissions screenRecording')
  } else if (mode === 'locked' || mode === 'child-blocked') {
    expect(await controller.status()).toMatchObject({
      ready: false,
      connection: mode === 'locked' ? 'verified' : 'timeout',
      available: false,
      permissions:
        mode === 'locked'
          ? { accessibility: true, screenRecording: true }
          : { accessibility: null, screenRecording: null },
    })
    if (mode === 'child-blocked') {
      await expect(controller.handle('settings', 'accessibility')).rejects.toThrow()
      await expect(controller.handle('permissions', 'screenRecording')).rejects.toThrow()
      expect(commands).not.toContain('open Accessibility')
    }
  } else if (mode.startsWith('disable')) {
    const state = await controller.handle('disable')
    expect(details[0]).toContain('清除会话授权')
    expect(details[0]).toContain('长期授权和 macOS 系统权限会保留')
    expect(disconnected).toBe(mode === 'disable')
    expect(state.enabled).toBe(mode === 'disable-cancel')
    await controller.defaults()
    expect(commands).not.toContain(activate)
  } else if (mode === 'wrong-build') {
    expect(await controller.status()).toMatchObject({ enabled: false, update: true })
    await expect(controller.handle('permissions', 'accessibility')).rejects.toThrow()
  } else if (mode === 'permissions') {
    await expect(controller.handle('permissions', 'inputMonitoring')).rejects.toThrow()
    await expect(controller.handle('permissions', 'unknown')).rejects.toThrow()
    expect(await controller.handle('permissions', 'accessibility')).toMatchObject({
      ready: false,
      permissions: { accessibility: false, screenRecording: true },
    })
    expect(commands).toContain('computer-use permissions accessibility')
  } else {
    if (mode === 'mismatch') await expect(controller.handle('enable')).rejects.toThrow()
    else await controller.handle('enable')
    expect(commands).toContain(activate)
    expect(commands.includes('computer-use install --json')).toBe(mode !== 'mismatch')
    expect(messages).toEqual([])
  }
})

it('summarizes plugin activation without probing the native helper', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-control-summary-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const digest = 'sha256-' + 'a'.repeat(64)
  writeFileSync(
    join(dir, 'bundled-plugin-digests.json'),
    JSON.stringify({ 'bundled-plugins/computer-use': digest }),
  )
  const commands: string[] = []
  const controller = computerUseController(
    {
      entry: join(dir, 'agnes.mjs'),
      node: process.execPath,
      macDevelopment: true,
      home: dir,
      workspace: dir,
    },
    {
      async showMessageBox() {
        return { response: 1 }
      },
    },
    true,
    {
      snapshot: () => ({ mode: 'app', grants: [], animation: true }),
      animation: () => {},
      stop: () => {},
      settings: () => {},
    },
    async (_node: string, [_entry, ...args]: string[]) => {
      commands.push(args.join(' '))
      return {
        stdout: JSON.stringify({
          packages: [
            {
              id: '@agnes/computer-use',
              source: { type: 'file', ref: 'file:./bundled-plugins/computer-use' },
              actual: 'running',
              desired: 'enabled',
              trusted: true,
              integrity: digest,
            },
          ],
        }),
      }
    },
  )
  expect(await controller.handle('summary')).toMatchObject({
    enabled: true,
    installed: true,
    requested: true,
    update: false,
    animation: true,
    mode: 'app',
    grants: [],
  })
  expect(commands).toEqual(['package status --json'])
})

const principal = JSON.stringify(['org', 'owner', 'integrity'])
const historyOwner = 'd'.repeat(64)

it('only forwards a bounded signing identity from a strong offer', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agh-publisher-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const ask = vi.fn(async () => null)
  const access = computerAccess(
    home,
    () => {},
    ask,
    () => true,
  )
  const apps = [
    ['Signer', true],
    ['Spoof', false],
    ['bad\u202Etext', true],
    [undefined, true],
  ].map(([publisher, strong], i) => ({
    name: 'Example',
    bundle: 'org.example',
    strong,
    publisher,
    identity: String(i).repeat(64),
    running: true,
  }))
  const request = {
    actor: principal,
    historyOwner,
    session: 'session',
    query: 'Example',
    offer: JSON.stringify({ protocol: 4, candidate: 'ref-1', challenge: 'a'.repeat(64), apps }),
  }
  const signal = new AbortController().signal
  expect(await access.authorize(request, signal)).toEqual({ error: 'AMBIGUOUS_APP' })
  expect(ask).not.toHaveBeenCalled()
  for (const app of apps) {
    await access.authorize(
      {
        ...request,
        offer: JSON.stringify({ protocol: 4, candidate: 'ref-1', challenge: app.identity, apps: [app] }),
      },
      signal,
    )
  }
  const cards = ask.mock.calls.map((call) => Reflect.get(call, 0))
  expect(cards.map((card) => card.app.publisher)).toEqual(['Signer', undefined, undefined, undefined])
  expect(cards[1].app.strong).toBe(false)
  for (const card of cards) {
    expect(card.allowedTerms).toEqual(
      card.app.strong ? ['cancel', 'session', 'persistent'] : ['cancel', 'session'],
    )
  }
})
it('binds saved approvals to verified identities, mode and actor, and rejects late or cancelled choices', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-control-grant-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const cards: string[] = []
  let term = 'session'
  const open = () =>
    computerAccess(
      dir,
      () => {},
      async (card: { reason: string }) => {
        cards.push(card.reason)
        return { index: 0, term, clipboard: true, readPixels: true, historyHours: 1 }
      },
      () => true,
    )
  let challenge = 0
  const request = (session = 'one', strong = true, actor = 'owner') => ({
    session,
    actor: JSON.stringify(['org', actor, 'integrity']),
    historyOwner,
    query: 'Example',
    offer: JSON.stringify({
      protocol: 4,
      candidate: 'ref-1',
      challenge: (++challenge).toString(16).padStart(64, '0'),
      apps: [
        {
          name: 'Example',
          bundle: 'org.example',
          identity: '0'.repeat(64),
          binding: 'a'.repeat(64),
          strong,
          running: true,
        },
      ],
    }),
  })
  const signal = new AbortController().signal
  const store = join(dir, 'desktop-access.bin')
  writeFileSync(
    store,
    JSON.stringify({ version: 1, mode: 'app', key: 'obsolete', grants: [{ id: 'existing' }] }),
  )
  const legacy = join(dir, 'desktop-access-v3.bin')
  writeFileSync(legacy, 'opaque legacy ciphertext', { mode: 0o600 })
  const first = open()
  expect(readFileSync(legacy, 'utf8')).toBe('opaque legacy ciphertext')
  expect(first.snapshot().grants).toEqual([])
  expect(JSON.parse(readFileSync(store, 'utf8'))).toMatchObject({ version: 1, key: 'obsolete' })
  const paste = request('local document')
  paste.offer = JSON.stringify({ ...JSON.parse(paste.offer), clipboard: true })
  const enabled = await first.authorize({ ...paste, history: true }, signal)
  expect(enabled).not.toHaveProperty('clipboard')
  await expect(enabled.confirm('pixels')).rejects.toThrow()
  expect(first.snapshot().grants).toEqual([])
  enabled.commit()
  expect(first.snapshot().grants).toMatchObject([{ term: 'session', name: 'Example' }])
  expect(existsSync(join(dir, 'desktop-history.json'))).toBe(false)
  const preflightSignal = new AbortController()
  const again = request('local document')
  const consent = await first.preflight(again, preflightSignal.signal)
  const authorized = await first.authorize({ ...again, decisionId: consent.decisionId }, signal)
  expect(authorized).not.toHaveProperty('clipboard')
  authorized.commit()
  preflightSignal.abort()
  expect(await authorized.confirm('pixels')).toBe(true)
  expect(cards).toEqual(['app'])
  first.revoke(first.snapshot().grants[0].id)
  await expect(enabled.confirm('pixels')).rejects.toThrow()
  const expiresAt = Date.now() + 60000
  const scoped = {
    ...request('before'),
    lane: 'primary',
    approvalDecisionId: 'core-1',
    approvalRevision: 7,
    historyOwner: undefined,
    profile: 'local-dev',
    toolUseId: 'tool',
    ensureRunning: true,
    expiresAt,
  }
  for (const change of [
    { session: 'other' },
    { lane: 'secondary' },
    { approvalDecisionId: 'core-2' },
    { approvalRevision: 8 },
    { approvalRevision: undefined },
    { approvalDecisionId: undefined },
    { approvalRevision: 0 },
    { expiresAt: expiresAt + 1 },
    { approvalDecisionId: undefined, approvalRevision: undefined },
    { toolUseId: 'other' },
    { profile: 'other' },
    { ensureRunning: false },
    { offer: scoped.offer.replace('a'.repeat(64), 'b'.repeat(64)) },
    {
      offer: scoped.offer.replace('ref-1', 'ref-2'),
    },
  ]) {
    const prepared = await first.preflight(scoped, signal)
    await expect(
      first.authorize({ ...scoped, ...change, decisionId: prepared.decisionId }, signal),
    ).rejects.toThrow()
  }
  const aborted = new AbortController()
  const pendingAbort = await first.preflight(scoped, aborted.signal)
  const pairing = await first.authorize({ ...scoped, decisionId: pendingAbort.decisionId }, signal)
  aborted.abort()
  expect(() => pairing.commit()).toThrow()
  const expiring = await first.preflight(scoped, signal)
  const expired = await first.authorize({ ...scoped, decisionId: expiring.decisionId }, signal)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(expiresAt)
  try {
    expect(() => expired.commit()).toThrow()
  } finally {
    clock.mockRestore()
  }
  expect(first.snapshot().grants).toHaveLength(0)
  const currentApp = JSON.parse(scoped.offer).apps[0]
  const sameName = { ...currentApp, identity: 'e'.repeat(64) }
  const firstApp = await first.authorize(scoped, signal)
  firstApp.commit()
  term = 'cancel'
  expect(await first.authorize({ ...scoped, lane: 'secondary' }, signal)).toEqual({
    error: 'ACCESS_CANCELLED',
  })
  expect(
    await first.authorize({ ...scoped, profile: 'second', offer: request('before').offer }, signal),
  ).toEqual({ error: 'ACCESS_CANCELLED' })
  const owner = createHash('sha256')
    .update(JSON.stringify([dir, scoped.profile]))
    .digest('hex')
  expect(
    await first.authorize(
      { ...scoped, profile: undefined, historyOwner: owner, offer: request('before').offer },
      signal,
    ),
  ).toHaveProperty('signature')
  expect(
    await first.authorize(
      {
        ...scoped,
        offer: JSON.stringify({ ...JSON.parse(scoped.offer), challenge: 'e'.repeat(64), apps: [sameName] }),
      },
      signal,
    ),
  ).toHaveProperty('error')
  first.revoke(first.snapshot().grants[0].id)
  const cancelled = request()
  term = 'cancel'
  expect(await first.authorize(cancelled, signal)).toEqual({ error: 'ACCESS_CANCELLED' })
  term = 'session'
  expect(await first.authorize(cancelled, signal)).toEqual({ error: 'ACCESS_CANCELLED' })
  const invalid = JSON.parse(cancelled.offer)
  invalid.challenge = [invalid.challenge]
  await expect(first.authorize({ ...cancelled, offer: JSON.stringify(invalid) }, signal)).rejects.toThrow()
  const pending = await first.authorize(request(), signal)
  term = 'cancel'
  expect(first.snapshot().grants).toEqual([])
  pending.commit()
  expect(await first.authorize(request(), signal)).toHaveProperty('signature')
  expect(await first.authorize(request('other'), signal)).toHaveProperty('error')
  expect(await open().authorize(request(), signal)).toEqual({ error: 'ACCESS_CANCELLED' })
  term = 'persistent'
  await expect(first.authorize(request('other', false), signal)).rejects.toThrow()
  term = 'session'
  const weak = await first.authorize(request('weak', false), signal)
  weak.commit()
  term = 'cancel'
  expect(await first.authorize(request('weak', false), signal)).toHaveProperty('signature')
  expect(await first.authorize(request('weak'), signal)).toHaveProperty('error')
  const changed = request('weak', false)
  changed.offer = changed.offer.replace('0'.repeat(64), 'b'.repeat(64))
  expect(await first.authorize(changed, signal)).toHaveProperty('error')
  term = 'persistent'
  const saved = await first.authorize(request('other'), signal)
  saved.commit()
  term = 'cancel'
  first.stop()
  expect(first.snapshot().grants).toMatchObject([{ term: 'persistent' }])
  const file = join(dir, 'desktop-access-v4.bin')
  const keyPath = join(dir, 'desktop-access-v4.key')
  if (process.platform !== 'win32') {
    for (const path of [file, keyPath]) expect(statSync(path).mode & 0o777).toBe(0o600)
  }
  const savedData = readFileSync(file)
  expect(savedData.includes('org.example')).toBe(false)
  const damaged = Buffer.from(savedData)
  damaged[damaged.length - 1] ^= 1
  writeFileSync(file, damaged)
  expect(() => open().snapshot()).toThrow()
  writeFileSync(file, savedData)
  const originalKey = readFileSync(keyPath)
  rmSync(keyPath)
  expect(() => open().snapshot()).toThrow()
  expect(existsSync(keyPath)).toBe(false)
  writeFileSync(keyPath, originalKey, { mode: 0o600 })
  expect(first.snapshot().animation).toBe(true)
  expect(() => first.animation('false')).toThrow()
  first.animation(false)
  const reopened = open()
  expect(reopened.snapshot()).toMatchObject({
    animation: false,
    systemInput: false,
    grants: first.snapshot().grants,
  })
  reopened.systemInput(true)
  expect(open().snapshot().systemInput).toBe(true)
  reopened.systemInput(false)
  expect(open().snapshot().systemInput).toBe(false)
  expect(readFileSync(file)).toEqual(savedData)
  expect(await reopened.authorize({ ...request(), historyOwner: 'e'.repeat(64) }, signal)).toHaveProperty(
    'error',
  )
  expect(
    await reopened.authorize({ ...request(), actor: JSON.stringify(['org', 'owner', 'changed']) }, signal),
  ).toHaveProperty('error')
  expect((await reopened.authorize(request('new'), signal)).publicKey).not.toBe(saved.publicKey)
  const rememberedInstall = request('new')
  const rememberedOffer = JSON.parse(rememberedInstall.offer)
  rememberedOffer.apps[0].running = false
  rememberedInstall.offer = JSON.stringify(rememberedOffer)
  const stopped = await reopened.authorize(rememberedInstall, signal)
  expect(stopped.launch).toBe(false)
  stopped.commit()
  expect(await stopped.openOnce('a'.repeat(64))).toMatchObject({ launch: true })
  expect(await reopened.authorize(request('new', true, 'other'), signal)).toHaveProperty('error')
  const checkReconnect = async (access: ReturnType<typeof open>, mode: 'app' | 'step') => {
    const before = cards.length
    const reconnected = await access.authorize(request('new'), signal)
    expect(reconnected).toMatchObject({ mode, signature: expect.any(String) })
    reconnected.commit()
    expect(cards.slice(before)).toEqual([])
    const resume = request('new')
    resume.offer = JSON.stringify({ ...JSON.parse(resume.offer), resume: true })
    if (mode === 'app') {
      const resumed = await access.authorize(resume, signal)
      resumed.commit()
      expect(cards.slice(before)).toEqual([])
      return
    }
    expect(await access.authorize(resume, signal)).toEqual({ error: 'ACCESS_CANCELLED' })
    expect(await access.authorize(resume, signal)).toEqual({ error: 'ACCESS_CANCELLED' })
    expect(cards.slice(before)).toEqual(['resume'])
  }
  await checkReconnect(reopened, 'app')
  term = 'once'
  const retry = request('new')
  const preapproved = await reopened.preflight(retry, signal)
  const beforeResume = cards.length
  retry.offer = JSON.stringify({ ...JSON.parse(retry.offer), resume: true })
  const fresh = await reopened.authorize({ ...retry, decisionId: preapproved.decisionId }, signal)
  expect(cards.slice(beforeResume)).toEqual([])
  expect(fresh).toHaveProperty('signature')
  const key = createPublicKey({
    format: 'jwk',
    key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(fresh.publicKey, 'base64').toString('base64url') },
  })
  const subject = [
    'agh-resume-v1',
    'agh-desktop-v4',
    createHash('sha256').update(retry.offer).digest('hex'),
    fresh.index,
    fresh.mode,
    fresh.term,
    fresh.grantRevision,
  ].join('|')
  expect(verify(null, Buffer.from(subject), key, Buffer.from(fresh.signature, 'base64'))).toBe(true)
  fresh.commit()
  expect(reopened.snapshot().grants).toHaveLength(1)
  term = 'cancel'
  const launch = request('new', true, 'unsaved')
  const offer = JSON.parse(launch.offer)
  offer.apps[0].running = false
  launch.offer = JSON.stringify(offer)
  expect(await reopened.authorize(launch, signal)).toEqual({ error: 'ACCESS_CANCELLED' })
  term = 'session'
  offer.challenge = 'f'.repeat(64)
  launch.offer = JSON.stringify(offer)
  const selection = await reopened.authorize(launch, signal)
  expect(selection).toMatchObject({ launch: false, query: 'Example' })
  selection.commit()
  term = 'cancel'
  expect(await selection.openOnce('a'.repeat(64))).toMatchObject({ launch: true })
  await expect(selection.openOnce('a'.repeat(64))).rejects.toThrow()
  term = 'session'
  offer.apps[0].identity = '9'.repeat(64)
  offer.apps[0].name = '示例'
  offer.apps[0].bundle = 'org.editor'
  offer.apps[0].alternateName = 'Example'
  launch.offer = JSON.stringify(offer)
  for (const query of ['示例', 'Example']) {
    const selected = await reopened.authorize({ ...launch, query }, signal)
    expect(selected).toMatchObject({ launch: false, query })
    selected.commit()
    term = 'once'
    const operation = 'b'.repeat(64)
    const open = await selected.openOnce(operation)
    expect(open).toMatchObject({ launch: true, operation })
    expect(open.signature).not.toBe(selected.signature)
    await expect(selected.openOnce(operation)).rejects.toThrow()
    term = 'session'
  }
  term = 'cancel'
  const channel = await reopened.authorize(request('new'), signal)
  channel.commit()
  expect(await channel.confirm('readPixels')).toBe(true)
  expect(cards).not.toContain('launch')
  offer.challenge = 'e'.repeat(64)
  const focused = await reopened.authorize({ ...launch, offer: JSON.stringify(offer) }, signal)
  focused.commit()
  const attempt = 'c'.repeat(64)
  expect(await focused.openOnce(attempt, false, undefined, true)).toMatchObject({ launch: true })
  expect(cards).not.toContain('launch')
  await expect(focused.openOnce(attempt)).rejects.toThrow()
  await expect(channel.confirm('paste')).rejects.toThrow()
  term = 'once'
  expect(await channel.confirm('pixels')).toBe(true)
  expect(await channel.confirm('login')).toBe(true)
  await expect(channel.confirm('send')).rejects.toThrow()
  term = 'cancel'
  expect(await channel.confirm('verification')).toBe(false)
  const grant = reopened.snapshot().grants.find((row: { term: string }) => row.term === 'persistent')
  reopened.revoke(grant.id)
  await expect(channel.confirm('user_action')).rejects.toThrow()
  expect(await selection.confirm('pixels')).toBe(true)
  expect(await reopened.authorize(request('new'), signal)).toHaveProperty('error')
  term = 'persistent'
  const late = await reopened.authorize(request(), signal)
  reopened.mode('step')
  expect(() => late.commit()).toThrow()
  expect(open().snapshot()).toMatchObject({ mode: 'step', grants: [] })
  const step = await reopened.authorize(request(), signal)
  step.commit()
  const restarted = open()
  term = 'cancel'
  const remembered = await restarted.authorize(request('next'), signal)
  expect(remembered.mode).toBe('step')
  remembered.commit()
  await checkReconnect(restarted, 'step')
  expect(await remembered.confirm('pixels')).toBe(true)
  expect(cards).not.toContain('pixels')
  restarted.revoke(restarted.snapshot().grants[0].id)
  term = 'cancel'
  expect(await open().authorize(request('next'), signal)).toEqual({ error: 'ACCESS_CANCELLED' })
})

it.each(['wrong selection', 'cancel', 'abort', 'session change', 'app grant'])(
  'refuses reuse of a new instance request after %s',
  async (reason) => {
    const dir = mkdtempSync(join(tmpdir(), 'agh-instance-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    const controller = new AbortController()
    let visible = true
    const ask = vi.fn(async (card: { reason?: string }) => {
      if (card.reason === 'app') return { index: 0, term: 'session' }
      if (reason === 'abort') controller.abort()
      if (reason === 'session change') visible = false
      return { index: reason === 'wrong selection' ? 1 : 0, term: reason === 'cancel' ? 'cancel' : 'once' }
    })
    const access = computerAccess(
      dir,
      () => {},
      ask,
      () => visible,
    )
    if (reason !== 'app grant') access.mode('step')
    const selection = await access.authorize(
      {
        actor: principal,
        historyOwner,
        session: 'session',
        query: 'Editor',
        offer: JSON.stringify({
          protocol: 4,
          candidate: 'ref-1',
          challenge: 'a'.repeat(64),
          newInstance: true,
          apps: [
            { name: 'Editor', bundle: 'org.editor', identity: 'b'.repeat(64), strong: true, running: true },
          ],
        }),
      },
      controller.signal,
    )
    selection.commit()
    const request = () => selection.openOnce('c'.repeat(64), true)
    if (reason === 'app grant') {
      await expect(request()).resolves.toMatchObject({ launch: true, newInstance: true })
      await expect(request()).rejects.toThrow()
      expect(ask.mock.calls.map(([card]) => card.reason)).toEqual(['app'])
      return
    }
    if (reason === 'abort' || reason === 'session change') await expect(request()).rejects.toThrow()
    else expect(await request()).toEqual({ error: 'ACCESS_CANCELLED' })
    expect(ask.mock.calls[1]?.[0]).toMatchObject({ reason: 'newInstance', newInstance: true })
    visible = true
    await expect(request()).rejects.toThrow()
    expect(ask).toHaveBeenCalledTimes(2)
  },
)

it('leaves unregistered transports disabled', () => {
  for (const platform of ['linux', 'unknown']) expect(computerTransport(platform)).toBeUndefined()
  expect(computerTransport('win32')?.bind).toBeTypeOf('function')
})
it.skipIf(process.platform !== 'darwin')(
  'confirms a live selection once, before ready, and drops stale, unrelated and legacy requests',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agh-control-live-'))
    const locator = join(dir, 'desktop-access.json')
    let visible = true
    let choice = 'session'
    const prompts: AbortSignal[] = []
    const access = computerAccess(
      dir,
      () => {},
      async (card: object, until: AbortSignal) => {
        prompts.push(until)
        expect(card).not.toHaveProperty('fingerprint')
        return { index: 0, term: choice, readPixels: true, historyHours: 1 }
      },
      () => visible,
    )
    const close = access.listen(() => true, computerTransport('darwin'))
    onTestFinished(() => {
      close()
      rmSync(dir, { recursive: true, force: true })
    })
    await expect
      .poll(() => {
        try {
          return JSON.parse(readFileSync(locator, 'utf8')).protocol
        } catch {
          return undefined
        }
      })
      .toBe(4)
    const { token, endpoint } = JSON.parse(readFileSync(locator, 'utf8'))
    expect(endpoint.kind).toBe('macos-unix')
    const socket = endpoint.address
    async function send(client: Socket, payload: object) {
      const done = new Promise<string>((resolve, reject) => {
        client.once('error', reject)
        client.once('close', () => resolve(''))
        client.once('data', (chunk) => resolve(chunk.toString()))
      })
      client.write(JSON.stringify(payload) + '\n')
      return done
    }
    const request = (session: string, protocol = 4) => ({
      token,
      actor: principal,
      historyOwner,
      session,
      query: 'Editor',
      offer: JSON.stringify({
        protocol,
        candidate: 'ref-1',
        challenge: createHash('sha256').update(session).digest('hex'),
        apps: [
          { name: 'Editor', bundle: 'org.editor', strong: true, identity: 'a'.repeat(64), running: true },
        ],
      }),
    })
    const connect = () => createConnection(socket)
    const verify = (reply: { signature: string }) =>
      send(connect(), { verify: createHash('sha256').update(reply.signature, 'base64').digest('hex') })
    const peer = connect()
    expect(await send(peer, { probe: 'agh-cu-peer-v1' })).toBe('agh-cu-peer-v1\n')
    await expect.poll(() => peer.destroyed).toBe(true)
    expect(await send(connect(), { probe: 'agh-cu-peer-v1', session: 'extra' })).toBe('')
    expect(await send(connect(), { probe: 'agh-cu-peer-v0' })).toBe('')
    expect(access.snapshot().grants).toEqual([])
    const legacy = connect()
    expect(JSON.parse(await send(legacy, request('old', 1)))).toEqual({ error: 'DESKTOP_UPDATE_REQUIRED' })
    expect(JSON.parse(await send(connect(), request('old', 3)))).toEqual({ error: 'DESKTOP_UPDATE_REQUIRED' })
    const lost = connect()
    const abandoned = JSON.parse(await send(lost, request('lost')))
    const pendingCard = prompts.at(-1)
    expect(pendingCard?.aborted).toBe(false)
    lost.destroy()
    await expect.poll(() => pendingCard?.aborted).toBe(true)
    expect(await verify(abandoned)).toBe('')
    expect(access.snapshot().grants).toEqual([])
    const mixed = connect()
    const mixedChoice = JSON.parse(await send(mixed, request('mixed')))
    expect(await verify(mixedChoice)).toBe('1')
    expect(await send(mixed, { accepted: true, receipt: true, decisionId: 'c'.repeat(64) })).toBe('')
    access.revoke(access.snapshot().grants[0].id)
    const consent = connect()
    const original = {
      ...request('one'),
      historyOwner: undefined,
      profile: 'local-dev',
      approvalDecisionId: 'core-one',
      approvalRevision: 3,
      lane: 'main',
      toolUseId: 'tool',
      ensureRunning: true,
      expiresAt: Date.now() + 60000,
    }
    const start = JSON.parse(original.offer)
    delete start.challenge
    const preflight = { ...original, preflight: true, offer: JSON.stringify(start) }
    expect(await send(connect(), { ...preflight, token: 'invalid' })).toBe('')
    async function prepare(client: Socket) {
      client.write(JSON.stringify(preflight) + '\n')
      let response = ''
      for await (const chunk of client.iterator({ destroyOnReturn: false })) {
        response += chunk
        const frames = response.split('\n')
        if (frames.length === 1) continue
        expect(frames[0]).toBe('{"waiting":true}')
        if (frames.length === 3 && frames[1]) return JSON.parse(frames[1])
      }
      throw Error('Missing preflight reply')
    }
    const mismatched = connect()
    const staleDecision = await prepare(mismatched)
    const swapped = {
      ...start,
      challenge: 'b'.repeat(64),
      apps: [{ ...start.apps[0], identity: 'f'.repeat(64) }],
    }
    expect(
      await send(connect(), {
        ...original,
        decisionId: staleDecision.decisionId,
        offer: JSON.stringify(swapped),
      }),
    ).toBe('')
    mismatched.destroy()
    const { decisionId } = await prepare(consent)
    expect(decisionId).toMatch(/^[a-f0-9]{64}$/)
    expect(access.snapshot().grants).toEqual([])
    choice = 'cancel'
    const client = connect()
    const result = JSON.parse(await send(client, { ...original, decisionId }))
    expect(await send(connect(), { ...original, decisionId })).toBe('')
    expect(access.snapshot().grants).toEqual([])
    const receipt = {
      token,
      receipt: true,
      decisionId,
      actor: principal,
      session: 'one',
      profile: 'local-dev',
      lane: 'main',
      toolUseId: 'tool',
      approvalDecisionId: 'core-one',
      approvalRevision: 3,
    }
    const status = async (extra: object = {}) => JSON.parse(await send(connect(), { ...receipt, ...extra }))
    expect(await status()).toEqual({ decisionId, committed: false })
    choice = 'session'
    expect(result.endpoint).toEqual(endpoint)
    expect(await verify({ signature: 'bad' })).toBe('')
    expect(await verify(result)).toBe('1')
    expect(await verify(result)).toBe('')
    expect(JSON.parse(await send(client, { accepted: true }))).toEqual({ live: true })
    consent.destroy()
    await expect.poll(() => consent.destroyed).toBe(true)
    expect(await send(client, { reason: 'pixels' })).toBe('{"allowed":true}\n')
    client.destroy()
    const committed = { decisionId, committed: true, grantRevision: result.grantRevision }
    expect(await status()).toEqual(committed)
    expect(await status()).toEqual(committed)
    for (const change of [
      { session: 'two' },
      { lane: 'other' },
      { profile: 'other' },
      { actor: JSON.stringify(['org', 'other', 'integrity']) },
      { toolUseId: 'other' },
      { approvalRevision: 4 },
      { approvalDecisionId: 'other' },
    ]) {
      expect(await status(change)).toEqual({ decisionId, committed: false })
    }
    const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 60001)
    try {
      expect(await status()).toEqual({ decisionId, committed: false })
    } finally {
      clock.mockRestore()
    }
    expect(await send(connect(), { ...receipt, token: 'wrong' })).toBe('')
    expect(await send(connect(), { ...receipt, accepted: true })).toBe('')
    expect(await send(connect(), { ...receipt, verify: 'unrelated' })).toBe('')
    expect(access.snapshot().grants).toHaveLength(1)
    expect(access.snapshot()).not.toHaveProperty('history')
    const history = connect()
    const selected = JSON.parse(
      await send(history, {
        ...request('history'),
        actor: JSON.stringify(['org', 'tester', 'fixture']),
        history: true,
        historyOwner: 'a'.repeat(64),
      }),
    )
    expect(selected).not.toHaveProperty('history')
    expect(await verify(selected)).toBe('1')
    expect(JSON.parse(await send(history, { accepted: true }))).toEqual({ live: true })
    expect(access.snapshot()).not.toHaveProperty('history')
    const inflight = connect()
    const pendingChoice = JSON.parse(await send(inflight, request('inflight')))
    access.revoke(access.snapshot().grants[1].id)
    await expect.poll(() => history.destroyed).toBe(true)
    expect(await verify(pendingChoice)).toBe('1')
    expect(JSON.parse(await send(inflight, { accepted: true }))).toEqual({ live: true })
    const deletedChat = createHash('sha256')
      .update(JSON.stringify([historyOwner, 'inflight']))
      .digest('hex')
    expect(await send(connect(), { token, deletedChat })).toBe('1')
    await expect.poll(() => inflight.destroyed).toBe(true)
    expect(access.snapshot().grants).toHaveLength(1)
    const stopped = connect()
    const discovery = request('stopped')
    const catalog = JSON.parse(discovery.offer)
    catalog.apps[0].running = false
    discovery.offer = JSON.stringify(catalog)
    const selection = JSON.parse(await send(stopped, discovery))
    expect(selection.launch).toBe(false)
    expect(await verify(selection)).toBe('1')
    access.revoke(access.snapshot().grants[0].id)
    expect(await status()).toEqual({ decisionId, committed: false })
    expect(JSON.parse(await send(stopped, { accepted: true }))).toEqual({ live: true })
    choice = 'once'
    const operation = 'e'.repeat(64)
    const intent = JSON.parse(await send(stopped, { reason: 'launch', operation }))
    expect(intent).toMatchObject({ launch: true, operation })
    visible = false
    expect(await verify(intent)).toBe('')
    visible = true
    expect(await verify(intent)).toBe('')
    stopped.destroy()
    choice = 'session'
    const stale = connect()
    const pending = JSON.parse(await send(stale, request('two')))
    visible = false
    expect(await verify(pending)).toBe('')
    visible = true
    expect(await verify(pending)).toBe('')
    const noAck = connect()
    await send(noAck, request('three'))
    expect(await send(noAck, { accepted: true })).toBe('')
    choice = 'cancel'
    expect(JSON.parse(await send(connect(), request('other')))).toEqual({ error: 'ACCESS_CANCELLED' })
  },
)

it('shares only pending app consent and verifies each surviving challenge before use', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-grant-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const cards: {
    session: string
    allowedTerms: string[]
    signal: AbortSignal
    answer: (term: string) => void
  }[] = []
  const access = computerAccess(
    dir,
    () => {},
    (card: { session: string; allowedTerms: string[] }, signal: AbortSignal) =>
      new Promise((resolve) => {
        cards.push({ ...card, signal, answer: (term) => resolve({ term }) })
        signal.addEventListener('abort', () => resolve(null), { once: true })
      }),
    () => true,
  )
  function cardAt(index: number) {
    const card = cards.at(index)
    if (!card) throw Error('Missing consent card')
    return card
  }
  let n = 0
  const begin = (session: string, signal = new AbortController().signal, expiresAt?: number) =>
    access.authorize(
      {
        session,
        expiresAt,
        actor: principal,
        historyOwner,
        query: 'Editor',
        offer: JSON.stringify({
          protocol: 4,
          candidate: 'ref-1',
          challenge: (++n).toString().padStart(64, '0'),
          apps: [
            { name: 'Editor', bundle: 'org.editor', strong: true, running: true, identity: 'a'.repeat(64) },
          ],
        }),
      },
      signal,
    )
  const first = new AbortController()
  const leaving = begin('one', first.signal)
  const staying = begin('one')
  const another = begin('one')
  expect(cards).toHaveLength(1)
  expect(cardAt(0).allowedTerms).toEqual(['cancel', 'session', 'persistent'])
  first.abort()
  await expect(leaving).rejects.toThrow()
  expect(cardAt(0).signal.aborted).toBe(false)
  cardAt(0).answer('session')
  const [a, b] = await Promise.all([staying, another])
  expect(a.signature).not.toEqual(b.signature)
  expect(access.snapshot().grants).toEqual([])
  a.commit()
  b.commit()
  expect(access.snapshot().grants).toHaveLength(1)
  const cancelled = new AbortController()
  const abandoned = begin('two', cancelled.signal)
  cancelled.abort()
  await expect(abandoned).rejects.toThrow()
  expect(cardAt(1).signal.aborted).toBe(true)
  const declined = [begin('decline'), begin('decline')]
  expect(cards.filter((card) => card.session === 'decline')).toHaveLength(1)
  cardAt(-1).answer('cancel')
  expect(await Promise.all(declined)).toEqual([{ error: 'ACCESS_CANCELLED' }, { error: 'ACCESS_CANCELLED' }])
  expect(cardAt(-1).signal.aborted).toBe(true)
  expect(access.snapshot().grants).toHaveLength(1)
  const deadline = Date.now() + 50000
  const expired = begin('expires', undefined, deadline)
  const now = vi.spyOn(Date, 'now').mockReturnValue(deadline)
  try {
    cardAt(-1).answer('session')
    expect(await expired).toEqual({ error: 'APP_ACCESS_TIMED_OUT' })
    expect(cardAt(-1).signal.aborted).toBe(true)
    expect(access.snapshot().grants).toHaveLength(1)
  } finally {
    now.mockRestore()
  }
  const forged = begin('two')
  cardAt(-1).answer('once')
  await expect(forged).rejects.toThrow()
  const failing = begin('two')
  cardAt(-1).answer('persistent')
  const failed = await failing
  const blocked = join(dir, 'desktop-access-v4.bin')
  mkdirSync(blocked)
  expect(() => failed.commit()).toThrow()
  await expect(failed.confirm('pixels')).rejects.toThrow()
  rmSync(blocked, { recursive: true })
  expect(() => failed.commit()).toThrow()
  expect(access.snapshot().grants).toHaveLength(1)
  const left = begin('two')
  const right = begin('three')
  const waiting = cardAt(-1)
  expect(waiting.session).toBe('three')
  cardAt(-2).answer('persistent')
  const saved = await left
  saved.commit()
  const reuse = await right
  expect(waiting.signal.aborted).toBe(true)
  expect(reuse.grantRevision).toBe(saved.grantRevision)
  access.revoke(access.snapshot().grants.find((row: { term: string }) => row.term === 'persistent').id)
  expect(() => reuse.commit()).toThrow()
  expect(await a.confirm('pixels')).toBe(true)
  const revokeAtConfirmation = begin('expire')
  cardAt(-1).answer('session')
  const pending = await revokeAtConfirmation
  pending.commit()
  const reused = await begin('expire')
  access.revoke(access.snapshot().grants.at(-1).id)
  expect(() => reused.commit()).toThrow()
  const late = begin('four')
  const card = cardAt(-1)
  access.mode('step')
  access.mode('app')
  expect(card.signal.aborted).toBe(true)
  card.answer('persistent')
  await expect(late).rejects.toThrow()
  expect(access.snapshot().grants).toEqual([])
  const persist = begin('toggle')
  cardAt(-1).answer('persistent')
  const grant = await persist
  grant.commit()
  access.mode('step')
  access.mode('app')
  expect(access.snapshot().grants).toEqual([])
  expect(
    computerAccess(
      dir,
      () => {},
      () => null,
      () => true,
    ).snapshot().grants,
  ).toEqual([])
})

it.skipIf(process.platform !== 'darwin')(
  'matches Core decisions across preflight and native verification without restoring a lost lease',
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'agh-receipt-'))
    const deadline = Date.now() + 600000
    const call = {
      org: 'org',
      actor: 'owner',
      session: 'one',
      lane: 'main',
      toolUseId: 'tool',
      approvalDecisionId: 'core-1',
      approvalRevision: 4,
      approvalExpiresAt: deadline,
      name: 'computer_use',
      definitionFingerprint: 'fixture',
      policyHash: 'policy',
      generation: 'gen',
      imageInput: false,
    }
    const record = {
      name: 'Editor',
      bundle: 'org.editor',
      binding: 'b'.repeat(64),
      identity: 'c'.repeat(64),
      strong: true,
      running: true,
    }
    const candidate = { ...record, app: 'ref-1', expires: performance.now() + 120000 }
    const cards: object[] = []
    let advance: (() => void) | undefined
    let available = false
    let pending: ReturnType<typeof Promise.withResolvers<string>> | undefined
    const access = computerAccess(
      home,
      () => {},
      (card: { reason: string }) => {
        if (!available) throw Error('APP_APPROVAL_UNAVAILABLE')
        if (card.reason === 'resume') advance?.()
        cards.push(card)
        if (pending) return pending.promise.then((term) => ({ term }))
        return { term: card.reason === 'app' ? 'session' : 'once' }
      },
      () => true,
    )
    access.mode('step')
    const transport = computerTransport('darwin')
    let accepted = 0
    let queries = 0
    const stop = access.listen(() => true, {
      bind(accept: (client: Socket) => void, ready: () => void, failed: () => void) {
        return transport.bind(
          (client: Socket) => {
            // Drop the live acknowledgement after Helper verification has succeeded.
            client.on('data', (chunk) => {
              const msg = JSON.parse(String(chunk))
              if (msg.receipt) queries++
              if (msg.accepted) {
                accepted++
                client.destroy()
              }
            })
            accept(client)
          },
          ready,
          failed,
        )
      },
    })
    onTestFinished(() => {
      stop()
      rmSync(home, { recursive: true, force: true })
    })
    await expect.poll(() => existsSync(join(home, 'desktop-access.json'))).toBe(true)
    const bridge = (approvalExpiresAt: number) => {
      const route = macApproval(
        home,
        { ...call, approvalExpiresAt },
        record.bundle,
        'integrity',
        () => {},
        'local-dev',
        candidate,
        true,
      )
      if (!route) throw Error('Missing Desktop')
      return route
    }
    const signal = AbortSignal.timeout(5000)
    const report = vi.fn(async () => {})
    await expect(bridge(Date.now() - 1).preflight(signal, report)).rejects.toThrow('APP_ACCESS_TIMED_OUT')
    await expect(bridge(deadline).preflight(signal, report)).rejects.toThrow()
    expect(report).not.toHaveBeenCalled()
    expect(cards).toEqual([])
    available = true
    pending = Promise.withResolvers<string>()
    const peers = [bridge(deadline), bridge(deadline)]
    const reports = peers.map(() => vi.fn(async () => {}))
    const denied = Promise.allSettled(peers.map((peer, i) => peer.preflight(signal, reports[i])))
    await expect.poll(() => reports.map((fn) => fn.mock.calls.length)).toEqual([1, 1])
    expect(cards).toHaveLength(1)
    pending.resolve('cancel')
    expect(await denied).toMatchObject(
      peers.map(() => ({ status: 'rejected', reason: { message: 'ACCESS_CANCELLED' } })),
    )
    expect(reports.map((fn) => fn.mock.calls.length)).toEqual([1, 1])
    pending = undefined
    cards.length = 0
    const expired = bridge(deadline)
    const timer = vi.spyOn(Date, 'now')
    const [waiting, helper] = duplexPair()
    try {
      await expired.preflight(signal)
      const selected = once(helper, 'data', { signal })
      const stale = expired.approve(waiting, signal)
      await selected
      advance = () => {
        timer.mockReturnValue(deadline)
      }
      helper.write(
        JSON.stringify({
          protocol: 4,
          candidate: candidate.app,
          apps: [record],
          challenge: 'e'.repeat(64),
          resume: true,
        }) + '\n',
      )
      await expect(stale).rejects.toThrow('APP_ACCESS_TIMED_OUT')
      expect(access.snapshot().grants).toEqual([])
      expect(cards).toMatchObject([{ reason: 'app' }, { reason: 'resume', deadline }])
    } finally {
      timer.mockRestore()
      expired.close()
      waiting.destroy()
      helper.destroy()
      advance = undefined
    }
    cards.length = 0
    const host = bridge(deadline)
    onTestFinished(() => host.close())
    await host.preflight(signal, report)
    expect(report).toHaveBeenCalledTimes(1)
    const joined = bridge(deadline)
    await joined.preflight(signal, report)
    joined.close()
    expect(report).toHaveBeenCalledTimes(1)
    expect(cards).toMatchObject([{ id: 'core-1', revision: 4, deadline, reason: 'app', toolUseId: 'tool' }])
    const [pipe, peer] = duplexPair()
    onTestFinished(() => {
      pipe.destroy()
      peer.destroy()
    })
    const selecting = once(peer, 'data', { signal })
    const pairing = host.approve(pipe, signal)
    await selecting
    const response = once(peer, 'data', { signal })
    peer.write(
      JSON.stringify({
        protocol: 4,
        candidate: candidate.app,
        apps: [record],
        challenge: 'f'.repeat(64),
        resume: true,
      }) + '\n',
    )
    const ready = await pairing
    const selection = JSON.parse(String((await response)[0]))
    expect(selection).not.toHaveProperty('approvalDecisionId')
    expect(selection).not.toHaveProperty('approvalRevision')
    expect(cards).toMatchObject([{ reason: 'app' }, { reason: 'resume', deadline }])
    const verify = createConnection(selection.socket)
    const ack = once(verify, 'data', { signal })
    verify.end(
      JSON.stringify({ verify: createHash('sha256').update(selection.signature, 'base64').digest('hex') }) +
        '\n',
    )
    expect(String((await ack)[0])).toBe('1')
    await expect(ready()).rejects.toMatchObject({
      message: 'PAIRING_INCOMPLETE',
      cause: { committed: true, grantRevision: selection.grantRevision },
    })
    expect(accepted).toBe(1)
    expect(queries).toBe(1)
    expect(host.current()).toBe(false)
    await expect(ready()).rejects.toThrow('PAIRING_INCOMPLETE')
    expect(accepted).toBe(1)
    expect(queries).toBe(1)
    expect(access.snapshot().grants).toHaveLength(1)
    expect(cards).toHaveLength(2)
    expect(await host.receipt(signal)).toEqual({ committed: true, grantRevision: selection.grantRevision })
    const cached = bridge(deadline)
    await cached.preflight(signal, report)
    cached.close()
    expect(report).toHaveBeenCalledTimes(1)
    expect(cards).toHaveLength(2)
    access.revoke(access.snapshot().grants[0].id)
    expect(await host.receipt(signal)).toEqual({ committed: false })
    expect(host.current()).toBe(false)
  },
)

it('orders preflight waiting before a coalesced reply and rejects invalid progress', async () => {
  const signal = AbortSignal.timeout(3000)
  const waiting = '{"waiting":true}\n'
  const granted = JSON.stringify({ decisionId: 'f'.repeat(64) }) + '\n'
  function prepare(frames: string[], report?: () => Promise<void>) {
    const [host, desktop] = duplexPair()
    const bridge = desktopApproval(
      { org: 'org', actor: 'actor', session: 'one' },
      'Editor',
      'integrity',
      () => {},
      {
        mode: 'app',
        endpoint: { kind: 'memory', address: 'test' },
        token: 'test',
        candidate: {
          name: 'Editor',
          bundle: 'org.editor',
          identity: 'a'.repeat(64),
          binding: 'b'.repeat(64),
          app: 'ref',
          running: true,
          strong: true,
          expires: performance.now() + 60000,
        },
        connect: () => host,
        nativeAddress: () => ({}),
      },
    )
    onTestFinished(() => {
      bridge.close()
      desktop.destroy()
    })
    desktop.once('data', () => {
      for (const frame of frames) desktop.write(frame)
    })
    return bridge.preflight(signal, report)
  }
  const events: string[] = []
  const gate = Promise.withResolvers<void>()
  const result = prepare([waiting + granted], async () => {
    events.push('waiting')
    await gate.promise
    events.push('reported')
  }).then(() => events.push('approved'))
  await new Promise((resolve) => setImmediate(resolve))
  expect(events).toEqual(['waiting'])
  gate.resolve()
  await result
  expect(events).toEqual(['waiting', 'reported', 'approved'])
  await prepare([waiting.slice(0, 5), waiting.slice(5) + granted.slice(0, 8), granted.slice(8)])
  await expect(prepare([waiting + '{"error":"ACCESS_CANCELLED"}\n'])).rejects.toThrow('ACCESS_CANCELLED')
  await expect(prepare([waiting + waiting + granted])).rejects.toThrow('PAIRING_INCOMPLETE')
  await expect(prepare([granted.replace('{', '{"waiting":true,')])).rejects.toThrow('PAIRING_INCOMPLETE')
  await expect(
    prepare([waiting + granted], async () => {
      throw Error('report failed')
    }),
  ).rejects.toThrow('report failed')
})
