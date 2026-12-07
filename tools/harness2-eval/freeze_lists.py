"""Freeze the #26 dev and acceptance task lists from the official Harness² split.

Input: the file `scripts/split_tasks.py --bench wb --subset code --seed 42 --train-fraction 0.5`
wrote (train = dev pool, test = acceptance pool). Output (JSON, with a sha256 file next to it):
  acceptance: 2 tasks per role from `test`, ordered round-robin by role (so the first two,
              the smoke, are two different roles);
  dev:        1 task per role from `train`, plus a reserve order for roles where the first
              dev task adopts nothing.
Roles come from each task's task.toml `metadata.role`. Draws use random.Random(f"{seed}:{kind}:{role}")
over the sorted ids, so the lists depend only on the split file and the seed.

Run with the Harness² environment (it reads task.toml through harness2.benchmarks.tasks):
  .venv/bin/python -I freeze_lists.py <split.json> <out.json> [--seed 42]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import random
from collections import defaultdict
from pathlib import Path

from harness2.benchmarks.tasks import discover


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("split", type=Path)
    p.add_argument("out", type=Path)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--per-role", type=int, default=2)
    a = p.parse_args()
    split = json.loads(a.split.read_text())
    roles = discover("wb", "code")
    if set(split["train"]) & set(split["test"]):
        raise SystemExit("split overlaps")

    def by_role(ids):
        out = defaultdict(list)
        for t in sorted(ids):
            out[roles[t]].append(t)
        return out

    test, train = by_role(split["test"]), by_role(split["train"])
    order = sorted(test)
    picks = {r: random.Random(f"{a.seed}:acceptance:{r}").sample(test[r], a.per_role) for r in order}
    acceptance = [picks[r][i] for i in range(a.per_role) for r in order]
    dev_order = {r: random.Random(f"{a.seed}:dev:{r}").sample(train[r], len(train[r])) for r in sorted(train)}
    data = {
        "benchmark": "wb-code",
        "split_file": a.split.name,
        "split_sha256": hashlib.sha256(a.split.read_bytes()).hexdigest(),
        "seed": a.seed,
        "acceptance": acceptance,
        "acceptance_roles": {t: roles[t] for t in acceptance},
        "smoke": acceptance[:2],
        "dev": [dev_order[r][0] for r in sorted(dev_order)],
        "dev_reserve": {r: ids[1:] for r, ids in dev_order.items()},
    }
    a.out.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
    digest = hashlib.sha256(a.out.read_bytes()).hexdigest()
    Path(str(a.out) + ".sha256").write_text(f"{digest}  {a.out.name}\n")
    print(json.dumps({"acceptance": acceptance, "dev": data["dev"], "sha256": digest}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
