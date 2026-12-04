"""Report of the RSI evaluation on Terminal-Bench 2.0 (tbrsi-<arm>-r<attempt>-<task> jobs).

usage: python3 tbrsi_report.py [--jobs ~/tb-pk/jobs] [--rejudge logs/rejudge-tbrsi.tsv] [--out report.md]

Per trial: pass (verifier reward 1, or the re-judged reward), AGH's own time (agh-start..agh-end), model
requests and tokens of the conversation and of the reviews (cost/ledger rows of the attempt's session, by lane),
reviews (x/core/refinement-run rows that ended), lessons in context at the start (blocks of the first
task-experience snapshot), lessons saved (managed paragraphs added to the workspace MEMORY.md, skills added).
Prices are assumed (no price known for the gateway): input 0.28, output 0.42, cache read 0.028 USD per 1M tokens.
"""

from __future__ import annotations

import argparse
import json
import random
import re
import shutil
import sqlite3
import tempfile
from collections import defaultdict
from pathlib import Path

PRICE = {"uncached": 0.28, "output": 0.42, "cache": 0.028}
JOB = re.compile(r"^tbrsi-(off|on)-r(\d)-(.+)$")
MANAGED = re.compile(r"<!-- refinement:(r[0-9a-z]{10}) -->")


def cost(u: dict) -> float:
    return sum(u[k] * PRICE[k] for k in PRICE) / 1e6


def managed(dir_: Path) -> set[str]:
    ids: set[str] = set()
    for f in dir_.glob("memory/workspaces/*/MEMORY.md"):
        ids |= set(MANAGED.findall(f.read_text(errors="replace")))
    return ids


def skills(listing: Path) -> set[str]:
    if not listing.is_file():
        return set()
    out, cur = set(), None
    for line in listing.read_text().splitlines():
        if line.endswith(":"):
            cur = line[:-1]
        elif cur and cur.endswith("/skills") and line:
            out.add(line)
    return out


def session_id(agent: Path) -> str | None:
    f = agent / "agh.jsonl"
    if not f.is_file():
        return None
    for line in reversed(f.read_text(errors="replace").splitlines()[-20:]):
        m = re.search(r'"sessionId":"([^"]+)"', line)
        if m:
            return m.group(1)
    return None


def from_db(agent: Path, sid: str | None) -> dict:
    out = {"main": {"requests": 0, "uncached": 0, "cache": 0, "output": 0},
           "review": {"requests": 0, "uncached": 0, "cache": 0, "output": 0},
           "reviews": 0, "review_states": {}, "in_context": 0, "refinement_rows": 0, "memory_note": False}
    db = agent / "sessions.db"
    if not db.is_file() or not sid:
        return out
    # A copy: the file may be in WAL mode, which a read-only open of the original cannot read.
    tmp = Path(tempfile.mkdtemp()) / "sessions.db"
    shutil.copy2(db, tmp)
    c = sqlite3.connect(tmp)
    first_snapshot = None
    for typ, lane, data in c.execute(
        "select type, lane, data from events where session_key = ? order by seq", (sid,)
    ):
        s = data if isinstance(data, str) else (data or b"").decode(errors="replace")
        lane = lane.decode() if isinstance(lane, bytes) else lane
        if typ == "cost/ledger":
            d = json.loads(s)
            t = d.get("tokens") or d.get("usage") or {}
            k = "main" if lane == "main" else "review"
            out[k]["requests"] += 1
            out[k]["uncached"] += int(t.get("input") or 0)
            out[k]["cache"] += int(t.get("cacheRead") or 0)
            out[k]["output"] += int(t.get("output") or 0)
        if "refine" in (typ or ""):
            out["refinement_rows"] += 1
        if typ == "x/core/refinement-run":
            d = json.loads(s)
            if d.get("state") in ("applied", "no-op", "rejected", "superseded", "cancelled", "unknown"):
                out["review_states"][d["state"]] = out["review_states"].get(d["state"], 0) + 1
        if typ == "user/message" and "[task-experience]" in s and first_snapshot is None:
            first_snapshot = s
        if typ == "user/message" and "memory:index" in s:
            out["memory_note"] = True
    out["reviews"] = sum(out["review_states"].values())
    if first_snapshot:
        # The session's first snapshot ends its header with "Delivered: <id> v<n>#<hash>, ..." when it
        # carries entries (saved lessons, memories); no such line means none were delivered.
        parts = json.loads(first_snapshot).get("content") or []
        text = "\n".join(p.get("text", "") for p in parts if isinstance(p, dict))
        m = re.search(r"^Delivered: (.+)$", text, re.M)
        out["in_context"] = len([x for x in m.group(1).split(",") if x.strip()]) if m else 0
    return out


def trial(job: Path, rejudged: dict) -> dict | None:
    m = JOB.match(job.name)
    if not m:
        return None
    dirs = [d for d in job.iterdir() if d.is_dir() and (d / "result.json").is_file()]
    if not dirs:
        return None
    d = dirs[0]
    agent = d / "agent"
    reward = rejudged.get(job.name)
    if reward is None:
        try:
            reward = float((d / "verifier" / "reward.txt").read_text().strip())
        except Exception:
            reward = None
    try:
        secs = int((agent / "agh-end").read_text()) - int((agent / "agh-start").read_text())
    except Exception:
        secs = None
    sid = session_id(agent)
    db = from_db(agent, sid)
    before, after = managed(agent / "before"), managed(agent / "after")
    sk_before, sk_after = skills(agent / "before" / "app-agh.txt"), skills(agent / "after" / "app-agh.txt")
    exception = json.loads((d / "result.json").read_text()).get("exception_info")
    return {
        "job": job.name, "arm": m.group(1), "attempt": int(m.group(2)), "task": m.group(3),
        "pass": reward == 1, "reward": reward, "agent_s": secs, "session": sid,
        "exception": (exception or {}).get("exception_type"),
        "setup": (agent / "rsi-setup.log").read_text(errors="replace").strip() if (agent / "rsi-setup.log").is_file() else "",
        "kept_state": (agent / "saved-ok").is_file(),
        "memory_in_context": len(before), "memory_saved": len(after - before),
        "skills_in_context": len(sk_before), "skills_saved": len(sk_after - sk_before),
        **db,
    }


def boot(diffs: list[float], n: int = 10000, seed: int = 20261204) -> tuple[float, float]:
    rnd = random.Random(seed)
    if not diffs:
        return (0.0, 0.0)
    means = sorted(sum(rnd.choice(diffs) for _ in diffs) / len(diffs) for _ in range(n))
    return (means[int(0.025 * n)], means[int(0.975 * n) - 1])


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--jobs", default=str(Path.home() / "tb-pk" / "jobs"))
    ap.add_argument("--rejudge", default=str(Path.home() / "tb-pk" / "logs" / "rejudge-tbrsi.tsv"))
    ap.add_argument("--out", default="tbrsi-report")
    a = ap.parse_args()
    rejudged = {}
    if Path(a.rejudge).is_file():
        for line in Path(a.rejudge).read_text().splitlines():
            job, rw = line.split("\t")[:2]
            rejudged[job] = float(rw)
    trials = [t for j in sorted(Path(a.jobs).glob("tbrsi-o*-r*-*")) if (t := trial(j, rejudged))]
    Path(a.out + ".json").write_text(json.dumps(trials, indent=1))
    by = defaultdict(list)
    for t in trials:
        by[(t["arm"], t["task"])].append(t)
    lines = ["# RSI on Terminal-Bench 2.0: on vs off", ""]
    lines += ["| arm | attempt | trials | pass | AGH min/trial | requests | uncached in | cache read | output | review calls | review tokens | cost/trial (assumed) | lessons in context | lessons saved |",
              "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
    for arm in ("off", "on"):
        for att in (1, 2, 3, None):
            ts = [t for t in trials if t["arm"] == arm and (att is None or t["attempt"] == att)]
            if not ts:
                continue
            n = len(ts)
            avg = lambda f: sum(f(t) for t in ts) / n  # noqa: E731
            lines.append(
                f"| {arm} | {att or 'all'} | {n} | {sum(t['pass'] for t in ts)}/{n} | "
                f"{avg(lambda t: (t['agent_s'] or 0) / 60):.1f} | {avg(lambda t: t['main']['requests']):.0f} | "
                f"{avg(lambda t: t['main']['uncached']):.0f} | {avg(lambda t: t['main']['cache']):.0f} | "
                f"{avg(lambda t: t['main']['output']):.0f} | {avg(lambda t: t['review']['requests']):.1f} | "
                f"{avg(lambda t: t['review']['uncached'] + t['review']['cache'] + t['review']['output']):.0f} | "
                f"${avg(lambda t: cost(t['main']) + cost(t['review'])):.3f} | "
                f"{avg(lambda t: t['memory_in_context'] + t['skills_in_context']):.1f} | "
                f"{avg(lambda t: t['memory_saved'] + t['skills_saved']):.1f} |")
    tasks = sorted({t["task"] for t in trials})
    lines += ["", "## Per task (passes over attempts 1, 2, 3)", "", "| task | off | on | on lessons saved (per attempt) |", "|---|---|---|---|"]
    diffs, diffs23 = [], []
    for task in tasks:
        row = {}
        for arm in ("off", "on"):
            ts = sorted(by[(arm, task)], key=lambda t: t["attempt"])
            row[arm] = " ".join(("P" if t["pass"] else "F") + f"{t['attempt']}" for t in ts)
        on = by[("on", task)]
        off = by[("off", task)]
        if on and off:
            diffs.append(sum(t["pass"] for t in on) / len(on) - sum(t["pass"] for t in off) / len(off))
            on23 = [t for t in on if t["attempt"] > 1]
            off23 = [t for t in off if t["attempt"] > 1]
            if on23 and off23:
                diffs23.append(sum(t["pass"] for t in on23) / len(on23) - sum(t["pass"] for t in off23) / len(off23))
        saved = " ".join(str(t["memory_saved"] + t["skills_saved"]) for t in sorted(on, key=lambda t: t["attempt"]))
        lines.append(f"| {task} | {row['off']} | {row['on']} | {saved} |")
    for name, ds in (("all attempts", diffs), ("attempts 2-3", diffs23)):
        if ds:
            lo, hi = boot(ds)
            lines.append(f"\nPaired on - off over {len(ds)} tasks ({name}): {100 * sum(ds) / len(ds):+.1f} pp, 95% CI [{100 * lo:+.1f}, {100 * hi:+.1f}]")
    Path(a.out + ".md").write_text("\n".join(lines) + "\n")
    print("\n".join(lines))


if __name__ == "__main__":
    main()
