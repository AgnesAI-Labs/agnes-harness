#!/usr/bin/env python3
"""Progress of a run folder: runs per arm, unscored runs, money per budget. python3 -I, no model calls.

    python3 -I scripts/status.py <out> <budget-dir> [<budget-dir> ...]
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

out = Path(sys.argv[1])
for arm_dir in sorted(p for p in out.iterdir() if (p / "runs").is_dir()):
    kinds: dict[str, int] = {}
    bad = []
    for f in (arm_dir / "runs").glob("*/result.json"):
        r = json.loads(f.read_text(encoding="utf-8"))
        item = r["itemId"]
        kind = "traj" if r["suite"] == "traj" else "multi" if item.startswith("multi_turn") else "single"
        kind += "-hot" if r.get("phase") == "hot" else ""
        kinds[kind] = kinds.get(kind, 0) + 1
        if r.get("unscored"):
            bad.append(f"{r['runId']} ({r['unscored']})")
    print(arm_dir.name, dict(sorted(kinds.items())), "unscored:", bad or "none")
for d in sys.argv[2:]:
    total = 0.0
    for f in Path(d).glob("usage-*.jsonl"):
        for line in f.read_text(encoding="utf-8").splitlines():
            total += json.loads(line).get("costUsd", 0)
    print(Path(d).name, f"spent USD {total:.4f}", "EXHAUSTED" if (Path(d) / "BUDGET_EXHAUSTED").exists() else "")
