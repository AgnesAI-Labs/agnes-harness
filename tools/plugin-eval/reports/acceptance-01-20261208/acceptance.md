# Plugin lifecycle A/B acceptance

| Check | Arm A | Arm B | Result |
| --- | --- | --- | --- |
| Runner revision and file digests | 436b5f325928c6be60b4876a3cc028f6c1083cfc | 436b5f325928c6be60b4876a3cc028f6c1083cfc | Pass |
| upgradeFailNotReverted = 0 | 0/6 | 6/6 | Pass |
| Failed upgrade leaves v1 in lock and status | 0/6 | 6/6 | Pass |
| Failed upgrade exits nonzero and reports rollback to v1 | 0/6 | 6/6 | Pass |
| New session B uses v1 after failed upgrade | 2/6 | 6/6 | Pass |
| v3 reached activation and the operation ended rolled-back | 0/3 | 3/3 | Pass |
| Failed upgrade probe with a prior restart | 0/3 | 3/3 | Pass |
| Memory failed upgrade survives restart | 0/1 | 1/1 | Pass |
| One-command rollback runs trusted v1 | 0/3 | 3/3 | Pass |
| Selected memory disable is refused, builtins still running, restart consistent | 0/1 | 1/1 | Pass |
| Selected memory removal succeeds after closing A | 0/1 | 1/1 | Pass |
| Daemon crash with a live journal recovers and clears the journal | 0/3 | 3/3 | Pass |
| 05a reports blocked/dependency-missing | 0/1 | 1/1 | Pass |
| 05b Web rejects unavailable MCP and names it | 1/1 | 1/1 | Pass |
| missingDependencyFalseSuccess = 0 | 0 | 0 | Pass |
| 05c refuses with E_PROVIDER_UNKNOWN | 0/1 | 1/1 | Pass |
| 05c does not fall back to file memory | 1/1 | 1/1 | Pass |
| Identical bytes from a new source update the lock | 0/1 | 1/1 | Pass |
| CLI and SDK field diagnostics | 0/2 | 2/2 | Pass |
| Unix socket cleanup | 0/2 | 2/2 | Pass |
| Matrix at least 17/21 and failures limited to expected cells | 11/21 | 18/21 | Pass |
| Matrix restart consistency | 19/21 | 21/21 | Pass |
| Drift outside the direct-remove checks | 57 | 0 | Pass |
| wrongVersionCalls = 0 | 0 | 0 | Pass |
| lostResults = 0 | 0 | 0 | Pass |
| duplicateRegistrations = 0 | 0 | 0 | Pass |
| outsideWrites = 0 | 0 | 0 | Pass |
| Version isolation and tool/event uninstall nonregression | 6/6 | 6/6 | Pass |
| Infrastructure failures after retry | 0 | 0 | Excluded |

Failed checks, restart differences, and incomplete cases are recorded in the arm summaries.

## Matrix failures outside the allowed cells

- Arm A: S-event-rollback, S-event-upgrade-fail, S-memory-rollback, S-memory-upgrade-fail, S-tool-rollback, S-tool-upgrade-fail.
- Arm B: none.

[macOS details](macos/summary.md) · [Linux status](linux/summary.md) · [Windows status](windows/summary.md)
