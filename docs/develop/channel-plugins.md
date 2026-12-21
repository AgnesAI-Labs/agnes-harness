# Channel plugins

English | [简体中文](channel-plugins.zh-CN.md)

The channel bridge is owned by the backend. An installed plugin supplies one platform adapter
through the public `@agnes/plugin-runtime/channel-contract` contract. It does not copy the runner,
discover the daemon, or read credential files. No vendor adapter is bundled with Harness.

The bridge reuses the existing channel runner and the daemon's current-profile managed resources.
`profileRuntime.registerChannel` registers a `channelKind` provider and a managed resource named
`channel`. Its ordinary profile services (`channel.configuration`, `channel.configure`,
`channel.status`, `channel.check`, `channel.retry`, `channel.reconcile`) retain native effect
admission, package trust, activation checks and shutdown confirmation. The daemon composes the
bridge factory; embedders without that factory refuse channel registration.

Configuration contains an `instances` array. Every instance has a unique id, an absolute workspace,
an agent reference and credential references. Credentials must be `secret://` references, resolved
by the backend only when starting the instance and only within the plugin's reviewed `secrets`
grants. The credential mapping never accepts raw secrets; adapter options must remain non-sensitive.
Each instance owns its SDK journal and outbound references. The instance id namespaces session
keys so two installations of the same IM do not share conversations. Existing session authorization,
participant binding and approval replay checks remain in the runner and daemon.

This adds an optional author API in Extension API 5.11.0. Existing plugins and the generic runner
remain compatible. Legacy external DingTalk YAML files are not automatically imported: operators
create AGH credentials and configure the corresponding references. No migration deletes old data.

The first implementation uses the existing daemon-owned profile resource lifecycle rather than
introducing another supervisor or system service. A future process-isolated implementation may
replace this implementation behind the same channel contract. The stateless adapter factory is
generation-scoped, allowing plugin enable/disable and upgrades without restarting the daemon;
its running instances remain current-profile managed resources, never session-owned resources.

Profile activation publication lives in `assemble/profile-publication.ts`; extracting this existing
owner operation keeps the runtime-target assembler within its stage budget. The architecture
guard records the exact moved `RuntimeTarget` references rather than relaxing any size ceiling.

Extension API 5.11.0 adds channel configuration and management services. Configuration uses native
`channel.configure` approval and provider `configSchema` describes non-sensitive options.
Packages must declare `channelServiceCapabilities()` for Host-owned session query/bind/unbind services.
Only authenticated, observed chat targets in the session's canonical workspace can be bound.
Unbound chats do not create sessions. Binding exports only projection nodes after its watermark.
On restart, an active binding resumes when its workspace is allowed and its confirmed chat or thread
target still matches its stored account and route. Provisional or unconfirmed targets require fresh
confirmation. Each instance has at most one target per session and one session per target.
Unbind pauses and drains forwarding. Incomplete transitions remain pending across restart.
Native approvals remain in AGH rather than replaying existing
approvals into the external chat. Other platform plugins reuse the same interface and bridge.

Archiving a session waits for admitted channel binding changes before detaching. An archived session
can still list or remove its bindings. Restore the session before adding or updating a binding.

Providers with one verified direct chat per account can declare `auth.sessionBinding` with a QR
auth flow and implement `credentialAccountKey` to identify existing connections. After native
approval for the originating session, the Host uses the QR result to create a workspace-scoped
shared connection or reuse a verified existing one. The adapter returns its confirmed direct chat
from `listChats`, with the raw chat ID for sending and an optional `routeId` matching inbound
routing. The bridge puts an exclusive binding on that route at the existing session watermark.

For workbench bot binding, the Host verifies a direct route before the daemon admits an empty
conversation in the managed Chats workspace. The Host activates the exclusive route before
returning the session ID. A provider can include an identity-verified private message in
`ChannelAuthStep.completed.firstMessage`. The Host checks the raw chat ID against the verified
route and stores the message with the active binding until its session command is acknowledged.
The field stays inside the Host and uses the existing 64 KiB metadata entry limit. After Feishu
confirms the published bot and its owner, a scoped QR flow can invoke `beginPrivateMessageWait`
to start one five-minute private-message window. The callback returns the Host deadline as an epoch
timestamp in milliseconds. Reauthorizing a connection rechecks the original owner, route and
conversation. The same identity keeps the same conversation.

The same-origin Web relay accepts catalog reads, connection overview, QR bot binding,
reauthorization and approved removal. The backend checks ownership, workspace, native receipts
and binding versions. The overview projects only readable conversation links and connection
status. Removing an instance prunes routing metadata while retaining conversation history.

Bound sessions mirror new AGH user text, labeled as an AGH user message, alongside assistant replies through the same durable outbound queue. Channel ingress uses a `channel:<sha256>` command correlation, preserved from the native inbox into `user/message.commandId` and the projected user node. All channel inputs are suppressed on outbound to prevent echoes. Correlation is presentation and deduplication metadata, never authorization. Only messages after the binding baseline are eligible; legacy user nodes without correlation are not backfilled. System inputs and reference material are omitted. User attachments produce an open-in-AGH notice rather than exporting their contents. Existing logs need no migration, and adapter interfaces and plugin permissions are unchanged.

Pending approval requests can be shown on the channel. Decisions and expiry update the original approval card when the adapter supports editing. The plan text already sent stays in place. Approval outcomes remain in the session history. Clicking a closed card with a matching delivery record can receive a generic reply on the original card. The reply does not include the decision outcome.

Await `ConnectOptions.onEvent(event)` before acknowledging a session message to its source or moving a read checkpoint. The bridge resolves after durable inbox admission or an intentional routing discard. On rejection, leave the event eligible for redelivery and reuse its event and message IDs. The bridge retains a receipt for managed instances, and the native command journal recognizes a retry even if the session's busy state has changed. Adapters that ignore the callback result retain their original acknowledgement timing.

Ordinary inbound events for one route are processed in received order. A channel steer brings earlier pending channel follow-ups in the same session to its checkpoint in inbox order. At capacity, authorized messages can receive a retry notice in reply to the original message through the rate-limited outbound path. Each event can receive at most one notice and the route must still allow replies at delivery. The Feishu group-question path replies to a verified mention when its topic is busy or the question has expired.

When an adapter supports history or thread reads, merge overlapping pages by message ID. For `channel_read_history`, pass the returned `attachmentId`, `start` and `end` with `nextCursor` to keep the window fixed. If a single upstream page exceeds the result size, an explicit `truncated` result may have no continuation cursor. A narrower history window can be requested in that case.

Bound conversations also deliver files registered by the built-in `present`, `generate_image` and `generate_video` tools. The runner reads successful deliverable records after the binding baseline and hydrates the original bytes through the authenticated session artifact reader. Adapters that advertise attachments can send those bytes as native media or files. Attachment limits and the open-in-AGH fallback also apply to these files. Draft workspace paths, plain-text artifact URIs and user uploads do not register an outbound deliverable.

Activated bindings also reconcile the authoritative projection every five seconds when live events are missed. Each route has at most one pending reconciliation; detach and shutdown cancel its timer. Reconciliation retains the binding baseline and durable delivery references, so delivered content is not replayed.

Channel retirement must confirm external cleanup before replacement. A failed or timed-out strict shutdown retains the failed instance and blocks automatic replacement and shutdown confirmation; inspect and reconcile the external connection before restarting its owner. Participant registration uses the resolved AGH session identity, including when a channel route binds an existing Web session.

Extension API 5.12.0 adds channel targets. A managed service that declares `channelTargets` receives `init.channels`; the Host-owned `ChannelTargets` store in `host-extensions/profile/channel-targets.ts` keeps pairings and the delivery ledger in the profile metadata namespace `host:channel-targets`, and each channel row reaches it through a bridge keyed by its package and row. The runner offers each inbound event to the bridge's target router before session routing; a pairing code or a paired chat stops there, after the runner's dedupe claim. Minting a code requires a person's approval: `core/channel-pairing` is a Host-owned decision owner in the profile decision journal, and `createChannelPairingApprovals` holds the single mint authorization function. The admin method `_agnes/v1/channels.pairing` lists targets, mints and revokes. Removing either package releases its pairings in `clearChannelState`.

Extension API 5.13.0 extends them. The router copies `MessageEvent.quotedMessageId` to the service's message event. A `cardAction` in a paired chat always stops at the router, so it never reaches the session approval or slot handlers. It reaches the service as an `action` event only when the clicker is the paired owner in the same chat and the bridge's delivery ledger shows the clicked message was sent by that pairing's service. A service send with `actions` becomes a `card` block; `Outbound.sendDirect` passes it through `degrade`, so a channel without cards receives numbered text. The bridge checks the composed card against `cardBytes` only when the adapter renders cards.

Later Extension API releases extend the channel contract as optional additions:

- **5.15.0**: adds native question forms via `ChannelSurfaceBlock` and `onSurfaceAction`, plus scoped child-session observation and message edits via `ManagedChannelTargets.watchSession` and `ManagedChannelTargets.update`.
- **5.22.0**: adds `Sender.kind` (`user` or `bot`), `ChannelCapabilities.read`, five optional cursor-paged `ChannelAdapter` read methods (`fetchMessages`, `listThread`, `listHistory`, `listChats`, `listMembers`), and `BundledAppGrant.channels` for release-whitelisted bundled packages.
- **5.26.0**: adds decoupled v2 `ChannelInstance` fields (`label`, `mode`, `allowedWorkspaces`, `unboundPolicy`, optional `workspace` and `agent`), first-class `provides: ['channel']`, declarative interactive authentication (`startAuth`), bounded per-instance `checkpoint` storage, real-time `onStateChange` transport reporting, outbound attachment bounds (`maxAttachmentBytes`, `allowedAttachmentMimes`), and the `channelConformance` testkit runner.
- **5.27.0**: adds `ChannelAdapter.renderPassiveReply` and `canSendPassiveReply` so providers can reply only to completed turns started by a single inbound direct-chat input.
