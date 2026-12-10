# __PACKAGE_NAME__

AGH messaging channel connector starter (`__CHANNEL_ID__`). Requires Node.js 24.10 or later and AGH Extension API `^5.26.0`.

__SETUP_GUIDE__

## Architecture & Authoring Notes

- `package.json` declares `agnes.provides: ["channel"]` and a single profile-scoped managed resource (`managedServices[id="channel"]`). Session channel binding (`_agnes/v1/session.channels.*`) is handled natively by the AGH Host, so no legacy session-service boilerplate is required.
- `src/channel-manifest.json` defines the platform manifest, including localized `displayNames` and `credentials.fields` metadata rendered by the Channels setup UI.
- `src/adapter.ts` implements `ChannelAdapter` with per-connection epoch fencing, `listChats()` target discovery, `splitChannelText` for Unicode-safe outbound chunking, and `safeFetchPublicMedia` for SSRF-hardened media downloads.
- `test/adapter.test.mjs` runs `channelConformance` from `@agnes/extension-api/testkit` against your provider with an in-memory fake gateway.

Replace `api.example.invalid` in `package.json` (`capabilities.network`), the placeholder `docsUrl` in `src/channel-manifest.json`, and `createPlaceholderGateway()` in `src/adapter.ts` with your messaging platform's reviewed endpoints and SDK/WebSocket client.
