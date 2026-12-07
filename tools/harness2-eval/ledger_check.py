"""#26 TC-26-05: AGH's own ledger against the budget proxy's log, for one proxy run id.

    python3 -I ledger_check.py --usage <runs>/accept/usage.jsonl --run-id acc-B --trials <runs>/accept/B-algo \
        [--trials …] [--since ISO] [--until ISO] --out <file>

Ledger side: every `cost/ledger` event (purpose inference) in each trial's `agent/agh.jsonl` under `--trials`.
Proxy side: the 200 rows of `--usage` with that run id (and in the time window, when given). Compared per token
field (input = uncached input, cacheRead, output) and on the total; the gate is |ledger - proxy| / proxy <= 5%.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

FIELDS = ("input", "cacheRead", "output")


def ledger(trials: list[Path]) -> tuple[dict[str, int], int, int]:
    tot = dict.fromkeys(FIELDS, 0)
    n_trials = calls = 0
    for root in trials:
        for f in sorted(root.rglob("agent/agh.jsonl")):
            n_trials += 1
            for line in f.read_text(errors="replace").splitlines():
                if '"cost/ledger"' not in line:
                    continue
                try:
                    data = json.loads(line)["event"]["data"]
                except (ValueError, KeyError, TypeError):
                    continue
                if data.get("purpose", "inference") != "inference":
                    continue
                calls += 1
                for k in FIELDS:
                    tot[k] += int((data.get("tokens") or {}).get(k) or 0)
    return tot, n_trials, calls


def proxy(usage: Path, run_id: str, since: str, until: str) -> tuple[dict[str, int], int]:
    tot = dict.fromkeys(FIELDS, 0)
    n = 0
    for line in usage.read_text().splitlines():
        if not line.strip():
            continue
        r = json.loads(line)
        if r.get("runId") != run_id or r.get("status") != 200:
            continue
        if (since and r["ts"] < since) or (until and r["ts"] > until):
            continue
        n += 1
        for k in FIELDS:
            tot[k] += int(r.get(k) or 0)
    return tot, n


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--usage", type=Path, required=True)
    p.add_argument("--run-id", required=True)
    p.add_argument("--trials", type=Path, action="append", required=True)
    p.add_argument("--since", default="")
    p.add_argument("--until", default="")
    p.add_argument("--out", type=Path, required=True)
    a = p.parse_args(argv)
    lt, n_trials, calls = ledger(a.trials)
    pt, rows = proxy(a.usage, a.run_id, a.since, a.until)
    lt["total"], pt["total"] = sum(lt.values()), sum(pt.values())
    diff = {k: (lt[k] - pt[k]) / pt[k] if pt[k] else None for k in lt}
    ok = diff["total"] is not None and abs(diff["total"]) <= 0.05
    res = {"run_id": a.run_id, "trials": n_trials, "ledger_calls": calls, "proxy_rows": rows,
           "ledger": lt, "proxy": pt, "rel_diff": diff, "threshold": 0.05, "pass": ok}
    a.out.write_text(json.dumps(res, indent=2) + "\n")
    print(f"{a.run_id}: {n_trials} trials, ledger {calls} calls / proxy {rows} rows, total diff "
          f"{diff['total']:+.2%} " + ("PASS" if ok else "FAIL") if diff["total"] is not None else "no proxy rows")
    return 0


if __name__ == "__main__":
    sys.exit(main())
