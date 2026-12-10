import type { ChannelManifest, JsonValue } from '@agnes/protocol'
import { validateChannelManifest } from '@agnes/protocol'
import type {
  ChannelAdapter,
  ChannelAdapterLog,
  ChannelAuthAccountMeta,
  ChannelAuthFirstMessage,
  ChannelAuthFlow,
  ChannelAuthMode,
  ChannelAuthPublicStep,
  ChannelAuthStartInput,
  ChannelAuthStep,
  ChannelCheckpointPort,
  ChannelInteractiveAuthMode,
  ChannelTransportState,
  ChannelTransportStateUpdate,
} from './channel-contract.js'
import { defineKind, type ProviderIdentity } from './provider-kind.js'

export type {
  ChannelAdapterLog,
  ChannelAuthAccountMeta,
  ChannelAuthFirstMessage,
  ChannelAuthFlow,
  ChannelAuthMode,
  ChannelAuthPublicStep,
  ChannelAuthStartInput,
  ChannelAuthStep,
  ChannelCheckpointPort,
  ChannelInteractiveAuthMode,
  ChannelTransportState,
  ChannelTransportStateUpdate,
}

/** Platform implementation; the backend owns credentials, routing and runners. */
export interface ChannelProvider extends ProviderIdentity {
  readonly manifest: ChannelManifest
  /** Non-sensitive adapter options rendered by the shared channel settings page. */
  readonly configSchema?: import('./services.js').ServiceDef['inputSchema']
  create(input: { config: JsonValue }): Promise<ChannelAdapter> | ChannelAdapter
  /** Optional Host-driven interactive authentication flow (QR or device-code). */
  startAuth?(input: ChannelAuthStartInput): Promise<ChannelAuthFlow>
  /** Stable, opaque identity of the account and its single direct chat, derived from resolved credentials. */
  credentialAccountKey?(credentials: Record<string, string>): string | undefined
}
export const channelKind = defineKind<ChannelProvider>({
  kind: 'channel',
  scope: 'generation',
  validate(provider) {
    const result = validateChannelManifest(provider.manifest)
    if (
      !result.ok ||
      provider.manifest.id !== provider.id ||
      typeof provider.create !== 'function' ||
      (provider.startAuth !== undefined && typeof provider.startAuth !== 'function')
    )
      throw new TypeError('Invalid channel provider')
    const m = provider.manifest
    const declaredCredentialKeys = new Set([...m.credentials.required, ...m.credentials.optional])
    if (
      !m.connection.modes.includes(m.connection.default) ||
      m.credentials.required.some((key) => m.credentials.optional.includes(key)) ||
      (m.events.supported.includes('cardAction') && !m.capabilities.card) ||
      (m.auth !== undefined &&
        (!m.auth.modes.includes(m.auth.default) ||
          m.auth.credentialKeys.some((key) => !declaredCredentialKeys.has(key)) ||
          (m.auth.sessionBinding === true &&
            (!m.auth.modes.includes('qr') ||
              typeof provider.startAuth !== 'function' ||
              typeof provider.credentialAccountKey !== 'function'))))
    )
      throw new TypeError('Invalid channel manifest relationships')
  },
  capabilities: (provider) =>
    Object.entries(provider.manifest.capabilities)
      .filter(([, value]) => value === true)
      .map(([key]) => key),
})
export type ChannelAttachmentMode = 'sync' | 'notify-approve' | 'context-only'
export type ChannelAttachmentVerbosity = 'concise' | 'verbose'
export type ChannelAttachmentCapabilities = {
  readHistory?: boolean
  postMessage?: boolean
}
export type ChannelSessionAttachment = {
  instanceId: string
  instanceLabel?: string
  targetId: string
  chatId: string
  chatLabel: string
  chatType?: 'dm' | 'group'
  accountId?: string
  threadId?: string
  mode: ChannelAttachmentMode
  capabilities: { readHistory: boolean; postMessage: boolean }
  adapterCapabilities: import('./channel-contract.js').ChannelCapabilities
  connected(): boolean
  reads(): Partial<
    Pick<
      import('./channel-contract.js').ChannelAdapter,
      'fetchMessages' | 'listThread' | 'listHistory' | 'listMembers'
    >
  >
  post(text: string, deliveryKey: string): Promise<import('./channel-contract.js').MessageRef>
}
export type ChannelUnboundPolicy = 'guide' | 'auto-create' | 'silent'

export interface ChannelInstance {
  id: string
  label?: string
  mode?: 'shared' | 'dedicated'
  allowedWorkspaces?: string[]
  unboundPolicy?: ChannelUnboundPolicy
  workspace?: string
  /** `default` selects the general assistant; otherwise an explicit package#bundle reference.
   * Binding an existing session always preserves that session's agent. */
  agent?: string
  credentialRefs: Record<string, string>
  allowFrom: string[]
  requireMention: boolean
  config?: JsonValue
}
export interface ChannelConfiguration {
  instances: ChannelInstance[]
}
export interface ChannelRuntime {
  status(): Record<string, JsonValue> & { reconfiguring?: boolean }
  session?(session: { id: string; workspace: string }): Promise<JsonValue>
  binding?(
    action: 'bind' | 'unbind' | 'update',
    input: {
      instanceId: string
      targetId?: string
      mode?: ChannelAttachmentMode
      verbosity?: ChannelAttachmentVerbosity
      capabilities?: ChannelAttachmentCapabilities
      expectedVersion: number
      /** The trusted bot connection flow requires a live routing lane before completing. */
      requireReady?: true
      /** Authenticated initial input from the Host's new bot binding operation. */
      firstMessage?: ChannelAuthFirstMessage
    },
    session: { id: string; workspace: string },
  ): Promise<JsonValue>
  reconfigure?(next: ChannelConfiguration): Promise<void>
  startAuth?(input: ChannelAuthStartInput): Promise<ChannelAuthFlow>
  verifiedDirectTarget?(
    instanceId: string,
    accountId: string,
    session: { id: string; workspace: string },
  ): Promise<{ targetId: string; version: number; state: 'available' | 'bound' | 'conflict' } | undefined>
  verifiedDirectBinding?(
    instanceId: string,
    targetId: string,
    session: { id: string; workspace: string },
  ): Promise<boolean>
  sessionAttachments?(sessionId: string): readonly ChannelSessionAttachment[]
}

/** Current-session binding uses the normal session effect journal and backend session identity. */
export function channelServiceCapabilities(): import('./services.js').ServiceCapability[] {
  const empty = { type: 'object', properties: {}, additionalProperties: false } as const
  return ['session', 'bind', 'unbind'].map((method) => ({
    name: `channel.${method}`,
    scope: 'session' as const,
    inputSchema:
      method === 'session'
        ? empty
        : {
            type: 'object' as const,
            additionalProperties: false,
            properties: {
              instanceId: { type: 'string', maxLength: 48 },
              targetId: { type: 'string', pattern: '^[a-f0-9]{32}$' },
              expectedVersion: { type: 'integer', minimum: 0 },
              ...(method === 'bind'
                ? {
                    mode: { type: 'string', enum: ['sync', 'notify-approve', 'context-only'] },
                    verbosity: { type: 'string', enum: ['concise', 'verbose'] },
                  }
                : {}),
            },
            required:
              method === 'bind'
                ? ['instanceId', 'targetId', 'expectedVersion']
                : ['instanceId', 'expectedVersion'],
          },
    outputSchema: {},
    timeoutMs: 30000,
    maxResultBytes: 524288,
    ...(method === 'session'
      ? { kind: 'query' as const }
      : {
          kind: 'effect' as const,
          effectPolicy: {
            isDestructive: true,
            isOpenWorld: true,
            replay: 'idempotent' as const,
            requiresApproval: 'never' as const,
            approvalScopes: [],
          },
        }),
  }))
}

/** Secret values are never accepted in the credential mapping. */
export const CHANNEL_CONFIG_SCHEMA: import('./services.js').ServiceDef['inputSchema'] = {
  type: 'object',
  additionalProperties: false,
  required: ['instances'],
  properties: {
    instances: {
      type: 'array',
      maxItems: 32,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'credentialRefs', 'allowFrom', 'requireMention'],
        properties: {
          id: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,47}$' },
          label: { type: 'string', maxLength: 128 },
          mode: { type: 'string', enum: ['shared', 'dedicated'] },
          allowedWorkspaces: {
            type: 'array',
            maxItems: 64,
            items: { type: 'string', minLength: 1, maxLength: 4096 },
          },
          unboundPolicy: { type: 'string', enum: ['guide', 'auto-create', 'silent'] },
          workspace: { type: 'string', minLength: 1, maxLength: 4096 },
          agent: { type: 'string', minLength: 1, maxLength: 512, pattern: '^[a-zA-Z0-9@_./#-]+$' },
          credentialRefs: {
            type: 'object',
            maxProperties: 32,
            additionalProperties: {
              type: 'string',
              pattern: '^secret://[a-z0-9-]+/[a-z0-9._-]+$',
              maxLength: 256,
            },
          },
          allowFrom: {
            type: 'array',
            maxItems: 1024,
            items: { type: 'string', minLength: 1, maxLength: 256 },
          },
          requireMention: { type: 'boolean' },
          config: { type: 'object', additionalProperties: true },
        },
      },
    },
  },
}
