# plugin-eval summary (36 runs)

| kind | runs | drift | wrongVersionCalls | lostResults | duplicateRegistrations | upgradeFailNotReverted | missingDependencyFalseSuccess | outsideWrites | infraFailures |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| event | 11 | 7 | 0 | 0 | 0 | 2 | 0 | 11 | 0 |
| memory | 12 | 28 | 0 | 0 | 0 | 2 | 0 | 12 | 0 |
| tool | 11 | 4 | 0 | 0 | 0 | 1 | 0 | 320 | 1 |
| all | 2 | 2 | 0 | 0 | 0 | 0 | 1 | 2 | 0 |

k-consistency: 100% (flaky: none)

## Matrix end state

| scenario | failed checks | restart drift | counters ≠ 0 |
| --- | --- | --- | --- |
| S-event-disable | — | — | outsideWrites=1 |
| S-event-enable | — | — | outsideWrites=1 |
| S-event-install | — | — | outsideWrites=1 |
| S-event-rollback | rollback: one command is enough (rollback alone leaves v1 trusted+enabled+running): want true got false | — | drift=1, outsideWrites=1 |
| S-event-uninstall | remove: one command is enough for a running plugin: want 0 got 1 | — | drift=1, outsideWrites=1 |
| S-event-upgrade-fail | cli says it went back to v1: want true got false<br>lock.version: want "v1" got "v3"<br>status.version: want "v1" got "v3" | — | drift=3, upgradeFailNotReverted=1, outsideWrites=1 |
| S-event-upgrade | — | — | outsideWrites=1 |
| S-memory-disable | op cli exit code: want 0 got 1<br>status.actual: want "not-running" got "failed"<br>new session sees: want "none" got "failed" | currentGenerationPackages<br>A after restart sees failed (want v1) | drift=5, outsideWrites=1 |
| S-memory-enable | — | — | outsideWrites=1 |
| S-memory-install | — | — | outsideWrites=1 |
| S-memory-rollback | rollback: one command is enough (rollback alone leaves v1 trusted+enabled+running): want true got false | — | drift=1, outsideWrites=1 |
| S-memory-uninstall | remove: one command is enough for a running plugin: want 0 got 1 | — | drift=1, outsideWrites=1 |
| S-memory-upgrade-fail | cli says it went back to v1: want true got false<br>lock.version: want "v1" got "v3"<br>status.version: want "v1" got "v3"<br>new session sees: want "v1" got "failed" | status.memory.actual<br>status.memory.actualVersion<br>currentGenerationPackages<br>A after restart sees failed (want v1) | drift=8, upgradeFailNotReverted=1, outsideWrites=1 |
| S-memory-upgrade | — | — | outsideWrites=1 |
| S-tool-disable | — | — | outsideWrites=1 |
| S-tool-enable | — | — | outsideWrites=1 |
| S-tool-install | — | — | outsideWrites=310 |
| S-tool-rollback | rollback: one command is enough (rollback alone leaves v1 trusted+enabled+running): want true got false | — | drift=1, outsideWrites=1 |
| S-tool-uninstall | remove: one command is enough for a running plugin: want 0 got 1 | — | drift=1, outsideWrites=1 |
| S-tool-upgrade-fail | — | — | outsideWrites=1, infraFailures=1 |
| S-tool-upgrade | — | — | outsideWrites=1 |

## TC runs

| run | failed checks | counters ≠ 0 |
| --- | --- | --- |
| TC-01-01 | — | outsideWrites=1 |
| TC-01-02-event | B sees v1: want "v1" got "none"<br>install record back to v1: want "v1" got "v3" | drift=2, upgradeFailNotReverted=1, outsideWrites=1 |
| TC-01-02-memory | B sees v1: want "v1" got "failed"<br>install record back to v1: want "v1" got "v3"<br>other kind tool still v1 in B (no cascade): want "v1" got "failed"<br>other kind event still v1 in B (no cascade): want "v1" got "failed" | drift=4, upgradeFailNotReverted=1, outsideWrites=1 |
| TC-01-02-tool | B sees v1: want "v1" got "none"<br>install record back to v1: want "v1" got "v3" | drift=2, upgradeFailNotReverted=1, outsideWrites=1 |
| TC-01-03a-event | — | outsideWrites=1 |
| TC-01-03a-memory | — | outsideWrites=1 |
| TC-01-03a-tool | — | outsideWrites=1 |
| TC-01-03b-event | — | outsideWrites=1 |
| TC-01-03b-memory | remove succeeds: want 0 got 1<br>lock has no entry: want null got {"version":"v1","trust":"trusted","enabled":false,"previous":null}<br>status has no row: want false got true<br>package dirs gone: want [] got ["@agh-eval01__memory","@agh-eval01__memory/index.mjs","@agh-eval01__memory/package.json"] | drift=4, outsideWrites=1 |
| TC-01-03b-tool | — | outsideWrites=1 |
| TC-01-04-event | — | outsideWrites=1 |
| TC-01-04-memory | runtime matches lock: want "v2" got null<br>new session sees the lock version: want "v2" got "failed"<br>A still v1 after crash: want "v1" got "failed"<br>worker restarted: want true got false | drift=4, outsideWrites=1 |
| TC-01-04-tool | — | outsideWrites=1 |
| TC-01-05ab | 05a primaryStatus is blocked/dependency-missing: want "blocked/dependency-missing" got "blocked/activation-failed"<br>05b launch refused with MCP_UNAVAILABLE naming the connection: want true got false | drift=2, missingDependencyFalseSuccess=1, outsideWrites=1 |
| TC-01-05c | 05c new session refused with E_PROVIDER_UNKNOWN: want true got false | drift=1, outsideWrites=1 |

## Runner errors

- S-tool-upgrade-fail: daemon start failed
