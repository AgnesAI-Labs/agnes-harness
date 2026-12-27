# Windows protocol checks

The portable .NET 8 console test links these sources directly. The Windows helper,
its command line and the staged `diagnostics-v1` manifest are unchanged.

Run from the repository root with the workspace dependencies and .NET 8 SDK available.
The test project has no package references. Restore uses an empty local package source.

```sh
win=packages/computer-use/cua-windows
project=$win/native/Protocol.Tests/Protocol.Tests.csproj
mise exec -- node tools/toolchain/run.mjs --filter @agnes/cua-windows gen:check
mise exec -- node tools/toolchain/run.mjs exec vitest run "$win/test/protocol.test.ts" --maxWorkers=1
mise exec -- node tools/toolchain/run.mjs exec dotnet restore "$project" --source "$win/native/Protocol.Tests"
mise exec -- node tools/toolchain/run.mjs exec dotnet build "$project" --no-restore --disable-build-servers
mise exec -- node tools/toolchain/run.mjs exec dotnet run --project "$project" --no-build --no-restore
```

Run `mise exec -- node tools/toolchain/run.mjs exec node --import tsx packages/computer-use/cua-windows/scripts/generate-protocol.ts`
to regenerate `Methods.g.cs` from `SystemInputRequest`, the Windows `stateRequest`, `actionResults`, the wire
allowlist, protocol version and frame size. All 32 portable methods have request and
result rules. Only the 28 wire methods pass the native filter.

Both suites read the shared [request corpus](../../../cua-testkit/vectors/methods.json)
and [shared vectors](../../test/vectors.jsonl). Each line gives a case kind, expected
acceptance and input. Packet cases contain hex bytes including the four-byte big-endian
length. The positive packet wraps the sealed example from Swift's `ChannelTests`.
`Result` cases use the first accepted request for each method. Ordinary action receipts
default to `{"dispatched":true}`.

Each `["OperationResult", accepted, [request, result]]` line is self-contained.
Validate the request first. It must succeed even for a negative result case.
Then compare the result verdict for that exact request with `accepted`. This includes
tree-only deltas, partial comparisons, unchanged waits and target identity.
The shared view has no paging or system input. A Swift test can read these same
lines from `../../../cua-windows/test/vectors.jsonl` relative to `cua-macos/native/Tests`.
Use the original JSON types and keep these expectations separate from Mac paging tests.

For `WindowsRequest` scroll cases, the fourth field is the trusted test view
(`directedScroll` and the per-method `systemInput` list). It stays outside the request.
Pass the same view to `ExecutionRequest`, `Accepts` and `AcceptsResult`.
The portable default permits directed scrolling only. When that path is disabled,
only an explicit `true` with a scroll grant can pass, in either coordinate system.

`Frames` preserves the original UTF-8 bytes and accepts only the selected hello phase
or a sealed record. `ExecutionRequest` cases exercise the inner JSON separately.
Envelope validation proves structure only. Peer authentication, decryption, sequence
tracking, correlation, lease and permit verification belong to the future transport.
No operation can be dispatched from this test project.
