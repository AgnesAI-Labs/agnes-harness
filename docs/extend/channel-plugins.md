# Write an IM channel plugin

English | [简体中文](channel-plugins.zh-CN.md)

[Full integration manual](channel-bridge-integration.md) · Examples, media, binding and acceptance.

The backend supplies one shared channel bridge. Each platform is an independently installed
plugin; installing Harness alone does not connect to any IM account.

Import the public adapter types, `channelKind` and `CHANNEL_CONFIG_SCHEMA` from
`@agnes/plugin-runtime/channel-contract`. Declare that module as a Host-provided external so
its kind token is shared with the Host. Extension API 5.11.0 adds the optional
`ctx.profileRuntime.registerChannel(provider, { instances: [] })` author entry.

The provider has `id`, `version`, a validated protocol `ChannelManifest`, and `create({ config })`
returning a `ChannelAdapter`. The adapter implements platform protocols and presentation only;
it must implement cancellation and release its connections in `disconnect`. Its manifest and
capability ceiling are captured at registration, and the bridge refuses a different adapter.

Declare `inject: ['profileRuntime', 'services', 'providers']`, `store: true`, the reviewed network
ceiling, explicit `secrets` grants (exact references or `secret://namespace/*`),
`managedServices` with id `channel`, scope `profile`, an in-process artifact and bounded
start/stop deadlines, and the services returned by
`managedServiceCapabilities('channel', CHANNEL_CONFIG_SCHEMA)`. Registering the provider alone
in the catalog does not create a live connection; use `registerChannel` for the owned lifecycle.
Embedder Hosts without a daemon channel bridge reject registration.

Each instance requires a unique `id`, `credentialRefs`, `allowFrom` and `requireMention`. The `workspace` and `agent` fields are usually optional. For `unboundPolicy: "auto-create"` supply a nonempty `allowFrom`, an absolute workspace path and an agent reference (`default` for the general assistant).
Map credential names to `secret://` references in `credentialRefs`.
Only credentials declared by the platform manifest can be resolved. Keep adapter `config`
non-sensitive: secrets belong in the credential reference mapping. Package configuration is the
initial value; a native `channel.configure` override takes precedence until changed through the
same managed configuration service. The standard plugin settings UI and `agh plugins config`
commands can supply the initial value.

One plugin can run several instances, each with its own platform app. A bundled app with channel
access can claim one instance whole: that instance's group and direct messages then
go only to the bundled app, never to session bindings or [pairings](channel-targets.md), until it
stops. An instance already bound to a session or paired cannot be claimed, so give the bundled app
an instance of its own; the other instances are not affected.

After the package is stopped and removal is committed, uninstall clears its channel configuration
overrides, observed targets and bindings in this profile. Reinstallation uses the package's initial
configuration (an empty instance list for DingTalk). Disable, update and restart preserve this state;
credentials and unrelated plugin data are retained. Channel routing uses the enabled profile services with the original session identity, workspace checks and journals.

To unbind a robot, choose **Unbind bot** on its connection card in **Plugins → Channels**.
Confirm the request, complete native approval, and continue the same operation. Unbinding stops
forwarding for that robot and removes its routing configuration. Conversation history and saved
credentials remain available. The backend checks the reviewed configuration, binding version and
session access. A connection with a failed runtime can be removed once its persisted status and
shutdown have been confirmed.

Archiving a channel conversation prompts for confirmation and unbinds its dedicated robot.
Restoring the conversation keeps its history and places it under **Temporary chats**.

The backend owns session namespaces, agent launch admission, SDK discovery/journals, durable
outbound references, queue/reconnect supervision, identity/approval forwarding and shutdown.
It stops intake on retirement and refuses post-retirement adapter calls. An uncertain teardown
fails shutdown confirmation and uses native managed-resource recovery; never blindly restart
an unknown external operation.

Use fake gateways for lifecycle and refusal tests, then verify each platform with a real account.
See [architecture and compatibility](../develop/channel-plugins.md).

**Plugins → Channels** displays available providers, existing bot connections and their status.
A provider with verified QR bot binding can create a new conversation in the managed Chats workspace.
After authorizing the robot, choose **Enter conversation** on its card. When the same bot and user
are verified through reauthorization, the original conversation remains accessible.

Bound sessions mirror new AGH user text, labeled as an AGH user message, alongside assistant replies through the same durable outbound queue. Channel ingress uses a `channel:<sha256>` command correlation, preserved from the native inbox into `user/message.commandId` and the projected user node. All channel inputs are suppressed on outbound to prevent echoes. Correlation is presentation and deduplication metadata, never authorization. Only messages after the binding baseline are eligible; legacy user nodes without correlation are not backfilled. System inputs and reference material are omitted. User attachments produce an open-in-AGH notice rather than exporting their contents. Existing logs need no migration, and adapter interfaces and plugin permissions are unchanged.

## Channel icon

From Extension API 5.11.0, providers may set `manifest.icon` to a PNG/JPEG data URL, for example `icon: "data:image/png;base64,..."` (replace the ellipsis with standard padded base64). Embed your package artwork at build time and use the same manifest for the provider and adapter. Declare an API range of `^5.11.0` when using this field.

The complete string must not exceed 32768 characters. Harness checks image structure, a 24 KiB decoded budget and a 1048576 pixel budget; a square image up to 512 × 512 is recommended. SVG, remote URLs and filesystem paths are not accepted. The channel workbench uses this artwork. Missing, invalid or failed images fall back to the shared channel icon. Existing plugins without icons continue to work without migration or additional permissions.

Channel ingress must submit actual `file`/`image` content through the supported session API so native attachment admission persists and authorizes originals. A synthetic `attachment://hash` URI is not proof of storage. Use bounded downloads and surface partial failures without credentials or temporary URLs. Only definitive image-admission data/MIME/pixel refusals may degrade to ordinary file content with a stable, separate command correlation and explicit notice; uncertainty, authorization, storage and quota errors never trigger this retry. Audio/video originals are files, not a promise of model understanding.

From Extension API 5.11.0, channel manifests may provide `displayNames: { "en": "Example", "zh-CN": "示例" }`. Harness selects the current language, falling back to `displayName`, then `id`. Names must be 1–64 characters and not whitespace-only. Declare `^5.11.0` when using the field; channel and binding identities stay unchanged. See the [bridge integration guide](channel-bridge-integration.md).

From Extension API 5.12.0, the owner can pair one direct chat of any channel instance with a plugin's managed service; channel plugins need no change. The bridge routes the paired owner's text to the service instead of a session, and a chat cannot be bound to a session while it is paired. See [Channel chats for plugin services](channel-targets.md).

From Extension API 5.13.0, set `quotedMessageId` on a `MessageEvent` when the platform reports which message the user replied to or quoted; use the same id your `send` returns for that message. A paired service can send cards with buttons. Report a click as a `cardAction` whose `cardBizId` is the clicked message's id (or the `cardBizId` your `send` returned) and whose `value` is the button `id`. A channel that declares `capabilities.card: false` receives the card as numbered text.
