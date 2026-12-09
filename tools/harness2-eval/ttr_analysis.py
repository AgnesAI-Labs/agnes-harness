"""#26 supplement: paper-style per-task refinement (base1 -> inv1/dom1 probes -> agg1) on five hard tasks.

    python3 -I ttr_analysis.py --ttr <E26>/runs/ttr --out <file.json>

Every rollout under `<ttr>/rep*/wb/code/rollouts/<ns>__<task>__<arm>/*/*/` gives a reward (verifier/score.json)
and the number of model calls (`cost/ledger` events). A rollout whose agent ended on a model timeout with at
most two calls is void (gateway outage), not a score. Paired deltas (arm - base1) are taken over the
(rep, task) cells where both are valid; the CI is a percentile bootstrap over those cells.
Executors other than AGH write no agh.jsonl: their calls read 0 and only a missing score voids them.
"""

from __future__ import annotations

import argparse
import json
import random
import re
import sys
from collections import defaultdict
from pathlib import Path

ARMS = ("base1", "inv1", "dom1", "agg1")
NAME = re.compile(r"__(?P<task>[^/]+)__(?P<arm>base1|inv1|dom1|agg1)$")


def rollout(trial: Path) -> dict:
    agent = trial / "agent"
    log = agent / "agh.jsonl"
    text = log.read_text(errors="replace") if log.is_file() else ""
    calls = text.count('"cost/ledger"')
    timeout = '"code":"TIMEOUT"' in text
    score = trial / "verifier" / "score.json"
    reward = json.loads(score.read_text()).get("reward") if score.is_file() else None
    void = reward is None or (timeout and calls <= 2)
    return {"reward": reward, "calls": calls, "void": void}


def collect(ttr: Path) -> dict:
    cells: dict = defaultdict(dict)
    for rep in sorted(ttr.glob("rep*")):
        for ns in (rep / "wb" / "code" / "rollouts").glob("*"):
            m = NAME.search(ns.name)
            if not m:
                continue
            trials = sorted(t for t in ns.glob("*/*") if (t / "agent").is_dir())
            if not trials:
                continue
            cells[(rep.name, m["task"])][m["arm"]] = rollout(trials[-1])
    return cells


def boot(xs: list[float], n: int = 10000, seed: int = 26) -> tuple[float, float]:
    rnd = random.Random(seed)
    means = sorted(sum(rnd.choice(xs) for _ in xs) / len(xs) for _ in range(n))
    return means[int(0.025 * n)], means[int(0.975 * n) - 1]


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--ttr", type=Path, required=True)
    p.add_argument("--out", type=Path, required=True)
    a = p.parse_args(argv)
    cells = collect(a.ttr)
    rows = [{"rep": r, "task": t, **{arm: c.get(arm) for arm in ARMS}} for (r, t), c in sorted(cells.items())]
    summary = {}
    for arm in ("inv1", "dom1", "agg1"):
        d = [c[arm]["reward"] - c["base1"]["reward"] for c in cells.values()
             if arm in c and "base1" in c and not c[arm]["void"] and not c["base1"]["void"]]
        if d:
            lo, hi = boot(d)
            summary[arm] = {"n": len(d), "mean_delta": sum(d) / len(d), "ci95": [lo, hi],
                            "up": sum(x > 0 for x in d), "same": sum(x == 0 for x in d), "down": sum(x < 0 for x in d)}
    # The best of the three extra attempts against base1: what "more attempts" alone buys, as a ceiling.
    best = [max(c[x]["reward"] for x in ("inv1", "dom1", "agg1")) - c["base1"]["reward"] for c in cells.values()
            if all(x in c and not c[x]["void"] for x in ARMS)]
    if best:
        lo, hi = boot(best)
        summary["best_of_3_extra"] = {"n": len(best), "mean_delta": sum(best) / len(best), "ci95": [lo, hi]}
    void = sum(v["void"] for c in cells.values() for v in c.values())
    a.out.write_text(json.dumps({"summary": summary, "void_rollouts": void, "rows": rows}, indent=2) + "\n")
    for arm, s in summary.items():
        print(f"{arm:16s} n={s['n']:2d} mean {s['mean_delta']:+.3f} CI [{s['ci95'][0]:+.3f}, {s['ci95'][1]:+.3f}]"
              + (f"  up/same/down {s['up']}/{s['same']}/{s['down']}" if "up" in s else ""))
    print(f"void rollouts: {void}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
