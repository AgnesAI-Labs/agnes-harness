# plugin-eval summary (3 runs)

| kind | runs | drift | wrongVersionCalls | lostResults | duplicateRegistrations | upgradeFailNotReverted | missingDependencyFalseSuccess | outsideWrites | infraFailures |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| event | 1 | 8 | 0 | 0 | 0 | 0 | 0 | 0 | 1 |
| memory | 1 | 8 | 0 | 0 | 0 | 0 | 0 | 0 | 1 |
| tool | 1 | 8 | 0 | 0 | 0 | 0 | 0 | 305 | 1 |

k-consistency: 100% (flaky: none)

## Matrix end state

| scenario | failed checks | restart drift | counters ≠ 0 |
| --- | --- | --- | --- |

## TC runs

| run | failed checks | counters ≠ 0 |
| --- | --- | --- |
| TC-01-04-event | runtime matches lock: want "v1" got null<br>one runtime-target row: want 1 got 0<br>transaction log cleared: want false got true<br>new session sees the lock version: want "v1" got "failed"<br>A still v1 after crash: want "v1" got "failed"<br>worker restarted: want true got false<br>new session after worker kill sees the lock version: want "v1" got "failed"<br>one runtime-target row after worker kill: want 1 got 0 | drift=8, infraFailures=1 |
| TC-01-04-memory | runtime matches lock: want "v1" got null<br>one runtime-target row: want 1 got 0<br>transaction log cleared: want false got true<br>new session sees the lock version: want "v1" got "failed"<br>A still v1 after crash: want "v1" got "failed"<br>worker restarted: want true got false<br>new session after worker kill sees the lock version: want "v1" got "failed"<br>one runtime-target row after worker kill: want 1 got 0 | drift=8, infraFailures=1 |
| TC-01-04-tool | runtime matches lock: want "v1" got null<br>one runtime-target row: want 1 got 0<br>transaction log cleared: want false got true<br>new session sees the lock version: want "v1" got "failed"<br>A still v1 after crash: want "v1" got "failed"<br>worker restarted: want true got false<br>new session after worker kill sees the lock version: want "v1" got "failed"<br>one runtime-target row after worker kill: want 1 got 0 | drift=8, outsideWrites=305, infraFailures=1 |
