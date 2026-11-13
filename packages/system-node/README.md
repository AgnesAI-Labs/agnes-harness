# Node system primitives

`@agnes/system-node/telemetry-network` exposes `createTelemetryNetwork` for trusted backend
composition. It is an HTTPS byte transport; it does not register an uploader, grant permission,
validate Observer content, or verify durable receiver acceptance.

## Restricted telemetry transport

Construction supplies operator/distribution-approved `destinations`, a backend `resolveSecret`
callback, and a synchronous backend `beforeSend` callback. Destinations contain an ID, a canonical
HTTPS origin, allowed `usage`/`trajectory` channels, and a secret reference. A valid public URL alone
never approves a destination. Configuration containing credentials, paths, queries, fragments,
duplicate IDs or unknown fields is refused with `TypeError('E_TELEMETRY_CONFIG')`. Canonical origins
omit the root slash and default port. No secret value belongs in configuration or diagnostics.

`post({ destinationId, channel, admissionId, body, manifest, signal? })` selects a configured route.
It snapshots caller byte arrays before asynchronous work. Shared-memory byte arrays are refused.
The body limit is 256 KiB; the manifest limit is 16 KiB before base64url encoding. SystemNode neither
parses nor normalizes either payload. The sender remains responsible for closed wire validation.
The only paths/method are `POST /v1/observer/usage` and `POST /v1/observer/trajectory`.

The transport resolves the secret reference through the backend port and writes fixed headers:
`Authorization: Bearer ...`, `x-agh-observer-manifest`, content length, host and connection close.
Bearer values are bounded at 8 KiB. Usage uses `application/x-ndjson`; trajectory uses `application/octet-stream`. No caller headers,
URL, method, proxy, socket or redirect target are accepted.

Each attempt owns an A/AAAA resolver, a direct numeric-address TLS connection and a one-use agent.
At most 64 A/AAAA answers are admitted, and every answer must pass the public-address policy. It conservatively excludes all IANA
special-purpose blocks, including their globally reachable exceptions, IPv4-mapped DNS answers,
IPv6 outside the RIR allocations listed in IANA's Global Unicast registry (updated 2025-10-10),
documentation, multicast, reserved and local address space. Unlisted space inside `2000::/3` is
also refused. This static policy needs a reviewed update for new allocations and can refuse
reachable special-purpose services. The registry is never fetched at runtime. See the
[IANA allocation table](https://www.iana.org/assignments/ipv6-unicast-address-assignments/). There is no retry, proxy environment handling, pooled
socket reuse or second DNS lookup. Standard TLS certificate-chain and original hostname/IP SAN
checks and the actual peer pin must pass before any HTTP request exists. DNS names use SNI;
literal IPs use IP SAN verification without SNI.

After secret resolution, DNS and TLS, `beforeSend` receives the owned, frozen
`{ destinationId, channel, admissionId }`. Only synchronous `true` permits sending. Missing,
throwing, asynchronous, thenable and other results refuse with `E_TELEMETRY_ADMISSION`.
The opaque admission ID is only a lookup key: the trusted callback must check/consume the owning
backend's current exact authorization. A caller-supplied JSON boolean, nonce, or schema-valid
manifest is not authority. There is no asynchronous gap between that final check and request start.

One 30-second deadline covers secret resolution, DNS, connect, TLS and response reading. Caller
abort and the optional construction lifetime signal cancel the attempt. `close(): Promise<void>`
permanently refuses new posts, aborts active attempts and drains owned DNS/request/socket/agent
work. Secret callbacks receive the attempt signal and must cooperate to stop their underlying work;
if one ignores abort, its completion/rejection is fenced and cannot start a late network request.
The transport cannot terminate work independently owned by that trusted callback.

`post` returns a closed `TelemetryResult`: a fixed failure code or HTTP status, at most 64 KiB of
acknowledgement bytes, response headers bounded at 16 KiB, and an optional numeric Retry-After hint. Only 429/503 hints with strict
syntax are returned, clamped to 0–300,000 milliseconds; the sender owns retry policy. Redirects
are refused. Error response bodies are discarded. Exceptions, response headers, body text,
secret values and abort reasons do not enter failure results or causes. Response bytes and even
HTTP 2xx do not prove durable acceptance: the owning sender must verify the receiver's response
before recording a receipt.

Focused verification lives in `test/telemetry-network.test.ts` and
`test/telemetry-network.slow.test.ts`. The latter uses only owned loopback UDP/TLS fixtures, with
per-test DNS server and CA settings. Its published key/certificate are synthetic test fixtures,
never deployment credentials. The tests do not contact the configured public test addresses.

## Private continuity witnesses

`openObserverContinuityStore` serializes private witness operations on its admitted
root. `write(key, value, signal, expected?)` retains its existing semantics:
omitted or undefined expected values allow replacement; null is a value to match.
`writeIfAbsent(key, value, signal)` uses exclusive publication on that same owner.
An existing head, including an equal value, remains unchanged and refuses with
`observerContinuityWitnessChanged`. Creation always waits for its original work
and cleanup to drain before settling after cancellation, including when ordinary
writes use the default early-cancellation behavior. After an uncertain result,
the owning backend must read back and validate its original enrollment; creation
does not establish source continuity or authorization by itself.
