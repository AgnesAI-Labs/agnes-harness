# Knowledge base

Optional knowledge base for a workspace: versioned sources (text, chat turns, workspace files and public web pages) and claims that cite them, searched and read through four tools, `knowledge_ingest`, `knowledge_search`, `knowledge_read` and `knowledge_claim`. It is not installed by default. Install it from **Plugins → Marketplace** (search **Knowledge base**, then **Install** and **Install and enable**), or with the CLI:

```sh
agh plugins add file:./bundled-plugins/knowledge --yes
```

Each workspace has its own local database in the plugin's private folder under the profile data directory; it is kept when the plugin is disabled or uninstalled. Workspace files are trusted sources; web pages and chat text are untrusted. See the [English guide](https://github.com/AgnesAI-Labs/agnes-harness/blob/develop/docs/guide/knowledge.md) or [中文指南](https://github.com/AgnesAI-Labs/agnes-harness/blob/develop/docs/guide/knowledge.zh-CN.md).

The generated entry requires an in-process host compatible with Extension API 5.29.0. It is built from `packages/knowledge`; it is not a separate implementation. `index.mjs` here is generated and not committed; regenerate it with `pnpm --filter @agnes/package-manager build:knowledge-payload` (the CLI build does this too). The plugin row in `package.json` mirrors the one in `packages/knowledge/package.json` without `default`, so installing the package enables it; a test keeps the two in sync. NOTICE lists the third-party code bundled into the entry.
