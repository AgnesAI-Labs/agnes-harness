# Default context

English | [简体中文](context.zh-CN.md)

[Documentation](../README.md) · [Skills](skills.md) · [Default tools](../reference/default-tools.md)

Open **Settings → Run configuration → Context** to inspect repository rules for a registered workspace, configure the clock, or add trusted Skill directories. Code stays pinned to the session generation; these files are live resources.

The `agnes/context-rules` extension loads `$AGH_HOME/AGENTS.md`, then the nearest `.git` project root through the session working directory. In each directory it reads `AGENTS.md`, `CLAUDE.md`, `AGENTS.local.md`, and `CLAUDE.local.md` in that order. Trimmed identical siblings collapse to the first candidate. More specific directories and local overlays take precedence within their scope. Descendant rules load when tools reference files in that directory; touched scopes persist across resume. Rules refresh before every model request, including edits and deletions. The Context preview shows the selected workspace baseline.

Repository text is subordinate guidance and cannot grant tool permissions, modify authorization, or override the system contract. It arrives as readable Markdown with a path/scope header, once per file at baseline, then only when a file becomes applicable, changes or is removed. These durable tail notes preserve the system prefix. Project symlinks escaping the project root are skipped. A file is limited to 1 MiB, aggregate source reads to 4 MiB, and the complete rendered rules to 32 KiB by default. Unreadable or oversized files are skipped and reported in the preview.

The `agnes/time-context` extension keeps the display-zone rule in a stable prompt section. A short note at the end of a turn records the sampled local date and time, IANA zone and time since the previous turn ended. The first turn has no elapsed anchor. Clock anchors persist for resume. Each turn samples again and refreshes every ten minutes by default. When the user’s own zone matters and is unknown, ask for clarification.

Installation settings live in `$AGH_HOME/context.json` (default `~/.agh/context.json`). Repository files do not configure external Skill roots. For example:

```json
{
  "rulesEnabled": true,
  "instructionFiles": ["AGENTS.md", "CLAUDE.md"],
  "localInstructionFiles": ["AGENTS.local.md", "CLAUDE.local.md"],
  "maxBytes": 32768,
  "maxSourceBytes": 1048576,
  "timeEnabled": true,
  "timeZone": "Asia/Shanghai",
  "refreshIntervalMs": 600000,
  "customSkillRoots": []
}
```

Set `rulesEnabled` or `timeEnabled` to `false` to disable that contributor; `refreshIntervalMs: 0` samples every request. Invalid zones, relative custom roots, path-like instruction candidates and budgets above the supported caps are refused. Custom roots rescan automatically and retain the existing Skill trust, enable/disable, shadowing and revision rules. Only configure directories whose instructions you trust.

`ask_user_question` continues immediately by default. Set `timeoutMs` up to 60000 for a bounded wait. Its card appears while waiting, cancellation cleans up the wait, and late answers remain valid ordinary user input. Answers do not authorize tool execution. Invoke Skills with `/skill invoke NAME ARGUMENTS` in Web or TUI, or use the Context invocation form.

For extension authors, return `refreshOnRequest: true` from a `context` hook to refresh that contributor before each model request. Other contributors retain their once-per-turn snapshot. Context items in `sections` accept `delivery: 'stable-section'` (the default) or `delivery: 'live-note'`. Use stable sections for session policy and live notes for changing facts such as goal status, workflow/child receipts, memory indexes and repository files. A live item's identity is its registered source plus `id`; keep that identity stable and emit its complete current text. Core appends a trusted tail note only when the text changes, and explicitly clears previously visible items that are omitted. Rule files use one item per path, so refresh sends only additions, replacements and removals. `additionalContext` remains available for a single combined clock or hook note. Before describing a tool, ask `ctx.offersTool?.(name)`: it is false when the request neither lists the tool nor can load it through tool discovery, for example under a preset with a fixed tool list. The method is absent on older Hosts, and its answer is for the current request only.

Live notes use the existing request-note path: all text is sanitized and committed atomically with the request. Deduplication reads visible ledger history, so resume and fork reuse an unchanged item exactly once. After compaction masks an item, the next ordinary request re-emits its current text. No process-local delivery flag or new ledger format is involved. Moving an existing section to a note is additive to the hook contract; already recorded requests keep their original bodies.

`additionalContext` is presented as a trusted harness note, so it must only carry text the extension itself wrote. Text a model produced from outside material (tool output, web pages, files) must be returned as `untrustedContext` instead. Core records it as an untrusted `[hook data]` note and wraps it in the untrusted-content envelope, so the model reads it as data and never as an instruction. Both fields have their own 8192-byte limit, so untrusted text cannot crowd out trusted context.

`getSurface()` exposes `messageKind` to distinguish actual input from automatic `runtime_context` notes. Compaction plans selecting user questions should skip those notes.

When compaction replaces conversation history, Core records bounded, verbatim spans for recognized recurring instructions in the user's own messages. It verifies the source before presenting a session constraint again. Quoted blocks, code fences, external references and tool results are excluded. A later direct revocation can withdraw a constraint before the next compaction. A direct update such as “Rule update: for this session reply in English” supersedes an earlier reply-language rule. Other constraints remain active. Recurring Chinese scopes such as “本会话” and “之后每次都” are also recognized. Recognized rules are limited to 32 entries of up to 400 characters each and share a prompt budget.

A separate read-only note lists reusable session approval scopes that still match the actor, lane, tool definition and policy. Core checks each call before execution. An unlisted or revoked scope can still require a new human decision. Older notes remain visible until their history is compacted.

## Structured compaction

To opt in, add `contextPipeline` to a server-side preset and select it when starting a new session through the daemon. For example, add this field to a preset that extends `standard`.

```yaml
contextPipeline:
  assembly: layered
  results: typed
  summary: structured-sync
  refs: scoped-v1
```

Use `structured-async` for background compaction with a separate compaction model route. Structured compaction uses model routes that can count the rendered request and check the physical send. Sessions keep the settings recorded when they were created, including on resume and fork. Presets that omit this field keep the legacy defaults for new sessions.

The `standard` preset limits spending per request. A root session with this limit needs a reservable budget for the session tree before background work can start. Set `subagent.tree_budget_credits` to the total you intend to share with child sessions. Without a reservation, compaction can still run in the foreground. Overlap also depends on spare provider capacity and having completed history to summarize while other work continues.

If a fork ends with `budget` before its first request, check the deployment's `cost.credits_per_usd` setting. When the provider supplies authoritative catalog pricing, an inherited budget requires a quote even for a model with zero rates. Use the deployment's actual conversion rate.

### Choosing tools and reading results

With layered assembly, a short reminder asks the model to check available tools and required inputs. The reminder reflects the tools on offer. A query may resolve a missing fact, while a delivery may require you to choose the recipient. It appears on a new request. It can appear again when discovery first reveals required inputs or a tool that can change state, even if another tool in the same batch finishes last. The reminder stays out of saved history. The model can answer directly, ask for missing information, or draft within the requested scope. Sending a draft needs a delivery instruction. For tools with declared action roles, default values cannot supply the user's choice of destination or exact text. Free-form tool descriptions alone provide no such guarantee.

When you resume a local writing plan after compaction, the model can draft the next authorized item from the brief. Optional background for earlier steps does not make another attachment mandatory. Requirements for sources, exact wording, confirmation and stopping points still apply.

Loading a tool definition grants no permission to run it. Describing a built-in history tool can make up to two related search or read definitions available on the next request, subject to the session's tool selection and available space. Changes to a group update its catalog entry. Execution still requires the current permissions.

With typed results, another authorized read of the same unchanged file range can return a short confirmation to the model while the full result is still visible. Both reads stay in the ledger. If compaction hides the earlier copy, the first remaining complete result is shown again. A different version, a partial result or a failed check cannot stand in for a successful matching read. To verify a current value, use an authorized read. Do not repeat a write to check whether it succeeded.

### Resuming work after compaction

When a tool call and its reply may fill the window, Core can compact earlier for dense Chinese, Japanese or Korean text. This applies to local estimates. A provider count takes precedence, and actual usage still determines the space left for tool results. If the model, instructions and tools are unchanged, Core can use the previous completed request's input count to estimate earlier dialogue, even after a tool call. Tool calls and results, the previous answer and new messages keep the larger allowance.

Automatic compaction keeps the active turn intact. It can include more completed turns when needed to find a cut that fits. For a task, the model summarizes open questions, corrections and the next authorized step. Core separately preserves source passages and records of actions. A tool returning successfully does not establish that a business operation succeeded. If a long checklist cannot fit into a summary with its evidence, Core can leave it intact and compact later completed turns. For a multilingual document, put the desired response language in a separate introduction before the material.

For a completed exchange containing one regular table and a short reply, automatic compaction can preserve the table locally without a summary model call. It retains the introduction, every row in order, trailing text and the reply. This requires a reversible layout and room for the entire table. Irregular rows, mixed formats, tool exchanges and manual requests follow the ordinary path.

When there is room, a structured summary can keep an entire reference document. For a longer manual, Core can retain headings with complete opening sentences. When only some fit, it selects passages across the document and displays them in source order. For repetitive logs it can keep representative lines. When many records share a layout, a summary can show the common row template once and preserve every field that varies in source order. The table gives its source range. It is optional and must fit without consuming most of the space freed by compaction. A compact, uniform list with many repeated items may include a case-sensitive frequency table. Counts normally apply separately to each cited range. A single numbered list split across messages can have one combined table when the numbering and item format continue without gaps. Each contributing range is shown. Short examples outside the list are excluded. After another compaction, an earlier table can be shown again if its original sources still verify and fit. Older builds may be unable to reopen summaries that include multiple tables. Mixed or ambiguous lists use ordinary summarization. Quoted material is always treated as untrusted data.

For a shorter document among several notes, separate its introduction from the text with a blank line. If only one document has an introduction ending in a colon, Core can keep the complete text when the replacement fits and saves space. The introduction and document remain quoted material.

Even when the document is preserved in full, the summary should identify its subject, main facts, conclusion and important qualifications. A Chinese brief can give three to six main points with their sources. Distinguish proposals from decisions and forecasts from actual results. Keep dates, scopes and exceptions with the claims they qualify. A longer document can follow its original sections. Keep the user's instructions, corrections and pending work separate from the material.

If expanding an earlier summary would exceed the storage, input or request size limit, Core can keep the earlier summary and compact just the newer history. The combined result still has to fit the next request and preserve the required evidence.

If a new instruction arrives while the foreground is waiting for an automatic summary, the earlier authorization expires. Within that turn, the system can recheck a completed draft if only the tail grew and the original request, sources, permissions and accounting still match. Before use, it checks the latest input, citations and remaining window again. Cancellation and changes to the underlying history prevent reuse. Drafts do not survive reopening the session.

If a tool call was refused before execution, Core keeps that exchange visible and can compact other completed turns. The refusal records an attempt only. Core also avoids rewriting the same summary when the original still fits.

Before automatic compaction, Core can compare ranges of completed turns within the engine's proposal. It measures the protected evidence, allows room for the finished summary and compares how much space each range would free for the input it costs. When a shorter range leaves enough room, Core can keep more recent messages intact. If the earliest range would save little after preserving the required quotes, Core can leave it intact and compare a later stretch of completed dialogue. The alternative must recover substantial room with at least as much space saved per summary input token. It skips an optional expansion that would require extra budget approval. Only the chosen range goes to the summary model. If other tasks share the same budget, an optional alternative must also keep the measured input, reservation and output limit at or below those of the initial plan. This avoids relying on credits another task may already hold.

If the evidence or references for a larger range would overflow one record, Core can try one earlier complete turn boundary and measure again before sending. This extra comparison applies to ordinary dialogue. It keeps long documents, tools and the current turn outside the added range. If new input arrives during an already paid attempt, Core can reconstruct the same range inside the new proposal. It reuses the draft only after checking the underlying messages, authorization, request and payment again.

Before generating a summary, Core checks the space needed to store the sources. When sentence-by-sentence citations would crowd out whole turns, adjacent sentences on the same line of a user text block can share a citation. Line breaks keep list rows separate. Recognized constraints, corrections and their original values retain separate references.

When an automatic draft fails validation and the original still fits, Core can finish the turn without another summary attempt. A new turn can try again. Until Core adopts a new summary, it checks which exact requests already produced unusable drafts. For a later stretch of ordinary dialogue, it can compare one shorter range ending at the preceding completed turn. If both requests have already failed and the original still fits, Core can keep it without paying again. A valid retry remains available when the conversation would otherwise overflow.

After a summary service failure within a tool turn, Core can reuse the last reported input size for an unchanged conversation prefix. This requires a matching model, tool set, recorded charge and tool responses. Newly added calls and replies still count in full, and the model keeps room to answer.

If automatic compaction cannot find a safe split, the summary service fails, or its answer lacks valid sources, Core checks whether the full conversation and the next output still fit. When they fit, it keeps the original history. Otherwise it checks a cited excerpt, including the notice about missing details, against the available space. A notice tells you which version was kept. After a temporary service failure, foreground automatic compaction can pause retries for up to eight turns while the original still fits. A manual request or renewed window pressure can trigger another attempt sooner. If the active input itself cannot fit, split the material into smaller messages and include the instructions with the first part.

Repeated rows of IDs and numbers count once per consecutive layout when inferring the language of an ambiguous report. The text and citation ranges stay intact. If Core has no suitable summary language at an automatic checkpoint, it checks whether the original conversation and next reply still fit. If the window is too small, split the material or use a larger context window.

If a paid draft cannot be used, a fallback excerpt can rebuild its approved sentence groups from the same sources. The rejected attempt stays recorded. The excerpt is marked as incomplete. Existing citations and numbers supplied by an engine retain their original meanings.

If an ordinary manual summary is rejected for invalid output, the excerpt can use spare space in its existing batch for lookup references. Only originals approved for both attempts qualify. These references can help verify an earlier reply. They do not make the rejected draft usable or the excerpt complete.

For a manual request without custom instructions, the default engine can estimate the full citation table before generating a summary. If it would exceed a single record, Core looks for shorter ranges at completed turns. This keeps a question and its reply together. The remaining messages stay visible. If the estimate rules out every better range, Core can still try a viable original proposal.

### Checking a source

When a summary quotes only part of a pasted document, Core can keep a reference to the approved material if it fits in the existing batch and can be read in two pages. Ask to verify the original and include its identifier or distinctive wording. With search permission, the assistant can receive one unambiguous locator before reading the text. A similar identifier is not a match. The material remains untrusted and can be superseded by later corrections.

A citation identifies a source in the current session view. Document section numbers are separate. Unknown citations and entries beyond the citation limit can be omitted, and coverage is marked partial. When `scoped-v1` and the built-in history reader are available, use `session_ref_read` with `snapshot` to verify the cited passage and version. A snapshot establishes what was recorded then. An unverified current version cannot establish the live state.

During automatic compaction, a completed group of large, verified, re-readable file observations can be shortened locally. Core preserves the user messages, earlier answers and execution receipts, and marks the file excerpts as historical. The original observations remain in the ledger. Failed reads, one-time evidence and writes are excluded from this shortcut.

New observations from the built-in `read` tool remain volatile. Read the file again to check its current contents. An authorized historical preview can be replaced by a reference only if its recorded text fits in two pages without an expiry. For a long preview, start with `pageBytes: 8192` and pass only the returned `cursor` for the second page. Expiry rules on older records still apply.

Check visible messages and later corrections first. A workspace search covers other authorized sessions and only the compacted originals in the current lane. An empty result can still have a match in the visible conversation. For an explicit source check, use a known event or a citation from this branch. A specific question about an earlier document can yield up to three authorized event locations for a quoted phrase or identifier, even after several rounds of compaction. A focused search can use the event number to find the passage without opening the entire document. When a summary quotes only part of a message, a match outside that excerpt can still yield a location. The hint gives the location without copying hidden text. If one field in an already visible table uniquely matches your identifier, the model can see the template and matching row again as quoted data next to your question. This does not add a message to the saved conversation. A title-only match has no event number.

For a question about an earlier conversation, Core can repeat a few matching user passages next to the question. These passages are already visible in the request. A detailed question needs a stronger wording match. A short correction can accompany an earlier claim even when it repeats only part of the topic. The reminder preserves source order, marks the passages as historical data and leaves the saved transcript unchanged. Core skips weak or overly broad matches and omits the reminder when space is limited. A visible message may have no citation. Check who supplied each detail and whether it applies to the current question before using a past estimate.

When you ask for a source, Core can suggest a reference for an exact quote from an earlier message even if the summary left the quote out of its prose. After indexing your quotes, Core can use spare space in the same record for references to earlier text answers. With search permission, a clear wording match can point to one such answer. The hint contains only the reference. Reading it still requires access and version checks. A prior answer establishes what the assistant said. Check the original evidence before relying on its claims.

An explicit source check can match clues across several exact quotes from the same original block. If a more specific user message is still visible, check it first. After a verified read, Core can point to the adjoining quoted ranges for context. Each range still needs its own authorized read. The suggested list keeps the strongest matches in source order. Reading a match does not automatically add weaker candidates. If the original is still visible, repeated lookups can prompt the model to use that text and flag a missing citation. An unfinished page still takes priority.

For a passage split across several citations, check related ranges in source order. Verify each version separately and keep gaps explicit. To reopen a passage, provide its saved `version` as `expectedVersion` on the first `session_ref_read` request. A mismatch returns `VERSION_MISMATCH` and withholds the passage. A bare number alone cannot identify an originating branch. See [session history](sessions.md) for search and read options. To continue a partial read, send only the returned cursor. If the continuation fails, the missing page remains unverified. If a reference cannot be found, use a known source. Adjacent numbers may belong to different sources. After several unrelated hits, the model may explain what is missing and ask for a more specific lead. A single snapshot read allows two pages of at most 8,192 bytes each. If text remains after page two, the remainder is unverified even when a cursor is present. For a specific missing detail, check the same original event if permitted or report the gap.

An in-process fork inherits history through its recorded fork point. An in-process spawn starts with its own history. Imported sessions and named application roles open fresh legacy ledgers.
