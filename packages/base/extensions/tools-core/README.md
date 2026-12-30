# Core file and shell tools

Official definitions use the public extension tool context. `write` can create a file or fill an empty file. Replacing nonempty contents requires a session observation from a text read or a successful mutation. After a recent shell call, a stale overwrite can return the complete current text for review. Read the file again to establish its current version, then merge and retry. Other writes already queued in the same tool batch still use the earlier observation. Observations are bounded and process-local.

`edit` applies a batch in order to the current UTF-8 file. A unique match and a conditional write support edits after inspecting a file through any tool. Providers without conditional writes still require a prior session observation. Each batch item accepts `oldText` and `newText` or their aliases `old_string` and `new_string`. A single alias pair may also appear alongside `path`. Exact text takes priority. A bounded whole-line fallback accepts line-ending, trailing-space and indentation differences. After that, line numbers copied from `read` and typographic quotes, dashes and spaces are tolerated. Ambiguous matches stop the batch before writing.

`write` accepts complete short rewrites. A severe shrink to an empty file, a prefix, an omission marker or an unfinished line can require `allowShrink: true`. Newly unclosed delimiters still require correcting the content.

`shell` uses the session jobs registry for explicit background and foreground-timeout continuation. Shutdown hooks clean jobs even when tools-core is loaded alone. See [default tools](../../../../docs/reference/default-tools.md) for job controls, paging and limits.
