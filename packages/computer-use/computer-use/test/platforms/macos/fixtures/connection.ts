import type { Connection, LaunchSpec, StopResult } from '@agnes/cua-contract'
import { macCapabilities } from '@agnes/cua-macos'

export function activeMacPermissions() {
  return {
    accessibility: true,
    screen: true,
    locked: false,
    capabilities: macCapabilities,
    inputIsolated: false,
  }
}

// The dial owns the launch identity. The transport already owns the lease ID
// and connection ID, including intentionally replayed handoff identities.
export function mockMacConnection(
  spec: LaunchSpec,
  transport: Connection,
  connection: string,
  inspect: () => { accessibility: boolean; screen: boolean; locked: boolean } = activeMacPermissions,
): Connection {
  const lifetime = new AbortController()
  const isolation = new AbortController()
  const peer = Object.freeze({
    spec,
    connection,
    closed: lifetime.signal,
    inputIsolation: isolation.signal,
  })
  // Preserve the original cleanup receipt for the runtime to validate.
  async function trackCleanup(stop: Promise<StopResult>) {
    try {
      const result = await stop
      if (result.cleanup !== 'clear' || !Array.isArray(result.inFlight) || result.inFlight.length)
        isolation.abort()
      return result
    } catch (error) {
      isolation.abort()
      throw error
    }
  }
  let previous: string | undefined
  let capabilityRevision = 0
  return {
    ...transport,
    peer,
    interrupt: (...args) => trackCleanup(transport.interrupt(...args)),
    close: (...args) => trackCleanup(transport.close(...args)),
    device: {
      capabilities: macCapabilities,
      async inspect(signal) {
        signal.throwIfAborted()
        if (peer.closed.aborted) throw Error('CONTROL_LOST')
        const { accessibility, screen, locked } = inspect()
        const inputIsolated = peer.inputIsolation.aborted
        const key = JSON.stringify([accessibility, screen, locked, inputIsolated])
        if (key !== previous) {
          previous = key
          capabilityRevision++
        }
        return {
          kind: 'execution',
          spec: peer.spec,
          connection: peer.connection,
          capabilityRevision,
          capabilities: macCapabilities,
          permissions: { accessibility, screenRecording: screen },
          sessionLocked: locked,
          inputIsolated,
        }
      },
    },
    async dispose() {
      lifetime.abort()
      await transport.dispose()
    },
  }
}
