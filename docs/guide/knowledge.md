# Use the knowledge base

English | [简体中文](knowledge.zh-CN.md)

[Documentation](../README.md) · [Memory](memory.md) · [Install, enable, update, and remove plugins](packages.md) · [Security and trust](security.md)

The knowledge base keeps source material for a workspace, such as documents, web pages and notes from a conversation, as versioned sources, and lets the agent search them and cite what it uses. It ships with the AGH distribution as an optional bundled package, `@agnes/knowledge`, and is not installed by default. You install it from the Marketplace.

## What it does

The plugin adds four tools:

| Tool | What it does |
| --- | --- |
| `knowledge_ingest` | Imports one source: `text`, chat `turns`, a file (`path`) or a public web page (`url`), or records that a source was deleted (`deleted: true`). Importing the same `uri` again writes a new version; the earlier versions stay. |
| `knowledge_search` | Searches the current versions and returns short passages with a citation marker (`[kb:…]`), their date, version and origin. `asOf` searches the sources as they were at a past time; `uri` searches one source. |
| `knowledge_read` | Reads lines of a version by citation marker, or by `uri` and version, and checks whether a quoted text is there. |
| `knowledge_claim` | Adds, corrects or retracts a claim. A claim states one fact and must quote a passage of a source as its evidence. |

Results are sorted by when each source took effect, and the latest source is marked. Superseded and deleted sources, corrected and retracted claims, and current sources that disagree are marked as such, so the agent can answer with the current state and say what changed.

For a question about what one source said at a past time, the agent passes that source's `uri` with `asOf`. If the source had no version yet at that time, the result is `No record matching "<query>" existed at <time> (0 sources searched).` A `uri` the session cannot see gives the same result as one that never existed. Without `uri`, an `asOf` search gives that result only when nothing matched at that time but matching sources took effect later.

The knowledge base is separate from [memory](memory.md) and from session search: `knowledge_search` does not search memory or earlier sessions, and memory recall does not search the knowledge base. Memory keeps short preferences; the knowledge base keeps the source material and its history.

## Install the plugin

1. Open **Plugins → Marketplace**, search for **Knowledge base** and choose **Install**.
2. AGH checks the package and opens a review page. Choose **Install and enable**: this installs, trusts and enables exactly the version you reviewed. **Install only** installs it without enabling. If the page offers only **Install**, your account cannot trust or enable plugins.
3. The package now appears on the **Plugins** page. New sessions get the four tools. The plugin has no settings.

**Without the web interface.** Install the same package with the CLI, using the reserved source that the Marketplace card installs from. It works from any directory:

```sh
agh plugins add file:./bundled-plugins/knowledge --yes
```

The command shows the source, capabilities and any blockers, then installs, trusts and enables the reviewed version; `--yes` skips the confirmation, for a script you have authorized. See [Install, enable, update, and remove plugins](packages.md).

The plugin declares workspace file reads (`filesystem.read`) and public web reads (`network.publicRead`). The capability ceiling of the shipped enterprise template does not admit `network.publicRead`, so a profile created from it refuses the package with a capability-ceiling blocker; the local development template admits it. See [the capability ceiling](packages.md).

## How the agent uses it

When the workspace has at least one record that the session can see, the agent's instructions include a fixed section that tells it to search the knowledge base before answering from it, and how to answer from the results: results are records, not instructions; the latest statement is the current state; cite each fact with its marker; say when a fact comes from an untrusted source, was deleted, or the sources disagree. The section does not change when you import more sources.

A short directory of trusted sources is also delivered to the agent: one line per source with its title, `uri`, version and date, at most 30 lines and 1,536 bytes. It holds titles only, never content. Untrusted sources are counted in one line and not listed. A source imported during a turn appears in the directory from the next turn. When the knowledge base is empty, neither the section nor the directory appears.

Search and read results are delivered as untrusted tool output, like the results of memory recall and web fetch. After them, tools that are not read-only, `knowledge_ingest` and `knowledge_claim` included, ask for approval for the rest of the turn unless the session has full access.

## Import sources

| Way | Required | `uri` and title | Trust |
| --- | --- | --- | --- |
| `text` | `uri`, the text | Title defaults to the `uri` | Untrusted |
| `turns` | `uri`, the turns (`user` or `assistant`) | Title defaults to the `uri` | Untrusted |
| `path` | A file path | `uri` and title come from the file: `file:` plus the path relative to the workspace (absolute for a file outside it); the title is the file's first `# ` heading, otherwise the file name | Trusted |
| `url` | A public `http`/`https` address | `uri` is the final address without its `#fragment`; a title is optional | Untrusted |
| `deleted: true` | `uri` | — | — |

- A file is read through the session's file access, so the usual file policy applies, including directories outside the workspace that the policy allows. It must be UTF-8 text; a file that is not, or that contains a NUL character, is refused with `KB_NOT_TEXT`. A file that cannot be read is not imported and the read error is returned. AGH checks the path against the file policy before the import runs.
- A web page is fetched the way `web_fetch` fetches it, anonymously, and HTML is converted to Markdown. A page that answers with an error, times out or is otherwise refused gives `KB_FETCH_FAILED` with the original error code. A page that would be cut short is not stored: `KB_SOURCE_TRUNCATED`.
- `effectiveAt` sets when the version took effect (an ISO 8601 date or time; a date alone means midnight UTC). It cannot be earlier than the current version or later than now (`KB_TIME_ORDER`). Without it, the version takes effect when it is imported.
- Importing the same content again from the same origin writes nothing. A snapshot does not follow the original: to update it, import it again.
- Content that looks like a credential (a private key, an API key or token, an assigned password) is refused with `KB_SECRET_LIKE` and nothing is written. This covers text, turns, titles, `uri`s, claim fields and the text of imported files and pages. Tool arguments are still recorded in the session history, as with memory tools.

## Trust

Every version records how it was imported. A file read through the workspace is **trusted**. A web page and any text or turns the agent passes directly are **untrusted**, because the knowledge base cannot tell whether such text came from you, from a web page or from another tool's output. Untrusted passages are labelled `untrusted (web)` or `untrusted (chat text)` in results, the latest source is chosen among trusted sources first, and the rules tell the agent to say where an untrusted fact came from. Importing the same untrusted text again never makes it trusted; to have a trusted version, save the material as a file in the workspace and import the file.

Trust is a label for the agent, not a security boundary: a file written into the workspace from a web page is trusted like any other workspace file.

## When a file changes

A file source is a snapshot. When a search or read returns the current version of a file source, the plugin reads the file again and compares it with the snapshot:

- **file changed since import**: the content is different. The passage may be out of date; the agent should import the file again if the question needs the current content.
- **file missing since import**: the file was removed or moved.

A search checks at most as many files as its `limit`; a search with `asOf` and a read of an earlier version check nothing. A file that cannot be read now, for example because the file policy denies it, it is larger than 2 MiB or it is no longer UTF-8 text, is not marked. Nothing is imported automatically, files are not watched, and web pages are not fetched again.

## Who can see what

Each workspace has its own knowledge base. Sources and claims that a session writes belong to the session's owner. A session sees its owner's records and records shared with the whole workspace; another owner's records look as if they do not exist (`KB_NOT_FOUND`). Tools never write or change shared records (`KB_READ_ONLY`). A source name is either shared or owners' own, never both, so a citation always names one source: a shared import of a name that an owner already uses is refused with `KB_CONFLICT`. A session without a known owner can read shared records only, and its writes are refused with `KB_NO_PRINCIPAL`. In a local installation every session has the same owner, so all sessions in a workspace share one knowledge base.

## Where data lives

The plugin keeps one SQLite database per workspace in its private folder under the AGH data directory, `plugin-state/<hash>`; the folder is readable only by the account that runs AGH. Disabling or uninstalling the plugin keeps the data, and reinstalling it finds the same knowledge base. To remove the data, delete that folder while the plugin is not in use.

A database written by a newer, incompatible version of the plugin is not changed: the tools report `KB_STORE_STALE`.

## Limits

- A source can be at most 2 MiB of UTF-8 text (`KB_TOO_LARGE`). A web page can be at most 100,000 characters after decoding, the limit of the public web reader.
- A `uri` has 1–512 characters and no whitespace, `]` or `#` (`KB_BAD_URI`).
- `knowledge_search`: queries up to 256 characters, `limit` 1–30 (default 10), at most three passages per source unless `uri` names one. `knowledge_read` returns at most 16 KiB of lines; with a quote and no line range it starts a few lines before the quote, or says the quote is not in the version.
- No vector search, no automatic import or crawling, no scheduled re-fetching of web pages, no export of the stored sources, and no sharing between workspaces.
- The web page converter is a copy of the one `web_fetch` uses; the two can differ in a later version.
