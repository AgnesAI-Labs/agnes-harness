"""#26 container-home check for frozen acceptance trials (D6: nothing changes the harness during acceptance).

Run with the Harness² venv, from the harness2 checkout:

    .venv/bin/python -I ../agh-src/tools/harness2-eval/home_check.py \
        --trials <E26>/runs/accept/B-developer --harness <E26>/frozen/B/developer [--trials … --harness base] --out <file>

For every trial under `--trials` (a dir holding `agent/home-before.txt`), with the same-index `--harness`
(a frozen tree, or `base` for B = A / the A arm):
- installed: the harness files in the AGH home before the run are exactly the frozen tree's materialised home
  overlay (plus AGENTS.md when c1 is non-empty), nothing missing, nothing extra;
- unchanged: after the run, the home holds no file under the harness surface that was not there before (no new
  skill, plugin, memory or AGENTS file); AGH's own runtime state (data/, diagnostics/, profile runtime files) is
  ignored;
- no learning state: no path after the run names memory, rsi or a learned/evolved store.
The file lists carry names, not contents: an in-place edit of an installed file is not visible here.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from types import SimpleNamespace

ENV_FILES = {"home-layout.json", "profiles/local-dev/profile.yaml"}
RUNTIME = re.compile(r"^(data/|diagnostics/|profiles/local-dev/(\.|agnes-lock\.json$))")
LEARNING = re.compile(r"(?i)(memory|(^|/)rsi(/|$)|learned|evolv)")


def expected(harness: str) -> set[str]:
    if harness == "base":
        return set()
    from harness2.substrate.agh import AghSubstrate

    staged = AghSubstrate().materialise(Path(harness).resolve(), SimpleNamespace(install_mode="agh_home"), {}).staging_dir
    home = staged / "_agh"
    files = {str(p.relative_to(home)) for p in home.rglob("*") if p.is_file()} if home.is_dir() else set()
    c1 = staged / "systemprompt.md"
    if c1.is_file() and c1.read_text(errors="replace").strip():
        files.add("AGENTS.md")
    return files


def lines(p: Path) -> set[str]:
    return {x for x in p.read_text().splitlines() if x.strip()} if p.is_file() else set()


def check(trials: Path, harness: str) -> list[dict]:
    want = expected(harness)
    rows = []
    for before_f in sorted(trials.rglob("agent/home-before.txt")):
        agent = before_f.parent
        before, after = lines(before_f), lines(agent / "home-after.txt")
        installed = before - ENV_FILES
        surface_after = {x for x in after if not RUNTIME.match(x)} - ENV_FILES
        row = {
            "trial": str(agent.parent.relative_to(trials)),
            "harness": "base" if harness == "base" else Path(harness).name,
            "missing": sorted(want - installed),
            "extra": sorted(installed - want),
            "added_after": sorted(surface_after - installed),
            "learning_paths": sorted(x for x in after if LEARNING.search(x)),
            "has_after": (agent / "home-after.txt").is_file(),
        }
        row["ok"] = row["has_after"] and not (row["missing"] or row["extra"] or row["added_after"] or row["learning_paths"])
        rows.append(row)
    return rows


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--trials", type=Path, action="append", required=True)
    p.add_argument("--harness", action="append", required=True)
    p.add_argument("--out", type=Path, required=True)
    a = p.parse_args(argv)
    if len(a.trials) != len(a.harness):
        raise SystemExit("--trials and --harness pair up one to one")
    rows = [r for t, h in zip(a.trials, a.harness) for r in check(t, h)]
    bad = [r for r in rows if not r["ok"]]
    a.out.write_text(json.dumps({"trials": len(rows), "failed": len(bad), "rows": rows}, indent=2) + "\n")
    print(f"home check: {len(rows)} trials, {len(bad)} failed" + "".join(f"\n  {r['trial']}: {r}" for r in bad))
    return 0 if rows and not bad else 1


if __name__ == "__main__":
    sys.exit(main())
