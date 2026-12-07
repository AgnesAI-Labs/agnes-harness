import type {
  ChannelConfiguration,
  ChannelProvider,
  ChannelRuntime,
  Logger,
  OwnedStore,
  ProfileManagedInit,
} from '@agnes/extension-api'
import type {
  ApprovalDecideParams,
  ChannelCredential,
  DecisionCommandReceipt,
  JsonValue,
  SessionBtwResult,
  UiActionParams,
  UiActionReceipt,
} from '@agnes/protocol'
import type { BundledAppChannelBridge } from './bundled-app-channels.js'
import type { ChannelTargetsBridge } from './channel-targets.js'

/** Backend composition only; never a plugin-supplied factory or transport address. */
export type ChannelRuntimeFactory = ((
  provider: ChannelProvider,
  init: ProfileManagedInit,
  context: {
    owner: string
    stateDirectory: string
    home: string
    profile: string
    dataDir: string
    workspace: string
    resolveSecret(ref: string): string
    log: Logger
    /** Host pairings of this channel row's chats to managed services. */
    targets?: ChannelTargetsBridge
    /** Bundled-app claims of this channel row's group chats, and its adapters for the app's reads. */
    subscriptions?: BundledAppChannelBridge
    interactions?: ChannelInteractionPort
    /** Host-owned constructor for strictly pre-send unavailable errors on session attachments. */
    preSendUnavailable?: (message: string) => Error
  },
) => Promise<ChannelRuntime>) & {
  /** Backend-only, read-only metadata recovery. Never starts or resumes a transport. */
  snapshot?(
    provider: ChannelProvider,
    config: ChannelConfiguration,
    store: OwnedStore,
    owner: string,
  ): JsonValue
  /** Checks persisted binding state before the Host refreshes a failed connection's credentials. */
  canRefreshCredentials?(
    instance: ChannelConfiguration['instances'][number],
    store: OwnedStore,
    owner: string,
  ): boolean
  /** Stages a same-identity rotation of an existing, explicitly scoped session binding. */
  prepareCredentialRotation?(
    store: OwnedStore,
    owner: string,
    previous: ChannelConfiguration['instances'][number],
    next: ChannelConfiguration['instances'][number],
    scope: { sessionId: string; workspace: string; accountId: string },
  ): boolean
}

/** Trusted registered-channel ingress. Never exposed to a managed service or public RPC caller. */
export interface ChannelInteractionPort {
  surface(params: UiActionParams, credential: ChannelCredential): Promise<UiActionReceipt>
  approval(params: ApprovalDecideParams, credential: ChannelCredential): Promise<DecisionCommandReceipt>
  groupQuestion?(
    params: { sessionId: string; question: string },
    credential: ChannelCredential,
    signal: AbortSignal,
  ): Promise<SessionBtwResult>
}
export type ChannelInteractionsFactory = (caller: {
  owner: string
  packageId: string
  integrity: string
  provider: string
}) => ChannelInteractionPort
