import { createHash, randomBytes } from 'node:crypto'
import { createConnection } from 'node:net'
import { duplexPair } from 'node:stream'
import { declareCapabilities } from '@agnes/cua'
import {
  acquireWindowsDevice,
  createProvider,
  readCatalog,
  windowsDevelopmentDial,
  windowsExecutionCapabilities,
  windowsTarget,
} from '@agnes/cua-windows'
import type { WindowsPayload } from '@agnes/cua-windows/install'
import { validateCatalogQuery } from '../../runtime/catalog.js'
import { desktopFeedback } from '../../runtime/feedback.js'
import type { HandoffViewer } from '../../runtime/handoff-control.js'
import type { DesktopDevice, SessionScope } from '../../runtime/platform.js'
import { windowsApproval } from './approval.js'

const diagnostics = declareCapabilities({
  capabilitySet: 'diagnostics-v1',
  methods: ['getActionSchema'],
  keyboard: [],
  features: [],
  directedScroll: false,
  appLevelAccessibility: false,
  systemInput: [],
})

function verifyDesktop(socket: string, signature: string, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const client = createConnection({ path: socket })
    const timer = setTimeout(() => fail(), 5000)
    timer.unref()
    let settled = false
    function fail() {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', fail)
      client.destroy()
      reject(Error('PAIRING_INCOMPLETE'))
    }
    signal.addEventListener('abort', fail, { once: true })
    client.once('error', fail)
    client.on('connect', () => {
      const digest = createHash('sha256').update(Buffer.from(signature, 'base64')).digest('hex')
      client.write(JSON.stringify({ verify: digest }) + '\n')
    })
    client.on('data', (chunk: Buffer) => {
      if (settled) return
      if (chunk.toString('utf8').trim() !== '1') return fail()
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', fail)
      client.end()
      resolve()
    })
    client.once('close', fail)
  })
}

async function approveSelection(
  approval: NonNullable<ReturnType<typeof windowsApproval>>,
  candidate: NonNullable<SessionScope['options']['candidate']>,
  signal: AbortSignal,
) {
  const [pluginPipe, helperPipe] = duplexPair()
  const cleanup = () => {
    pluginPipe.destroy()
    helperPipe.destroy()
  }
  signal.addEventListener('abort', cleanup, { once: true })
  pluginPipe.on('error', cleanup)
  helperPipe.on('error', cleanup)
  pluginPipe.once('close', cleanup)
  helperPipe.once('end', cleanup)
  const { app: _app, expires: _expires, pid: _pid, ...record } = candidate
  let resolveVerified!: () => void
  let rejectVerified!: (error: unknown) => void
  const verified = new Promise<void>((resolve, reject) => {
    resolveVerified = resolve
    rejectVerified = reject
  })
  let buffer = ''
  let offered = false
  helperPipe.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    while (true) {
      const end = buffer.indexOf('\n')
      if (end < 0) break
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
      if (!offered) {
        offered = true
        helperPipe.write(
          JSON.stringify({
            protocol: 4,
            candidate: candidate.app,
            challenge: randomBytes(32).toString('hex'),
            apps: [record],
          }) + '\n',
        )
        continue
      }
      try {
        const reply = JSON.parse(line) as { signature?: unknown }
        if (typeof reply.signature === 'string' && approval.desktopSocket)
          verifyDesktop(approval.desktopSocket, reply.signature, signal).then(resolveVerified, rejectVerified)
      } catch {
        rejectVerified(Error('PAIRING_INCOMPLETE'))
      }
    }
  })
  try {
    const commit = await approval.approve(pluginPipe, signal)
    const timer = setTimeout(() => rejectVerified(Error('PAIRING_INCOMPLETE')), 5000)
    timer.unref()
    await verified.finally(() => clearTimeout(timer))
    await commit()
  } catch (error) {
    cleanup()
    throw error
  }
}

export async function acquireWindowsPlatform(
  payload: WindowsPayload,
  home: string,
  _viewer: HandoffViewer | 'session' | undefined,
  scope: SessionScope,
  signal: AbortSignal,
): Promise<DesktopDevice> {
  const { id, op, profile, identity, options } = scope
  if (op.method === 'findApps') validateCatalogQuery(op.params.query)
  const { candidate, ensureRunning, catalog } = options
  const summary = op.method === 'getCapabilities'
  const query = candidate?.bundle ?? (op.method === 'findApps' ? (op.params.query ?? '') : '')
  const route = summary
    ? undefined
    : windowsApproval(home, id, query, identity.integrity, scope.stop, profile, candidate, ensureRunning)
  if (!summary && !route) throw Error('DESKTOP_UNAVAILABLE')

  const cleanups = new Set<() => void>()
  function dispose() {
    try {
      route?.close()
    } finally {
      for (const cleanup of cleanups) cleanup()
      cleanups.clear()
    }
  }
  try {
    const device = await acquireWindowsDevice(
      payload,
      { home, profile },
      signal,
      summary,
      route?.desktopSocket,
      !!catalog,
    )
    const { verified, inspect } = device
    const capabilities =
      verified.capabilitySet === windowsExecutionCapabilities.capabilitySet
        ? windowsExecutionCapabilities
        : diagnostics
    if (capabilities === diagnostics && (!summary || verified.capabilitySet !== diagnostics.capabilitySet))
      throw Error('DEVICE_UNAVAILABLE')
    const approval = candidate && route ? route : undefined
    return {
      target: windowsTarget(verified, { device: 'pc', desktop: 'seat' }),
      epoch: 'desktopControl' in verified ? verified.desktopControl.controlEpoch : 0,
      capabilities,
      approval,
      inspect() {
        const status = inspect()
        return {
          capabilities: capabilities === diagnostics ? diagnostics : status.capabilities,
          permissions: { accessibility: status.accessibility, screenRecording: status.screen },
          sessionLocked: status.locked,
          inputIsolated: status.inputIsolated,
          windows: { integrity: status.integrity, interactiveDesktop: status.interactiveDesktop },
          ready:
            capabilities !== diagnostics &&
            status.accessibility === true &&
            status.locked === false &&
            status.integrity === true &&
            status.interactiveDesktop === true,
        }
      },
      provider(authority, onExit) {
        if (!approval || !candidate) throw Error('PAIRING_REQUIRED')
        const install = { ...verified, ...authority }
        const dial = windowsDevelopmentDial(install, { kind: 'desktop', onExit })
        const approvedDial: NonNullable<Parameters<typeof createProvider>[0]> = async (
          spec,
          connectSignal,
        ) => {
          await approveSelection(approval, candidate, connectSignal)
          const connection = await dial(spec, connectSignal)
          cleanups.add(() => {
            void connection.dispose().catch(() => undefined)
          })
          return connection
        }
        return createProvider(approvedDial)
      },
      async catalog(request, abort) {
        if (!route || !catalog) throw Error('DESKTOP_UNAVAILABLE')
        return readCatalog(
          verified.app,
          route.desktopSocket ?? '',
          request.method,
          abort,
          request.method === 'findApps' ? request.params.query : undefined,
        )
      },
      feedback: (channel) => desktopFeedback(home, channel),
      history: () => ({
        current: () => undefined,
        async record() {},
        reserve() {},
        settle() {},
        close() {},
      }),
      handoffs: () => ({
        async loadHandoff() {
          throw Error('STALE_HANDOFF')
        },
        async advance() {
          throw Error('STALE_HANDOFF')
        },
        extend() {
          throw Error('STALE_HANDOFF')
        },
        resolver() {
          return async () => {
            throw Error('STALE_HANDOFF')
          }
        },
        async park() {
          throw Error('STALE_HANDOFF')
        },
        close() {},
      }),
      control() {
        return {
          viewer: undefined,
          async choose() {
            throw Error('STALE_HANDOFF')
          },
          async recheck() {
            throw Error('STALE_HANDOFF')
          },
          async requireView() {
            throw Error('STALE_HANDOFF')
          },
        }
      },
      release: dispose,
    }
  } catch (error) {
    dispose()
    throw error
  }
}
