# Auditing an unattended minimal-code run

The `minimal-code` preset is opt-in. Some of its shared working rules were developed after reviewing our own failures on public coding evaluations. In particular, we saw deliverables that ran but had the wrong representation, interfaces tested only against their own assumptions, unsupported input transformations, incomplete transcriptions, services that disappeared at shutdown, and long jobs without reliable final measurements. The rules apply across tasks. The preset does not route checklists by task identity, keywords, file names, or formulas.

The [working rules](../packages/code/prompts/minimal-doctrine.md) are part of the system prompt. The [source contract](../packages/core/src/execution/turn/unattended-policy.ts) is a recorded runtime message for the default unattended preset. In addition to the normal permission checks, [independent work checks](../packages/core/src/execution/turn/independent-work.ts) refuse recognized attempts to locate, install or use specific chess engines, and recognized online answer searches. This is a finite list of program and search patterns. It can miss indirect use. An attempted operation that was refused stays in the log. Data access still depends on deployment policy. Inspect both the attempted action and its result.

The preset offers `edit`, `read`, `shell` and `write`. It turns off post-turn title and suggestion requests. The agent receives the supplied time limit and threshold updates. The final countdown starts when at most 60 seconds and at most half the initial time remain. The value is measured per request, stored as `x/core/turn-time` and excluded from later conversation history. Other audit events describe image labels, the text following compaction, a tool-free closing request and changes to the requested thinking level.

For timed runs with the built-in unattended prompt, the existing 50%, 75% and 90% time notices cover saving a working candidate, reserving time to verify refinements and preserving the last checked result. They use the same recorded `core:turn-limits` note across tasks. No separate model call or automatic rollback is involved.

## Keep evidence before the container is removed

Use a fresh private run directory and an isolated AGH home per session. Keep launch scripts, proxy logs, credentials and verifier inputs outside the agent workspace. Capture `--mode stream-json` into `agh-stream.jsonl`. For a fresh session confirm that the first event is `session/start`, with the expected preset, version, platform and available model settings. A build from a Git checkout or a commit archive records its commit. An unversioned source copy cannot supply that value. An existing session reports its original opening row. The CLI clears `systemPrompt.config` in the streamed copy and keeps the provider and digest. Other text and the separate prompt file still require a privacy review.

Keep a protected copy of the run's `$AGH_HOME/data/model-requests/` or a trusted capture of the plain system text. The snapshot directory can contain private inputs, tool data and responses. **Never publish that directory.** Run the following from a trusted checkout with Node, outside the agent's workspace. Both scripts accept plain or gzip-compressed event streams.

```sh
umask 077
node bench/system-prompt.mjs agh-stream.jsonl model-requests audit
node bench/trajectory.mjs agh-stream.jsonl trajectory.json audit/trajectory.json
node bench/trajectory.mjs agh-stream.jsonl audit/trajectory.json
```

The first command can also take a plain prompt file instead of the snapshot directory. It writes `system-prompt.txt` for a single prompt, or one file named by each full hash when the system text changes. It requires a match for every recorded prefix and refuses overwrites. To reproduce the digest in `request/header.prompt_prefix_hash`, hash the bytes of `turn`, one LF and the exact prompt file. Do not append a newline to the file.

```sh
{ printf 'turn\n'; cat audit/system-prompt.txt; } | sha256sum
```

The second command creates a separate ATIF-v1.8 copy. It matches the original user messages and tool-call identifiers, names and arguments. With no tool calls the session identifiers must match. The original steps, metrics and accounting retain their numeric precision, including integers beyond the safe JavaScript range. A user message may be a string or an ordered array of text parts. Mixed media cannot be matched from text alone, so the tool stops rather than silently dropping media. Recorded primary-lane harness messages and audit events appear in `extra.agh.events`, with source sequence numbers. The third command verifies that extension against the log. A viewer that only displays steps may omit it. Provide the stream as well. A mismatch, missing context or unverifiable pairing requires review. No command can recover a message absent from the source log.

## Disclosure and limits

- Use the published **agent** time budget, read from `[agent].timeout_sec` in the task configuration. The verifier has its own budget. Record any startup margin, the actual timeout passed to the CLI and the first `x/core/turn-time-limit` event.
- Report the commit and preset, model version, provider and proxy, reasoning effort, output allowance, retry and fallback policy, UTC dates, and the number and disposition of blocked calls. A gateway can override the settings requested by the harness. Keep gateway receipts separately.
- The stream is an event record. Full system text requires the matching file above. Image bytes, per-request untrusted wrappers, rendered resource-link labels, image omission markers and the separate instructions of a compaction request are not fully reproduced by the stream. Retained artifact references and hashes identify data without publishing it.
- Review all files for private paths, identifiers, secrets and sensitive content before sharing. The export tools do not redact them. Keep original evidence private and document redactions. Do not mix scores across different builds or select successful retries.

The optional background request setting, session metadata, image and summary audit work, and system prompt extraction build on earlier repository changes `1dab91d07`, `b287e68d8`, `685c72c1d` and `d632c4e6f`.
