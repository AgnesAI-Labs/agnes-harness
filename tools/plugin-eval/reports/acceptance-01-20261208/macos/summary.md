# macOS plugin lifecycle acceptance

- Platform `darwin 24.6.0 arm64`, Node `v24.20.0`, k=1.
- Arm A `94e65de5c0660fc30224434e91af50b7b700f9b7`.
- Arm B `20d42e34187950ccf2225d2f18ecb691e8b0daed`.
- Runner `436b5f325928c6be60b4876a3cc028f6c1083cfc` in both arms.

Arm B met every macOS acceptance threshold. The three matrix failures were the allowed checks for removing a running plugin in one command. All other checks passed.

[A/B acceptance table](../acceptance.md)

## Arm A (37 cases)

| kind | runs | drift | wrongVersionCalls | lostResults | duplicateRegistrations | upgradeFailNotReverted | missingDependencyFalseSuccess | outsideWrites | infraFailures |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| event | 11 | 12 | 0 | 0 | 0 | 2 | 0 | 0 | 0 |
| memory | 12 | 34 | 0 | 0 | 0 | 2 | 0 | 0 | 0 |
| tool | 12 | 13 | 0 | 0 | 0 | 2 | 0 | 0 | 0 |
| all | 2 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

### Matrix end state

| scenario | failed checks | restart drift | counters ≠ 0 |
| --- | --- | --- | --- |
| S-event-disable | — | — | — |
| S-event-enable | — | — | — |
| S-event-install | — | — | — |
| S-event-rollback | rollback: one command is enough (rollback alone leaves v1 trusted+enabled+running): want true got false | — | drift=1 |
| S-event-uninstall | remove: one command is enough for a running plugin: want 0 got 1 | — | drift=1 |
| S-event-upgrade-fail | cli says it went back to v1: want true got false<br>lock.version: want "v1" got "v3"<br>status.version: want "v1" got "v3" | — | drift=3, upgradeFailNotReverted=1 |
| S-event-upgrade | — | — | — |
| S-memory-disable | disable refused with memory provider reference: want true got false<br>running builtins stay running after disable refusal: want true got false<br>status.desired: want "enabled" got "installed-disabled"<br>status.actual: want "running" got "failed"<br>status.actualVersion: want "v1" got null<br>tree.rows: want 1 got 0<br>new session sees: want "v1" got "failed" | currentGenerationPackages<br>A after restart sees failed (want v1) | drift=9 |
| S-memory-enable | — | — | — |
| S-memory-install | — | — | — |
| S-memory-rollback | rollback: one command is enough (rollback alone leaves v1 trusted+enabled+running): want true got false | — | drift=1 |
| S-memory-uninstall | remove: one command is enough for a running plugin: want 0 got 1 | — | drift=1 |
| S-memory-upgrade-fail | cli says it went back to v1: want true got false<br>lock.version: want "v1" got "v3"<br>status.version: want "v1" got "v3"<br>new session sees: want "v1" got "failed" | status.memory.actual<br>status.memory.actualVersion<br>currentGenerationPackages<br>A after restart sees failed (want v1) | drift=8, upgradeFailNotReverted=1 |
| S-memory-upgrade | — | — | — |
| S-tool-disable | — | — | — |
| S-tool-enable | — | — | — |
| S-tool-install | — | — | — |
| S-tool-rollback | rollback: one command is enough (rollback alone leaves v1 trusted+enabled+running): want true got false | — | drift=1 |
| S-tool-uninstall | remove: one command is enough for a running plugin: want 0 got 1 | — | drift=1 |
| S-tool-upgrade-fail | cli says it went back to v1: want true got false<br>lock.version: want "v1" got "v3"<br>status.version: want "v1" got "v3" | — | drift=3, upgradeFailNotReverted=1 |
| S-tool-upgrade | — | — | — |

### TC runs

| run | failed checks | counters ≠ 0 |
| --- | --- | --- |
| S-tool-source-update | lock source points at relocated bytes: want true got false | drift=1 |
| TC-01-01 | — | — |
| TC-01-02-event | failed update terminal state: want "rolled-back" got "failed"<br>cli reports restored v1: want true got false<br>status.version restored to v1: want "v1" got "v3"<br>B sees v1: want "v1" got "none"<br>install record back to v1: want "v1" got "v3" | drift=5, upgradeFailNotReverted=1 |
| TC-01-02-memory | failed update terminal state: want "rolled-back" got "failed"<br>cli reports restored v1: want true got false<br>status.version restored to v1: want "v1" got "v3"<br>B sees v1: want "v1" got "failed"<br>install record back to v1: want "v1" got "v3"<br>other kind tool still v1 in B (no cascade): want "v1" got "failed"<br>other kind event still v1 in B (no cascade): want "v1" got "failed" | drift=7, upgradeFailNotReverted=1 |
| TC-01-02-tool | failed update terminal state: want "rolled-back" got "failed"<br>cli reports restored v1: want true got false<br>status.version restored to v1: want "v1" got "v3"<br>B sees v1: want "v1" got "none"<br>install record back to v1: want "v1" got "v3" | drift=5, upgradeFailNotReverted=1 |
| TC-01-03a-event | — | — |
| TC-01-03a-memory | — | — |
| TC-01-03a-tool | — | — |
| TC-01-03b-event | — | — |
| TC-01-03b-memory | first disable names the selected provider: want true got false<br>remove succeeds: want 0 got 1<br>lock has no entry: want null got {"version":"v1","trust":"trusted","enabled":false,"previous":null}<br>status has no row: want false got true<br>package dirs gone: want [] got ["@agh-eval01__memory","@agh-eval01__memory/index.mjs","@agh-eval01__memory/package.json"] | drift=5 |
| TC-01-03b-tool | — | — |
| TC-01-04-event | daemon starts after mid-transaction crash: want 0 got 2<br>transaction log cleared: want false got true | drift=2 |
| TC-01-04-memory | daemon starts after mid-transaction crash: want 0 got 2<br>transaction log cleared: want false got true | drift=2 |
| TC-01-04-tool | daemon starts after mid-transaction crash: want 0 got 2<br>transaction log cleared: want false got true | drift=2 |
| TC-01-05ab | 05a primaryStatus is blocked/dependency-missing: want "blocked/dependency-missing" got "blocked/activation-failed" | drift=1 |
| TC-01-05c | 05c new session refused with E_PROVIDER_UNKNOWN: want true got false | drift=1 |

## Arm B (37 cases)

| kind | runs | drift | wrongVersionCalls | lostResults | duplicateRegistrations | upgradeFailNotReverted | missingDependencyFalseSuccess | outsideWrites | infraFailures |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| event | 11 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| memory | 12 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| tool | 12 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| all | 2 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

### Matrix end state

| scenario | failed checks | restart drift | counters ≠ 0 |
| --- | --- | --- | --- |
| S-event-disable | — | — | — |
| S-event-enable | — | — | — |
| S-event-install | — | — | — |
| S-event-rollback | — | — | — |
| S-event-uninstall | remove: one command is enough for a running plugin: want 0 got 1 | — | drift=1 |
| S-event-upgrade-fail | — | — | — |
| S-event-upgrade | — | — | — |
| S-memory-disable | — | — | — |
| S-memory-enable | — | — | — |
| S-memory-install | — | — | — |
| S-memory-rollback | — | — | — |
| S-memory-uninstall | remove: one command is enough for a running plugin: want 0 got 1 | — | drift=1 |
| S-memory-upgrade-fail | — | — | — |
| S-memory-upgrade | — | — | — |
| S-tool-disable | — | — | — |
| S-tool-enable | — | — | — |
| S-tool-install | — | — | — |
| S-tool-rollback | — | — | — |
| S-tool-uninstall | remove: one command is enough for a running plugin: want 0 got 1 | — | drift=1 |
| S-tool-upgrade-fail | — | — | — |
| S-tool-upgrade | — | — | — |

### TC runs

| run | failed checks | counters ≠ 0 |
| --- | --- | --- |
| S-tool-source-update | — | — |
| TC-01-01 | — | — |
| TC-01-02-event | — | — |
| TC-01-02-memory | — | — |
| TC-01-02-tool | — | — |
| TC-01-03a-event | — | — |
| TC-01-03a-memory | — | — |
| TC-01-03a-tool | — | — |
| TC-01-03b-event | — | — |
| TC-01-03b-memory | — | — |
| TC-01-03b-tool | — | — |
| TC-01-04-event | — | — |
| TC-01-04-memory | — | — |
| TC-01-04-tool | — | — |
| TC-01-05ab | — | — |
| TC-01-05c | — | — |
