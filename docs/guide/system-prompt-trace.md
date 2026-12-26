# System prompts and model request traces

English | [简体中文](system-prompt-trace.zh-CN.md)

## Customize a persona

The default persona follows the user's language throughout replies, progress updates and narration around tool calls. English tool descriptions and results do not change that language; an explicit user language request takes precedence.

Edit opening instructions, closing instructions and reply style in **Settings → General → Personalization**. Leave the field and check the save result. For a full replacement, open **Settings → Run configuration → Prompt** and confirm the replacement after reviewing it. Personalization is read-only while a replacement is active. Changes to defaults apply to new sessions.

Each custom field accepts 8,192 characters. Advanced full replacement accepts 65,536 characters and requires confirmation. It replaces plugin and repository instruction sections, while Core memory facts and runtime context remain live. It conflicts with opening, closing and reply-style fields: clear them before saving. Duplicate section identifiers returned by a composer are refused. Core retains its untrusted-input boundary; authorization, tool schemas and the ledger remain authoritative. Removing workflow instructions can reduce reliability.

If another window saves while your change is being submitted, your save is refused and your draft stays in the editor. The page shows the saved value and a conflict message. Reload the saved value, review it alongside your draft, then retry; a full replacement requires confirmation again. Instructions remain read-only while a full replacement is saved: return to the default prompt in run configuration before retrying them. A saved notice confirms changes to personalization.

New sessions persist their configuration, prompt provider identity/version and initial assembled prompt hash. Resume uses that pin after a daemon restart; a missing provider fails rather than substituting another. Sessions predating prompt pins retain default configuration. Runtime context, repository rules, memory and Skills can still change between turns; the persona pin does not freeze their content.

**Current config preview** is next to the editor and shows shipped sections with friendly source names; hover a source to see its recorded identifier. **This session’s actual version** shows its latest retained logical request prompt, including runtime sections; when no capture is retained, it labels an assembled preview using that session’s pinned configuration and current dynamic sections. These previews are distinct from the final provider body. The independently replaceable `system-prompt:default` plugin in `@agnes/code` uses the public `systemPromptKind` contract.

## Inspect a model call

Open **Trace** and select an entry. An assistant entry has **Reply**, **Usage** and **Source**. When a request is available, **Request** also lets you inspect its prompt, tools, messages and parameters. A tool entry shows its result, source and arguments. Other tabs depend on the record type. Open **⋯ More views** for available debug actions.

**Final transport JSON** is the redacted JSON body observed in the adapter’s final HTTP fetch, after SDK serialization and compatibility transforms. It excludes authentication headers and is not a network packet capture. **Logical request** means no final-body tap was available. Raw JSON then reports typed unavailability and cannot copy a logical object in its place. Pi’s HTTP fetch paths are supported (including Codex, which uses SSE); Community WebSockets, Google/Bedrock SDK transports and adapters without a tap may be unavailable. Binary or depth-limited content is omitted and marks the capture incomplete. No response body is stored.

Each observed adapter attempt has an `attemptId`, a logical `parentCallId`, an index and a not-sent, sent, failed, cancelled or completed state. An untapped adapter’s sending state is explicitly unknown. Supported HTTP retries retain their own final bodies; unsupported transports cannot expose their internal wire retries. Token views separate provider-reported counts, UTF-8-bytes/4 estimates and missing usage. Estimates are not a bill; zero or absent provider counts remain missing. Compaction usage belongs to its own call, never the main request.

Capture details include adapter/version/API, endpoint without credentials or query, generation ID, prompt/tool hashes, message and per-source hashes, memory revision/hash and the visible compaction boundary. Content hashes describe redacted content; the session’s initial prompt pin describes the original assembled instructions. Memory revision is `null` when its producer provides no revision; a memory section hash can still be available. Retries use the same logical request snapshot.

Use **More views** to compare with the previous request or pin an older request as the baseline, then compare another request with it. Cross-session comparisons check access to both sessions. The baseline lasts only while the page stays open. Review the contents before copying.

Capture retention uses a rebuildable in-memory metadata index under the existing cross-process configuration lock. A cold store reads and validates legacy call files; warm operations reconcile directory entries and file identities, re-reading changed or previously unreadable calls. Selected detail reads still validate and hydrate their content. This is not constant-time storage: metadata scans remain, and another process can invalidate the cache. Quotas, orphan-blob protection, clear and retention apply to the same call/blob files; no second persistent index or format migration is required.

## Privacy and retention

Request bodies stay in private local storage under `AGH_HOME`, separated by profile and session. Credentials are excluded at the transport tap; values are redacted and validated before persistence. Secret detection is heuristic and cannot guarantee that all sensitive text is identified. Request and memory contents never enter telemetry or diagnostic exports; ordinary projections carry IDs, hashes and sizes.

Content-addressed blobs deduplicate system text, section metadata, tool schemas and final bodies. Limits are 2 MiB per call, 64 MiB and 256 calls per profile, 16 MiB and 128 calls per session, and seven days. Oversized logical captures are skipped; incomplete wire capture is labelled. Admission can refuse new content while recent unreferenced blobs still occupy the cap.

The worker collects on startup, after writes and every five minutes; closing the host stops the collector. Malformed persisted call metadata is isolated during reads and collection; healthy captures and retention continue. Automatic GC deletes a blob only when no retained call references it **and** its retention has expired. In capture details, confirm **Delete this call’s local body and metadata**, then select **Clear this capture** to remove that record and unshared content immediately. Shared blobs survive while another call references them. An evicted or cleared in-flight call cannot be resurrected by its response.

Generated App Server methods are `_agnes/v1/systemPrompt.get`, `_agnes/v1/systemPrompt.save`, `_agnes/v1/trace.request` and `_agnes/v1/trace.clear`. The SDK exposes `client.systemPrompt.get/save` and `client.requestTrace.get/list/clear`. Default configuration reads require a server-granted, unscoped local `packages.read` permission; writes require `packages.activate` and a healthy, writable configuration control plane. A read-only administrator can inspect defaults but cannot save them. Ordinary Web connections have no configuration grant; use the administrative bridge. Session previews, capture reads, comparisons and clearing check durable session ownership. The admin bridge uses fixed routes, same-origin checks and administrative write permissions.

Saves are conditional. The default-configuration snapshot carries `revision`, a hash of the stored value; send it back as `expectedRevision` with `systemPrompt.save`. If another window saved first, nothing is written and the save is refused with `CONFIG_REVISION_CONFLICT` (HTTP 409 on the admin bridge), whose `current` is the saved snapshot with its revision. Keep the draft, show the saved value, and save again against `current.revision` once the user confirms. A save without `expectedRevision` is unconditional, for older clients.

## Execution evidence

Select **View in trace** on a tool result, deliverable or feedback item. The **Source** tab links requests and outcomes. See [execution evidence](fact-chain.md).

The source view reads existing records without executing a tool, importing plugin code, repinning a session or changing a candidate. Requests use their captured generation, not the session's current generation. Retention expiry, unavailable historical versions and unproven model-to-tool links remain explicit gaps. Tool results distinguish returned results, refusal/recovery records and accepted background jobs. A returned artifact reference proves that a call provided that reference; it does not identify who created a mutable workspace file. External completion remains **unknown** without an external receipt; this view does not prove external exactly-once execution.

`_agnes/v1/session.factChain` checks session ownership and exact anchor membership before reading metadata. Candidate evidence also requires the existing package read authority and candidate ownership; its fixed same-origin admin bridge keeps the ordinary Web connection's grants unchanged. The SDK provides `client.factChain(params)` and `session.factChain(anchor, laneId)`. Reads fix a ledger watermark and are bounded to 2,000 relevant rows and 4 MiB, with a five-second scan budget; the projection limits are 256 nodes and 512 edges. Exceeding a bound is reported as incomplete. Request captures are independently retained, so the watermark is not a cross-store atomic snapshot.

Workbench contributions can call `factChainLinks.open({ sessionId, laneId, anchor })` from `@agnes/web-client`. The host registers an opener and returns an identity-bound disposer. Opening is presentation navigation and grants no data access. File review contributions must supply an existing ledger sequence and complete artifact reference, or a real tool/request identity; paths and matching digests alone do not establish causality.
