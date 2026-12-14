# Core file and shell tools

Official definitions use the public extension tool context. `write` can create a file or fill an empty file. Replacing nonempty contents requires a session observation from a text read or a successful mutation. After a recent shell call, a stale overwrite can return the complete current text for review. Read the file again to establish its current version, then merge and retry. Other writes already queued in the same tool batch still use the earlier observation. Observations are bounded and process-local.

`edit` applies a batch in order to the current UTF-8 file. A unique match and a conditional write support edits after inspecting a file through any tool. Providers without conditional writes still require a prior session observation. Each batch item is `{ old_text, new_text }`. Exact text takes priority. Bounded fallbacks then accept, in order, line-ending and trailing-space differences, indentation differences, `read` line-number prefixes copied into both texts, and quote, dash and special-space variants. Each layer must find exactly one location; an ambiguous match stops the batch before writing, and so does a batch that would change nothing.

`write` accepts any complete rewrite and reports the previous size of a file it replaced. It refuses content with a line that stands in for omitted text, such as `// ... existing code ...`.

`read` pages a file under a header naming the path and range, lists a directory, and ends a cut page with the offset to continue from. A missing path is answered with the resolved path and close names beside it.

`shell` uses the session jobs registry for explicit background and foreground-timeout continuation. Shutdown hooks clean jobs even when tools-core is loaded alone. See [default tools](../../../../docs/reference/default-tools.md) for job controls, paging and limits.
