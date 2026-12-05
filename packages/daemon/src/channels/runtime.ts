import {
  canRefreshChannelCredentials,
  channelBindingSnapshot,
  prepareChannelCredentialRotation,
  startChannelBridge,
} from '@agnes/channels/bridge'
import type { HostOptions } from '@agnes/host'
import { memoryJournal } from '@agnes/sdk'
import { backendClient } from '../worker/backend-client.js'
import { createRpcChannelArtifactReader } from './artifact-read.js'

/** The backend selects its own authenticated endpoint; plugin configuration cannot replace it. */
const runChannelRuntime: NonNullable<HostOptions['channelRuntime']> = (provider, init, context) => {
  const scope = {
    home: context.home,
    profile: context.profile,
    dataDir: context.dataDir,
    workspace: context.workspace,
  }
  const readArtifact = createRpcChannelArtifactReader(async (signal, work) => {
    const combined = AbortSignal.any([init.signal, signal])
    combined.throwIfAborted()
    init.assertCurrent()
    const client = backendClient({
      scope,
      stateDirectory: context.stateDirectory,
      clientId: `channel-artifacts:${context.owner}`,
      journal: memoryJournal(`channel-artifacts:${context.owner}`),
      signal: combined,
      assertCurrent: () => init.assertCurrent(),
      unavailable: 'Channel backend is unavailable',
    })
    try {
      await client.initialize()
      combined.throwIfAborted()
      init.assertCurrent()
      return await work(client)
    } finally {
      await client.close().catch(() => undefined)
    }
  }, provider.manifest.limits.maxAttachmentBytes)
  return startChannelBridge(provider, init, {
    ...context,
    ...(context.preSendUnavailable ? { preSendUnavailable: context.preSendUnavailable } : {}),
    readArtifact,
    createClient(_config, stateDirectory) {
      return backendClient({
        scope,
        stateDirectory,
        signal: init.signal,
        assertCurrent: () => init.assertCurrent(),
        unavailable: 'Channel backend is unavailable',
      })
    },
  })
}

export const daemonChannelRuntime: NonNullable<HostOptions['channelRuntime']> = Object.assign(
  runChannelRuntime,
  {
    snapshot: channelBindingSnapshot,
    canRefreshCredentials: canRefreshChannelCredentials,
    prepareCredentialRotation: prepareChannelCredentialRotation,
  },
)
