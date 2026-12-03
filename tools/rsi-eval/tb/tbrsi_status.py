"""One line per finished tbrsi trial: job, reward, AGH seconds, exit code, setup result, infra markers.

usage: python3 tbrsi_status.py [--jobs ~/tb-pk/jobs]
Infra markers (the run is voided and redone): AUTH / TRANSPORT / E_STORAGE_FAULT in agh.err or agh.jsonl's
result, a daemon that never became ready, a setup failure, or a verifier that could not run (no ctrf and a
download error in its output).
"""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path

INFRA = re.compile(r"error/(AUTH|TRANSPORT)|E_STORAGE_FAULT|did not become ready|daemon NOT ready")
VERIFIER_INFRA = re.compile(r"Failed to connect to host\.docker\.internal|uvx: command not found|Could not resolve host")


def status(job: Path) -> str | None:
    dirs = [d for d in job.iterdir() if d.is_dir() and (d / "result.json").is_file()]
    if not dirs:
        return None
    d = dirs[0]
    a, v = d / "agent", d / "verifier"
    rd = lambda p: p.read_text(errors="replace") if p.is_file() else ""  # noqa: E731
    reward = rd(v / "reward.txt").strip() or "-"
    try:
        secs = int(rd(a / "agh-end")) - int(rd(a / "agh-start"))
    except ValueError:
        secs = -1
    marks = []
    text = rd(a / "agh.err") + rd(a / "rsi-setup.log") + "\n".join(rd(a / "agh.jsonl").splitlines()[-3:])
    m = INFRA.findall(text)
    if m:
        marks.append("INFRA:" + ",".join(sorted(set(m))))
    if "FAILED" in rd(a / "rsi-setup.log"):
        marks.append("SETUP-FAILED")
    if not (v / "ctrf.json").is_file() and VERIFIER_INFRA.search(rd(v / "test-stdout.txt")):
        marks.append("VERIFIER-INFRA")
    exc = (json.loads(rd(d / "result.json")).get("exception_info") or {}).get("exception_type")
    if exc:
        marks.append("EXC:" + exc)
    if "on-r" in job.name and not (a / "saved-ok").is_file():
        marks.append("not-saved")
    return f"{job.name} reward={reward} agh={secs}s exit={rd(a / 'exit-code').strip() or '-'} {' '.join(marks)}"


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--jobs", default=str(Path.home() / "tb-pk" / "jobs"))
    for job in sorted(Path(ap.parse_args().jobs).glob("tbrsi-o*-r*-*")):
        line = status(job)
        if line:
            print(line)
