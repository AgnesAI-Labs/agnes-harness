# MCP: connect external tools

English | [简体中文](mcp.zh-CN.md)

<a id="mcp连接外部工具"></a>

[Documentation](../README.md) · [Security](security.md)

Connect an existing MCP tool service to AGH's task flow. This guide covers adding a service, reviewing its tool scope, connecting, and checking actual state after configuration changes.

## External plugin compatibility

AGH native plugins remain the primary ecosystem. Community imports reuse generic Skills and static MCP declarations; they do not emulate another harness runtime. AGH starts only the reviewed command or connects to the declared address. Provider-declared package launchers such as `npx` may download their own packages when started, subject to the existing MCP trust and sandbox settings.

AGH does not infer npm packages from repository metadata, install dependencies, build Git source or repair native artifacts. If the declared local script is absent, enable review explains the missing entry. Obtain the provider’s runnable distribution and configure its command in **Connections (MCP)**. Deeply customized plugins may remain unsupported. A launcher’s internal prerequisites can only be confirmed by actually connecting; a failed connection is reported per item and does not block other reviewed Skills. Enabling a Skill does not make an unavailable MCP dependency work.

Previously prepared installations retain their commands, integrity checks and uninstall cleanup. Old automatic-preparation requests are refused; no new preparation runs are created.

## Import from a community repository

The manual **Add plugin → Check source** form also supports external imports for Git, directories, archives and archive URLs. It first checks for an AGH native package. If the backend reports a missing manifest or AGH declaration, the same Skill/MCP review window opens; canceling returns to the source form. Network, permission and malformed-manifest failures remain errors on the form. Updating an installed native plugin keeps its existing update flow.

MCP connections are unchecked by default. Select the connections you want, then apply the selection to check a new frozen plan. AGH does not infer whether MCP is required. Only selected connections participate in credential, environment, conflict and connection-test checks; Skills can be installed without them. An empty installation cannot be submitted. Existing installed connections are not removed by this choice. SDK callers pass `mcpServers` during both check and commit; omission means no connections, and commit must match the checked selection.

An imported MCP package appears in **Plugins** with the same source badge, state, switch and action menu as other plugins. Its detail shows the pinned source, declared version and associated connections and selected Skills. The switch reviews and coordinates these capabilities: enable attempts MCP connections and then Skills; disable attempts Skills and then connections. A failure or ineligible capability is reported per item while other reviewed capabilities continue. Partial results remain visible after refresh or restart; check again to retry, without restarting capabilities already at the requested state. Trust requires explicit confirmation. Current revisions, permissions and runtime requirements are checked again before applying the reviewed plan. Missing capabilities are reported, edited capabilities are protected, and partial failures stay visible. Connections and Skills can still be managed independently. Existing MCP import receipts remain visible after an upgrade without reinstalling.

Runtime checks use the new service's execution environment, not a previous installation report. After changing Node, stop the old service and restart AGH using the intended Node executable; changing a terminal's Node does not replace the runtime of an already running service. The package row reports actual readiness separately from the desired switch state.

Use **Uninstall plugin** in that detail to remove the package's unchanged resources. Uninstall requires current install and remove permissions. It preserves edited resources, reports the conflicts, and continues removing unchanged resources. When a conflict remains, the uninstall record and managed files stay available for retry after the conflict is resolved. This record does not add native AGH runtime compatibility or automatic external package updates.

In **Plugins → Market**, open a community repository and choose **Check and install**. The background check recognizes static `mcpServers` declarations in `.mcp.json`, `mcp.json`, `.codex-plugin/mcp.json`, or `.claude-plugin/plugin.json`. It supports stdio, HTTP and SSE; conflicting declarations, unknown settings, shell commands and unsafe paths are refused. Index listing permits discovery only. This entry does not emulate another host's plugins.

Review every command or URL and its working directory. Bind authentication placeholders to existing `secret://provider/name` references; literal credential and environment values are refused. Optional Skills under `skills/`, `.agents/skills/` and `.claude/skills/` are listed separately. Choose the ones to install; existing Skills and connections are never overwritten. Imported Skills remain disabled. The source limit is 10,000 entries, 128 MiB and 32 directory levels; each Skill retains its own complete-bundle limits.

Adding connections does not start them. Explicitly selecting the connection test trusts the frozen definitions and starts their commands or contacts their services through the existing MCP runtime. A successful test leaves the connections disabled; enable them in **Connections (MCP)** when needed. Runtime requirements and unknown dependencies are displayed separately. Checks do not run package install/build hooks, install dependencies, or change the global toolchain. A command such as a package runner may itself acquire dependencies when you explicitly start or test it.

Local isolation defaults to `strict`. To choose another existing sandbox profile, change the selector and apply it with another check before confirming. `off-with-warning` requires an explicit choice and shows that the process receives your user account access. An unavailable sandbox remains a connection-test failure; importing a source never silently disables it. OAuth services still require sign-in through the existing connection manager.

The window reports resources added before a partial failure. **Undo items added by this import** removes only this import's new resources with unchanged revisions. Edited resources are retained. Interrupted writes whose ownership is uncertain require review in the resource manager; they are not automatically deleted. Restarting does not replay an interrupted import or start a server. Managed source files are retained for local commands until a successful undo removes their import.

The Node SDK uses `client.packages.skillImport`: `check` returns a task immediately, `status` reports progress, and `commit` binds `expectedDigest`, optional `skillDirectories`, and `testConnection`. `credentialBindings` and `mcpSandboxProfile` belong to the check that creates the frozen plan. Explicit `rollback` also requires the digest and current install and remove permissions, including after a partial failure or restart. Requests for the same import serialize admission; a running operation must settle or be cancelled before another operation can modify it. Existing synchronous `prepare` remains available for CLI callers; prefer the background check for large repositories. MCP imports create profile connections and user-scope companion Skills.

Definitions, security approval, desired enablement, and actual connection state remain separate in the control plane. In Web, users review the definition and choose Enable once; AGH completes the approval check before enabling. Inspect the catalog, then verify a real tool call.

In Web, choose **Add MCP service**, then **Local command** or **Remote service**. Enter a name and the command or URL. Commands retain quoted arguments; they are not run through a shell. Select a saved credential when authentication is required. Local commands require the exact token environment variable documented by the service, such as `CONTEXT7_API_KEY` for Context7; the form no longer defaults to a generic `TOKEN`.

The local sandbox selector is visible in the connection form. The default `strict` profile blocks network access. Package downloads and online APIs require an explicit, reviewed `network` choice. File restrictions still apply, so network access does not guarantee that arbitrary local launchers will work. Recognized missing launcher environment, unavailable runtimes or modules, denied access, network failures, closure before handshake, timeouts and HTTP 401/403 have safe diagnostic categories. These categories reflect limited evidence rather than a complete root-cause diagnosis. Raw child stderr is neither displayed nor persisted in connection status.

The workspace folder is also visible in the basic local-command form. For a recognized direct Node/Python command whose first argument is an absolute script path, saving with a sandbox requires an explicit absolute workspace folder. It should contain the script and its dependencies. The form suggests the script folder, or the installation root above `node_modules` for npm packages. **Use suggested folder** applies it only after review; editing a command preserves an existing directory. A directory outside the suggested tree stays reviewable because the browser cannot resolve the daemon's symlinks or actual file permissions. Package launchers such as `npx` and inline commands keep their existing optional workspace behavior. Network access does not expand file access.

**Advanced options** contains the service ID, allowed tools and custom credential bindings. Local stdio, HTTP and legacy SSE remain supported. For an existing service, choose **Edit** in its row menu or details. Saving preserves the confirmation step and leaves a new service disabled until you enable it. Choose **Test connection**, then inspect connection status and the tool catalog to verify actual availability.

Adding a service shows a success notification for three seconds; Escape dismisses it sooner. It says the saved service is disabled and can be enabled from its details. No persistent enablement warning is shown at the top of the page. Connection progress or failures remain on the service row.

The tool catalog shows each tool’s name and a short purpose. Expand a tool for its complete description, parameter types and required fields; use **View input schema** for complex constraints. Descriptions remain in the server’s original language. The list excerpt is for browsing and does not alter tool definitions sent to the agent.

After editing the command, URL, credentials or other connection settings, the new revision is saved untrusted and disabled. The old enablement request does not start the new definition; review and enable it again. Changing only tool loading still preserves trust and enablement.

**Current implementation:** Session MCP services run as individual Host rows, OAuth bindings included; see [runtime behavior and versions](#runtime-behavior-and-versions). Supported and unsupported MCP and Skill behavior, including resources, prompt templates, and OAuth, is listed in [MCP and Skills support](mcp-skills-support.md). See [verification](../maintainers/verification.md) for versioned results.

<a id="在会话中接入"></a>

Each remote tool has one local name, `mcp__<server>__<tool>`. Names changed by sanitization, length limits or collisions carry a hash and stay within 64 characters. Each server receives only its own prefix grant; execution still sends the original remote tool name. Per-server resource bridge tools use the same naming rule.

For SDK group enable/disable operations, inspect activation.outcomes and phase: installed can mean partial success. Outcomes identify succeeded, failed and skipped resources; recheck before retrying.

## Review individual tool definitions

Every managed MCP connection requires administrator review of each tool definition before the
model can discover or call it. This applies to new and existing connections, including presets
and connections added from a session. A server can be connected while its tools await review.
Trusted tools shipped in built-in packages do not require this review. Managed HTTP and SSE
connections and connection tests only follow same-origin redirects.

Open **Plugins → Connections (MCP)**, select the connection and choose **View tool catalog**.
An administrator with MCP management and trust permissions can inspect the tool description,
parameter schema and server hints, then record a decision and the evidence used to reach it.
Use the read-only checkbox only when an independent reference confirms the operation is
read-only. Save the selected decisions together.

AGH publishes reviewed tools for search and normal calls. The session's existing policies
still govern each operation. A changed definition returns to pending review, and a rejected
definition is blocked before it is sent to the server. AGH tells the model when a connected
server has tools withheld by review. Check the connection's tool catalog for each decision.
AGH reuses a review for the same source and exact definition. The review covers the advertised
definition and capabilities.

From the CLI, use `agh api mcp.servers.tools.list --params - --json` with a JSON object
containing `profile` and `serverId` to inspect the definitions and their review digests.
With the same fields, `agh api mcp.servers.get --params - --json` returns the connection
definition and revision. Send `agh api mcp.servers.update --params - --json` the same
`profile` and `serverId`, the revision as `expectedRevision`, a `clientId`, a unique
`commandId`, and the complete `definition` with only its `toolReviews` changed.
Keep the other review decisions and record the inspected tool's `digest`,
`decision` (`approved` or `rejected`), and evidence in `reason`. Set `readOnly: true` only
for an approved tool independently verified as read-only. Use `agh resources operation` with
the returned operation ID to check the result.

## Add a service in a session

Under full access, helper requests to register, trust, enable and start MCP servers are allowed automatically without approval prompts. Evidence retains the exact configuration and reason `full-access`. Human management-page edits still require administration authority; hard deployment refusals and connection failures remain effective.

Automatic registration/start authority is bound to the exact configuration, session, actor and expiry. Switching away from Full access, cancelling or closing the session stops remaining effects, including queued writes; restart cannot revive an unfinished automatic authorization. Already completed management changes are not rolled back. Re-read the definition and operation receipt before continuing; ordinary administrator review remains available.

`tool_search` searches all session-visible tools, including tools already provided to the model, by name, description and parameter keywords. Deferred and eager tools share ranking and appear once; ready Skills retain their discovery slots. Search loads matching deferred tools for the next model request. Use `tool_describe` to inspect or load one tool by name. It also accepts an MCP tool's name without its `mcp__<server>__` prefix when exactly one server offers that tool; when several do, it lists their exact names. Search-provider names such as Tavily refer to the configured provider behind `web_search`, not a separate tool. Discovery is not a connectivity test; invoke the tool or use the settings test to verify readiness. Provider examples in the description are static, so configuration changes do not rewrite tool schemas.

MCP catalogs retain remote names up to 256 characters. Public names fit the 64-character provider limit and dispatch uses the original name. The last declaration of a name on a server wins. An invalid final declaration disables that tool. Status diagnostics identify the displaced and winning declaration indices (starting at zero) and can include bounded structural evidence for invalid schemas. After a catalog refresh, retired tools leave subsequent requests.

The parameter display in `tool_describe` is limited to 8,192 UTF-8 bytes. Long descriptions may be shortened or omitted to keep required fields, allowed values and defaults intact. If the definition still cannot fit, the tool says so. Do not infer arguments from an omitted definition.

`tool_search` searches all session-visible tools, including tools already provided to the model, by name, description and parameter keywords. Search matches common identifier spellings, English plurals and Chinese text fragments. Parameter matches use declared property names and descriptions. Deferred and eager tools share ranking and appear once; ready Skills retain their discovery slots. Use `tool_describe` to load a deferred schema. It also accepts an MCP tool's name without its `mcp__<server>__` prefix when exactly one server offers that tool; when several do, it lists their exact names. Search-provider names such as Tavily refer to the configured provider behind `web_search`, not a separate tool. Discovery is not a connectivity test; invoke the tool or use the settings test to verify readiness. Provider examples in the description are static, so configuration changes do not rewrite tool schemas.

In a local AGH session, ask to connect an MCP service and provide its project URL or connection details. The helper targets the current AGH instance by default. After confirming the configuration, inspect registration and connection state under **Plugins → Connections (MCP)** and have an administrator review the tool definitions. The approved tools are available on a subsequent turn in the same session.

An agent can require MCP connections by id through its bundle. Launching it from the **Agents** page is refused while a required connection is missing, disabled, untrusted, needs sign-in, or has a confirmed connection failure. The error names the affected IDs and points to **Plugins → Connections (MCP)**. A connection that is still connecting or awaiting a runtime observation can pass this launch check. To confirm availability, check the connection status and make a real tool call. Only that launch is checked: other conversations, schedules, an example package's install-and-launch and sessions started directly with a preset start as before, without that connection's tools. Before that, the plugin's install review already lists the connections its agents need and whether each needs setup or repair. The installed plugin shows **Needs setup** in **Plugins** while a required connection needs attention; installing is never blocked by it.

This entry point is provided by `@agnes/mcp-helper`, installed and enabled by default. The first upgrade of an existing configuration also installs missing default helpers. If you disabled or removed it, inspect or install it through [plugin management](packages.md). Disabling the helper removes its session management tools; existing MCP services remain independently managed. When AGH refuses a helper request before changing anything, for example because the server ID is already registered with a different definition or the stdio executable is not found, the tool call fails with that reason and the next step instead of asking whether the request took effect.

The session helper currently supports credential-free stdio, HTTP, and SSE definitions. For credentials, use the SecretRef command-line flow below rather than pasting secrets into chat. Hosts without session management tools can also use the CLI. For applications such as Blender, installing the application plugin, starting the application, and connecting MCP are separate steps. Verify availability with an actual tool call.

Confirmation for a local stdio service authorizes startup of that specific configuration. An explicit deployment allowlist remains binding; sessions cannot override administrator restrictions. Updating the definition or revoking trust invalidates the previous local startup approval and requires review again.

## Browser automation: Playwright MCP or Computer Use?

Use **Playwright MCP** for business websites with accessible page controls: navigating a CRM, filling forms, reading tables or checking a workflow. It uses the browser's accessibility tree and can run headless without occupying the desktop. Use **Computer Use** (`agnes/computer-use`, Cua driver) for native desktop applications, visual/canvas controls, or workflows that require screenshots and pixel clicks on the real screen. Choose according to the target interface; Playwright MCP remains an ordinary live MCP resource.

In **Plugins → Connections (MCP) → Add preset**, select **Playwright MCP**. AGH prefills the existing editable form with `npx --yes @playwright/mcp@0.0.83 --headless --isolated` and the `network` sandbox profile. The package and flags were checked against the [npm package](https://www.npmjs.com/package/@playwright/mcp/v/0.0.83) and [upstream documentation](https://github.com/microsoft/playwright-mcp#configuration). Review the command, workspace, sandbox and tool scope, then save through the normal confirmation. The resource remains **untrusted and disabled**. Choose **Enable** and confirm to trust that revision and request activation. Selecting or saving a preset does not install or launch anything.

The matching CLI command uses the existing `mcp` command shape:

```sh
node agnes.mjs mcp add --preset playwright
# Optional independent server ID and explicit workspace on the daemon machine:
node agnes.mjs mcp add billing-browser --preset playwright --sandbox-workspace /workspace/billing
node agnes.mjs mcp get playwright
node agnes.mjs mcp trust playwright --expected-revision REVISION
node agnes.mjs mcp get playwright
node agnes.mjs mcp enable playwright --expected-revision REVISION
```

Non-interactive callers must explicitly supply `--yes` to each mutation. CLI preset creation does not grant trust or enablement. Edit a saved definition through the normal complete-definition `mcp update` flow; changing it requires review again.

`--isolated` keeps each browser connection's profile in memory; it does not reuse the user's browser login and does not preserve login state across browser closure. Automatic outputs use upstream's hidden `.playwright-mcp` directory in a writable workspace. The existing `network` sandbox makes the workspace read-only, so upstream falls back to `.playwright-mcp` under the server's private `TMPDIR` (`<profile-data>/mcp/<server-id>`). An explicitly named file resolves against the workspace instead and can be refused by the sandbox. The preset deliberately leaves `--output-dir` unset to retain this writable fallback; it does not widen sandbox permissions.

AGH does not bundle or install browsers. Prepare a compatible browser in the daemon's execution environment before use; inspect upstream's browser setup instructions and any `--browser` / `--executable-path` edits before trusting the definition. After explicit enablement (or a confirmed connection test), npx may download the pinned package into the server environment. Deployment executable restrictions, network access and available sandbox enforcement still apply. Check `mcp status playwright` and verify an actual browser tool call; this preset is a configuration convenience, not a claim that browser launch works on every platform.

## Try a local stdio server

From the source repository after building the CLI, this example needs only Node and no network dependency or API key. It uses a fresh AGH_HOME and the local-dev profile. The daemon launches the server after trust and enable; do not start it separately.

```sh
export AGNES_PROFILE=local-dev
export AGH_HOME="$(mktemp -d)"
cat > "$AGH_HOME/hello-mcp.mjs" <<'JS'
import { createInterface } from 'node:readline';
const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  let result = {};
  if (request.method === 'initialize') result = {
    protocolVersion: request.params.protocolVersion,
    capabilities: { tools: {} },
    serverInfo: { name: 'hello-local', version: '1.0.0' },
  };
  if (request.method === 'tools/list') result = { tools: [{
    name: 'hello', description: 'Return a local greeting',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  }] };
  if (request.method === 'tools/call') result = {
    content: [{ type: 'text', text: 'Hello from local MCP' }],
  };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
});
JS
node agnes.mjs mcp add hello-local --name hello-local --stdio node --arg "$AGH_HOME/hello-mcp.mjs" --yes
MCP_REVISION=$(node agnes.mjs mcp get hello-local | sed -n 's/.*revision=\([a-f0-9]*\).*/\1/p')
node agnes.mjs mcp trust hello-local --expected-revision "$MCP_REVISION" --yes
MCP_REVISION=$(node agnes.mjs mcp get hello-local | sed -n 's/.*revision=\([a-f0-9]*\).*/\1/p')
node agnes.mjs mcp enable hello-local --expected-revision "$MCP_REVISION" --yes
node agnes.mjs mcp status hello-local
node agnes.mjs mcp tools hello-local
node agnes.mjs mcp test hello-local --expected-revision "$MCP_REVISION" --yes
```

Expect `connection=ready`, a `hello` tool, and a succeeded test. In a configured session ask the agent to call `hello` on `hello-local`.

Local-dev permits stdio `node`, `npx`, `python`, and `python3` on PATH, plus HTTP on loopback (`127.0.0.1`, `localhost`, `[::1]`) by default. These are deployment defaults, not trust grants: definitions still need review and enablement. Set `AGNES_MCP_LOCAL_DEV_DEFAULTS=0` before daemon startup to disable both defaults. `AGNES_MCP_STDIO_ALLOWLIST` (comma-separated exact executable names/paths, including an empty value) replaces the default executable list; `AGNES_MCP_ALLOW_LOOPBACK_HTTP=0` disables loopback HTTP (`1` explicitly enables it). Restart the daemon when changing deployment settings. Enterprise and other production profiles keep their existing policy. Non-TTY mutations require `--yes`; `agh mcp --help` is safe to run without starting the backend. Enable/test failures include the concrete safe status reason.

<a id="配置并验证"></a>

## Configure and verify

Remote MCP tool input schemas must describe an object at the root. AGH normalizes empty schemas and object-like schemas without `type` to `type: "object"`. Omitting `$schema` selects JSON Schema 2020-12. An explicit `$schema` must be `https://json-schema.org/draft/2020-12/schema` or `http://json-schema.org/draft-07/schema`, with or without a trailing `#`. AGH does not infer a dialect from the keywords or convert between drafts.

AGH checks tool arguments synchronously and strictly, without coercion, default insertion, or fetching schemas over the network. The supported formats are `uri` and `date-time`; `x-mcp-native` is accepted as an annotation that does not affect validation. Invalid or unsupported input schemas skip only the affected tool, typically with `invalid-schema` in the catalog. Local validation does not guarantee that a model provider accepts the schema.

The MCP settings page shows services, connection state, and tool catalogs. Use the CLI to configure stdio, HTTP, or SSE manually. `MCP_URL` must be a reviewed, reachable MCP endpoint, rather than a normal webpage or model Base URL:

```sh
node agnes.mjs mcp add docs-tools --name docs-tools --http "$MCP_URL"
node agnes.mjs mcp get docs-tools
```

New services start disabled. In Web, review the endpoint/process, secret references, and tool scope, then choose Enable; there is no separate trust action. The switch follows your enable request: it stays on once you have asked for it, even when the connection or policy check fails, and the error code and reason appear in the same row. Turning it off withdraws the request, and is required before the server can be removed. The CLI exposes the underlying approval and enablement steps separately, so record the current revision and run:

```sh
node agnes.mjs mcp trust docs-tools --expected-revision REVISION
node agnes.mjs mcp get docs-tools
node agnes.mjs mcp enable docs-tools --expected-revision REVISION
node agnes.mjs mcp status docs-tools
node agnes.mjs mcp tools docs-tools
```

Before each write, obtain the latest revision with `get`. Do not assume the previous operation left it unchanged. A revision conflict indicates a concurrent or in-flight change; read again instead of retrying blindly.

For stdio, use `--stdio EXECUTABLE` and repeat `--arg VALUE` as needed. Do not pass a complete shell command as the executable or bypass the policy through `--arg -c`. Deployment policy also controls allowed executables. Host policy constrains HTTP/SSE addresses, redirects, and loopback reachability. A GET SSE connection stays open when it is quiet. The deployment idle timer and request deadline apply to ordinary responses and POST streams, except that a POST `text/event-stream` drops the request deadline once its first body byte arrives. Neither applies to a GET `text/event-stream`, and the deployment client disables undici's five-minute body timeout.

Use existing secret references: `--secret-env NAME=secret://namespace/name` for stdio, or `--bearer-ref secret://namespace/name` and `--header-ref x-api-key=secret://namespace/name` for HTTP/SSE. Keep real keys out of command lines, screenshots, and documentation. Repeat `--allow-tool TOOL_NAME` to restrict allowed tools.

For an HTTP/SSE server that signs in with OAuth, use `--oauth`. If you already have a client ID for the server, add `--oauth-client-id ID`; if that client also has a secret, store the secret as a credential and add `--oauth-client-secret-ref secret://namespace/name`. The secret reference needs `--oauth-client-id`, and the OAuth flags cannot be combined with `--bearer-ref` or `--header-ref`. When the client's registered redirect address names a fixed port, add `--oauth-callback-port N` (1024 to 65535, together with `--oauth` or `--oauth-client-id`): the local sign-in callback `http://localhost:N/callback` then always uses that port, and a port already in use is reported instead of replaced; without it a free port is chosen. Sign-in from the Web MCP page keeps using the web UI's own address. In the Web wizard, the OAuth part has the same three optional fields, and the client secret is entered as a `secret://` reference, never as the secret itself. The client secret is read only by the daemon when it completes a sign-in; it does not appear in the server definition, the operation journal or logs. After saving, sign in with `agh mcp login ID`, or from the server's page in the Web MCP page ("Authorize").

**Signing in from a terminal:** `agh mcp login ID [--profile NAME]` works for HTTP/SSE servers that use OAuth or have no credential yet; a stdio server is refused. When the stored sign-in can be refreshed and no extra scope is pending, it is refreshed and the command reports `Already signed in`. Otherwise the command prints the authorization address, tries to open the browser, and listens on 127.0.0.1 for the browser's return to `http://localhost:PORT/callback` (the server's callback port when one is set, else the port of the stored client registration, else a free port). In an interactive terminal you can instead paste the full address the browser ended on; only the complete callback address of this sign-in is accepted, an address carrying `error=` is reported, and an empty line cancels. When stdin or stdout is not a terminal, the command only waits for the browser and explains how to forward the port over SSH (`ssh -L PORT:localhost:PORT`) or to rerun it with `ssh -t`. The sign-in gives up after 5 minutes. Each sign-in registers a new client at the authorization server when it supports registration, so a server that forgot the old one does not block it. The daemon exchanges the code and stores the sign-in; a server that had no credential is switched to OAuth sign-in; then the server is reconnected. If that reconnect fails, the command says so, and the sign-in stays saved. `agh mcp logout ID` forgets the stored sign-in and closes the server's live connection; nothing is revoked at the authorization server. In the TUI, `/mcp login [ID]` does the same in a panel: it shows the authorization address (Ctrl-Y copies it), a box to paste the address the browser ended on, and the progress; Esc cancels. Without an ID it offers the servers that need sign-in. `/mcp logout ID` runs at once, without the confirmation step the other `/mcp` changes use.

**Signing in from the web page remotely:** "Authorize" opens the provider in the current tab, and the provider sends the browser back to the web UI's own address, so the browser must be able to open that address. Over SSH this works with forwarding on the same port at both ends (for example `ssh -L 4177:127.0.0.1:4177`). A forward on a different port is rejected by the web server. When the page was opened through a proxy that rewrites addresses, the page may load while the return address cannot be reached; the page then asks before leaving and shows the address the browser will go to. In that case sign in from a terminal with `agh mcp login ID` and paste the address back. The result of a web sign-in is shown as a short page, not as raw data.

<a id="mcp-工具如何提供给模型"></a>

## How MCP tools reach the model

Every tool schema the model can call is sent with every request, so a large MCP catalog costs context and money on every turn. Measured with the official tool set: one server with 15 typical tools adds about 2,750 tokens per request, ten such servers about 27,500.

You do not have to choose anything. Each server's tool loading mode is **Automatic** by default: while the session holds at most 15 automatic tools whose schemas stay under about 4,000 tokens, they are sent as usual. Past either limit, all automatic tools move behind `tool_search`, and the model sees one line per server instead: its name, how many tools it has and a few of their names. The model searches by task or server name, loads matching tools through search or an exact `tool_describe` lookup, and that tool stays loaded for the rest of the session, including after compaction and reopening. Loading grants nothing: argument validation, policy and approvals are the same as for any other call.

When `tool_search` reports that a tool joined the current turn, the next model request in that turn may include its schema or list it for on-demand loading. You can continue without sending another message to refresh the catalog.

With advanced settings shown, the server's detail page has a **Tool loading** control: Automatic, Always visible (the schemas are always sent) or On demand (always behind `tool_search`). It is the definition's `toolDisclosure` field (`auto`, `always` or `on-demand`; omitted means `auto`), saved through the normal `mcp update` path. Changing only this mode keeps the server trusted and enabled, because nothing that runs or connects changes; any other edit still asks for review again. The session runtime dialog marks the tools that load on demand.

<a id="调试变更与清理"></a>

## Diagnose, change, and clean up

```sh
node agnes.mjs mcp test docs-tools --expected-revision REVISION
node agnes.mjs mcp reconnect docs-tools --expected-revision REVISION
node agnes.mjs mcp disable docs-tools --expected-revision REVISION
node agnes.mjs mcp remove docs-tools --expected-revision REVISION
```

`test/reconnect` actually connects to the target. Reading a catalog does not verify every tool's effects. Use `mcp update` with the latest revision and the complete new definition, then review trust again. Operations return an operation ID. After a timeout, query `resources operation OPERATION_ID`; request cancellation with `resources cancel OPERATION_ID` if applicable.

The model can search and invoke tools from enabled catalogs, but server content remains external input. On disconnection, credential failure, or tool-list changes, inspect connection state, observed revision, catalog revision, and safe error details in `status`. Reinstalling a package is not a substitute for diagnosis.

A tool call waits up to the tool's own timeout (`tools.timeout_ms` by default), not the MCP SDK's 60-second default. When a call to a tool that is not marked read-only or idempotent times out or loses its connection after the request was sent, the result is recorded as an unknown outcome rather than a failure, so the model is not invited to repeat a side effect such as creating an issue twice. A call refused before sending, an error reply from the server and any failure of a read-only or idempotent tool remain ordinary errors.

<a id="运行方式与版本"></a>

## Runtime behavior and versions

At session-worker startup and turn boundaries after resource changes, the runner created by `createMcpRowRuntime()` calls `apply()`. It derives one Host `ext:` row per trusted and enabled server from a snapshot. Each row owns its connection; management commands run through the shared worker. See [verification](../maintainers/verification.md) for methods and scope.

Changing a definition changes the row's revision, while unchanged servers can retain their connections. Disabling or removing a server withdraws its row. Each definition is checked before derivation; invalid ones are skipped with a reason. A turn that enables or edits a server still waits at most 10 seconds for that server's first connection, so the server can be used in the turn. Opening a historical session does not block an ordinary message on unrelated trusted servers that are still loading. A turn that names an authorized tool joins that server's already-started attempt, using the original 10 second deadline rather than a new one. A tool the current registry already attributes to one server does not also join another server whose generated prefix is only a prefix of that name. A search already waiting on a server that loses this eligibility ends that wait and leaves the server connection and the original deadline in place. Explicit tool allowlists, review and role snapshots, unfinished-turn recovery, revocations, and timeouts keep their tool-snapshot and authorization behavior. A server still connecting after that deadline starts the turn without its tools, and the conversation shows a quiet notice such as "Docs Tools is still connecting; this turn runs without it." Its tools join a later turn once connected. The model is told too: while a configured server is still connecting or is not connected (it failed; the row may retry), each request carries a short note naming it, which is withdrawn once every server is ready. The note names at most four servers per list. It names every configured server, including ones a session's tool filter hides. The same note names tools a connected server lists but that are not offered (with a one-word reason such as `invalid-schema` or `invalid-name`) and tools offered under a changed name (a hash added to keep names unique or valid); it lists at most eight tools per server and four servers, and repeats a remote tool name only when it is a plain identifier. `mcp status` keeps the full list. A mounted row therefore does not prove a successful remote connection. `agnes/mcp-search` and the catalog hub provide cross-server tool discovery. The legacy aggregate `agnes/mcp-client` extension has been removed from this mainline.

**Large results:** A tool result is cut by the same output guard as built-in tools (see `tools.output_max_bytes`): the model sees a head and a tail, and the text is stored under an `artifact://…?size=…` path that `read` and `grep` accept. When a call returns many blocks that together pass that same limit, the model sees the first ones and a note saying how many were left out, and the full text set is stored the same way, one `=== text block N of M ===` line before each block. At most 4 MiB of text per call is kept. Past that the result is cut at a character boundary, later text blocks are dropped, and a note at the top of the result says how many bytes the server returned and how many were kept; the rest is not stored and cannot be read back. The MCP client reads a whole response into memory before any of this applies, so the limit bounds what is copied and stored, not that first buffer.

A successfully applied MCP set remains effective if the independent Skills refresh fails, so a disabled or removed server cannot be restored by that failure. If MCP application leaves an uncertain state, the worker refuses further turns until recovery: the next turn tries the reload again, and once a reload fully succeeds turns are admitted again. If that retry fails as well, the shared worker exits and the daemon restarts it, rebuilding the rows from the snapshot. A resource change normally waits for turns already running in other sessions to finish; one that is still running after 30 seconds (waiting on an approval, for example) no longer holds back the other sessions. They run on the current resources, and the change applies at the next turn that finds the worker idle or after another 30 seconds.

**OAuth on the session path:** A server with `secretBinding.kind === 'oauth'` connects with the sign-in made on the web MCP page or with `agh mcp login`. Every request reads the stored sign-in: the token is refreshed shortly before it expires and once after a 401, a token written by another process is used as is, and after a sign-out the server receives no further request with the old token. Without a usable sign-in, or after the server address changed since sign-in, the server is unavailable with `MCP_OAUTH_NEEDS_RECONNECT` and its tool calls return a message asking the user to sign in.

**When a server needs sign-in:** The state is recorded on the server, so every place that lists servers shows it. An OAuth server that has not been signed in yet, or whose sign-in no longer works, reads "Sign-in needed" on the web MCP page and carries `needs sign-in`, followed by the ways to sign in, in `agh mcp list`. A server with no credentials that answers a connection with 401 or 403 is unavailable with `MCP_AUTH_REQUIRED` and is marked the same way; servers that already have a bearer or header credential keep reporting `MCP_AUTH_FAILED`. The TUI also names the enabled servers that need sign-in once at start (once per server in that process): `MCP servers that need sign-in: a, b. Run /mcp to see them.` Sign in with `agh mcp login ID` or from the MCP page in the web UI; a session already running picks the new sign-in up on its next request.

The runner's source and tests are linked below. Check [verification](../maintainers/verification.md) for the actual runtime version and external-service coverage.

Source: [management commands](../../packages/resource-control-cli/src/resources.ts), [schema](../../packages/protocol/schema/resource-control.json), [resource bootstrap](../../packages/resource-control-worker/src/runtime-bootstrap.ts), [worker startup](../../packages/worker-runtime/src/main.ts), [turn reload](../../packages/worker-runtime/src/commands.ts), [per-server runner](../../packages/worker-runtime/src/mcp-row-runtime.ts), and [row derivation](../../packages/worker-runtime/src/mcp-server-rows.ts). Verified anchors are recorded in the [source-check manifest](../../tools/public-docs/source-checks.json).

## Sandboxing local community servers

Managed community stdio servers default to `strict`. Choose `sandboxProfile` in MCP settings before trusting that definition:

| Profile | Workspace | Own MCP data | Network |
| --- | --- | --- | --- |
| `strict` | Read | Read/write | Denied |
| `workspace-write` | Read/write | Read/write | Denied |
| `network` | Read | Read/write | Allowed |
| `off-with-warning` | Full host access | Full host access | Allowed |

The profile is part of the revision approved in the trust dialog. Editing it requires a new trust decision and reconnects the server. Only an exact definition verified by the administrator's signed official catalog defaults to off; manual/local definitions remain community definitions.

Sandboxed children read the workspace, their own data directory and necessary read-only executable/system files. Their `HOME` and `TMPDIR` point to `<profile-data>/mcp/<server-id>`; they cannot read the user's home secrets or write arbitrary outside paths. Keep server runtime dependencies in the workspace or package its entry point as a self-contained file. Declare an optional absolute `workspacePath` in the server settings (CLI: `--sandbox-workspace /workspace/project`), alongside `--sandbox-profile strict`. This directory is part of the reviewed definition, so editing it revokes the prior trust decision. Without a declared workspace, shared workers grant only the server data directory; the connection never silently adopts a different session’s workspace.

The connection owner uses the existing command sandbox probe and compiler (macOS Seatbelt or Linux bubblewrap when it actually runs). Host supplies the actual installation home and any configured file-secret directory. All confined profiles exclude workspace `.agh/secrets`, legacy data secrets, and the installation's secrets, authentication and profile configuration directories, including canonical and bind aliases. A writable workspace grant never overrides these exclusions. Before confinement, Host may reserve empty protected directories with mode `0700` where read-only mounts need existing mountpoints; if preparation fails, the connection is refused. Renaming a protected ancestor must not expose its contents.

Missing actual home information or unusable enforcement refuses the connection with `E_MCP_SANDBOX_UNAVAILABLE`, shown in MCP diagnostics; it never silently starts unconfined. Windows currently requires explicitly approving `off-with-warning`. That profile grants the child full host access; review the executable before confirming. HTTP/SSE servers are remote and retain their existing URL, credential and tool policies.

## Manage generic credentials

Use the [credential management contract](credentials.md) to create a write-only key, then use its returned `secret://generic/<UUID>` id in the existing MCP secret binding.
