# Working on Agnes Harness

Read [README.md](README.md), the [documentation](docs/README.md), and the relevant module before making changes. Development pull requests are currently limited to invited internal collaborators; see [CONTRIBUTING.md](CONTRIBUTING.md).

## Repository map

- `packages/`: protocol, Core, Host, daemon, clients, extensions and supporting libraries.
- `examples/`: runnable plugin examples and explicit test fixtures.
- `docs/`: user guides, extension tutorials, architecture and maintenance policies.
- `tools/`: generation, acceptance checks, documentation verification and repository guards.
- `third-party/`: dependency provenance; root `NOTICE` and package-local licenses cover attribution.

Use the [source map](docs/develop/source-map.md) to locate the owning module. Preserve package boundaries and consume declared exports. Protocol schemas and generators own generated types and reference documents.

## Workflow

1. Inspect Git status, the configured remotes and recent changes. Preserve other contributors' work; integrate remote changes without rewriting shared history.
2. For changes to public APIs, architecture, storage or security boundaries, describe the design and compatibility impact before implementation.
3. Keep changes focused. Update the affected guides, contracts and meaningful tests in the same change.
4. Run checks appropriate to the affected behavior. Report the commands, results, failures and untested environments accurately.
5. Review the final diff before committing. Commit, push and publish only within the user's or maintainer's authorization.

## Local AGH deployments

Use the existing `~/.agh` for every local AGH launch, deployment and restart from this project, across
branches and worktrees. Set `AGH_HOME="$HOME/.agh"` for the Web launcher and daemon and reuse the
existing profile, model accounts, sessions and settings. Only create or switch to a separate home
when the user explicitly requests it. If the existing home cannot be used, report the issue and
preserve its contents.

## Build and checks

The development/CI Node patch is owned by the project lead in `.node-version`; `engines.node` in
`package.json` is the supported user range, and `packageManager` owns the pnpm pin. Prepare the
repository-local mise configuration with `mise trust` and `mise install`. Use ONE verification
entry from the repository root, appending ordinary pnpm arguments:

```sh
mise exec -- node tools/toolchain/run.mjs
mise exec -- node tools/toolchain/run.mjs typecheck
mise exec -- node tools/toolchain/run.mjs test:guards
mise exec -- node tools/toolchain/run.mjs exec vitest run <file> --maxWorkers=1
```

The entry checks Node, pnpm and a package-manager child, then runs the selected existing command.
It uses the selected executable and scopes runtime resolution to its own build/check subprocesses;
no shell/global PATH edits are required. `pnpm run doctor:toolchain` checks an already configured
shell; standard typecheck, test, guards and browser entries refuse a mismatched runtime before work.
Use this entry for installs and builds too (`install --frozen-lockfile`, `--filter @agnes/cli build:local`).
Verification reports must record actual `process.version` (the entry also prints `process.execPath`).
Developer/AI windows must not change global environments or independently bump toolchain versions.
The lead checks patch updates periodically, applies security fixes promptly in a separate maintenance
change, and evaluates major upgrades separately. Use isolated homes for automated tests and
disposable fixtures. Reused daemons retain their original runtime. After an upgrade, restart
only the instance you own or the one the user explicitly asks you to restart.

Existing commands (replace their leading `pnpm` with the entry above):

```sh
pnpm install --frozen-lockfile
pnpm --filter @agnes/host build:native
pnpm --filter @agnes/system-node build:native
pnpm typecheck
pnpm lint
pnpm gen:check
node tools/public-docs/verify.mjs
pnpm exec vitest run tools/guards/src --maxWorkers=1
```

Run affected package tests from the repository root. `pnpm test` runs the fast tier, `pnpm test:heavy` runs the real-process and large-data tests (`*.e2e.test.ts`, `*.slow.test.ts`), and `pnpm test:all` runs both. Run a single file of either tier with `pnpm exec vitest run <file>`. A focused test command must actually execute matching tests. For a complete local runtime, follow the [installation guide](docs/guide/install.md).

## Tests

Keep the suite growing only where behavior grows.

- Prefer extending an existing test over adding a new one. For a bug fix, add the failing case to the nearest existing test (a new row in a parameterized table, or a stronger assertion) so it fails before the fix and passes after it. Add a new test or test file only for behavior no existing test covers.
- Test observable behavior at the module's contract: inputs, outputs, persisted state, emitted events and errors. Do not pin internal call counts, private helpers, incidental ordering or exact byte layouts unless that layout is itself the contract, such as a wire format, a prompt prefix or the ledger.
- Delete tests together with the code they cover. When a change makes a test redundant because its assertions are covered elsewhere, remove or merge it in the same change and name the covering test in the commit message.
- Choose the tier by file name. A test that starts real daemon, worker or CLI processes is `*.e2e.test.ts`; one that builds large ledgers or waits on real timers is `*.slow.test.ts`. Both run in the heavy tier; every other test file runs in the fast tier.

## Engineering boundaries

- Keep session facts and authorization decisions in their owning backend modules; clients render and request operations through supported interfaces.
- Maintain fail-closed behavior, lifecycle cleanup, cancellation and recovery semantics. Test refusal and failure paths when changing them.
- External UI libraries belong in `packages/web-ui`; other packages use its exports. Preserve the shared theme tokens, accessibility, CSP and public skin hooks.
- Keep guards meaningful. Update exact line budgets or fixture allowances only for reviewed changes; do not remove checks to hide a regression.
- Preserve third-party licenses, copyright notices and source attribution. Update dependency provenance when changing dependencies.
- Keep credentials, customer data, private traces, machine-specific configuration and internal project records out of the repository. Use isolated homes and synthetic accounts for tests.

Release requirements are in [release checks](docs/maintainers/release.md); document maintenance is described in [the maintenance guide](docs/maintainers/maintenance.md).
