"""#26 Stage 0, TC-26-03 off arm: stock AGH on the 30 held-out HumanEval+ problems, once each.

Same AGH runtime and command line as the WorkBuddy arm (the linux SEA build, `agh -p --standalone
--permission full-access --mode stream-json`, a fresh home with one openai-completions route), in a
fresh `python:3.12-slim` container per problem. Settings follow the unified baseline: standard preset
(the default), full access, unattended (`-p`), contextWindow / maxOutputTokens from the run config,
900 s per session. Model calls go to the budget proxy (`--proxy`, run id in its path).

The workspace holds only solution.py (the problem's prompt). The problem record (with the inputs and
the canonical solution) stays outside every workspace; grading runs `evalplus_grade.py` (official
EvalPlus rules, pass@1 over base + plus inputs) in a separate container with no network.

The key is read from the environment variable named by the run config's keyEnv and handed to docker
by name (`-e AGNES_SECRET_EVAL_KEY`), never on a command line.

  python3 -I evalplus_off.py --config run-config.deepseek.json --data HumanEvalPlus-v0.1.10.jsonl.gz \
    --split evalplus/split.json --agh-dist <harness2>/dependencies/agh/dist \
    --proxy http://host.docker.internal:4626/run/s0-off-deepseek --out <dir> [--first N] [--workers 2]
"""

from __future__ import annotations

import argparse
import concurrent.futures as cf
import gzip
import hashlib
import json
import os
import re
import shutil
import subprocess
import time
from pathlib import Path

HERE: Path = Path(__file__).resolve().parent
GRADER = HERE / "evalplus" / "evalplus_grade.py"
IMAGE = "python:3.12-slim"
DOCKER = shutil.which("docker") or "/usr/local/bin/docker"


def prompt_text(entry_point: str) -> str:
    # Same request as tools/rsi-eval/transfer/evalplus.ts promptText (the earlier off arm).
    return (
        f"Implement the function `{entry_point}` in solution.py so that it does what its docstring says, "
        "for every valid input including edge cases, not only the examples. Keep its name and signature; you may "
        "add helper functions and imports from the Python standard library. Leave the finished code in solution.py."
    )


def task_id_of(problem_id: str) -> str:
    m = re.fullmatch(r"HumanEval/(\d+)", problem_id)
    if not m:
        raise ValueError(problem_id)
    return f"ep-humaneval-{int(m.group(1)):03d}"


def profile(cfg: dict, base_url: str) -> dict:
    model = cfg["model"]
    return {
        "name": "local-dev",  # the packaged build boots only this profile name
        "adapters": {"secrets": {"kind": "env"}},
        "provider": {
            "package": "@agnes/ai",
            "routes": [{
                "route": "eval", "api": cfg["api"], "baseUrl": base_url,
                "credentialRef": "secret://eval/key",
                "models": [{
                    "id": model, "name": model, "api": cfg["api"], "route": "eval", "baseUrl": base_url,
                    "reasoning": True, "input": ["text"],
                    "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0},
                    "contextWindow": cfg["contextWindow"], "maxTokens": cfg["maxOutputTokens"],
                    "toolCallFormats": ["native"], "thinkingReplay": "native", "contract_id": None,
                }],
            }],
        },
    }


RUN = r"""
set -u
export AGH_HOME=/tmp/agh-home
mkdir -m 700 $AGH_HOME
printf '{"version":1,"instanceId":"%s"}\n' "$(cat /proc/sys/kernel/random/uuid)" > $AGH_HOME/home-layout.json
chmod 600 $AGH_HOME/home-layout.json
mkdir -m 700 $AGH_HOME/profiles $AGH_HOME/profiles/local-dev
cp /run-in/profile.yaml $AGH_HOME/profiles/local-dev/profile.yaml
# A frozen harness (--harness), installed as the WorkBuddy AGH agent installs it: the home overlay, the helper
# scripts, and c1 as the first section of the user AGENTS.md.
if [ -d /run-in/h ]; then
  [ ! -d /run-in/h/home ] || cp -R /run-in/h/home/. $AGH_HOME/
  [ ! -d /run-in/h/scripts ] || { mkdir -p "$HOME/harness_scripts" && cp -R /run-in/h/scripts/. "$HOME/harness_scripts/"; }
  if [ -s /run-in/h/systemprompt.md ]; then
    { printf '## System instructions\n\n'; cat /run-in/h/systemprompt.md; printf '\n\n'
      [ ! -f $AGH_HOME/AGENTS.md ] || cat $AGH_HOME/AGENTS.md; } > /tmp/agents.md && cp /tmp/agents.md $AGH_HOME/AGENTS.md
  fi
fi
find $AGH_HOME -type f ! -name '*.db*' | sed "s#^$AGH_HOME/##" | sort > /run-out/home-before.txt
ln -sf "$(ls /opt/agh/agnes-linux-* | head -1)" /usr/local/bin/agh
cd /workspace
date -u +%s > /run-out/agh-start
agh -p "$(cat /run-in/prompt.txt)" --standalone --profile local-dev --permission full-access \
  --model primary=eval/"$MODEL" --mode stream-json --timeout "$TIMEOUT" > /run-out/agh.jsonl 2> /run-out/agh.err
echo $? > /run-out/exit-code
date -u +%s > /run-out/agh-end
find $AGH_HOME -type f ! -name '*.db*' | sed "s#^$AGH_HOME/##" | sort > /run-out/home-after.txt
"""


def ledger(stream: Path) -> dict:
    tok = {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "reasoning": 0, "calls": 0}
    result = None
    if not stream.is_file():
        return {"tokens": None, "result": None}
    for ln in stream.read_text(errors="replace").splitlines():
        if '"agnes-cli-result/v1"' in ln:
            try:
                r = json.loads(ln)
                result = {k: r.get(k) for k in ("reason", "exitCode", "error")}
            except json.JSONDecodeError:
                pass
        elif '"cost/ledger"' in ln:
            try:
                t = ((json.loads(ln).get("event") or {}).get("data") or {}).get("tokens") or {}
            except json.JSONDecodeError:
                continue
            for k in ("input", "output", "cacheRead", "cacheWrite", "reasoning"):
                tok[k] += int(t.get(k) or 0)
            tok["calls"] += 1
    return {"tokens": tok, "result": result}


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--config", type=Path, required=True)
    p.add_argument("--data", type=Path, required=True)
    p.add_argument("--split", type=Path, required=True)
    p.add_argument("--agh-dist", type=Path, required=True)
    p.add_argument("--proxy", required=True, help="base URL incl. /run/<runId> (the upstream already ends in /v1), as the container sees it")
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--first", type=int, default=0)
    p.add_argument("--skip", type=int, default=0)
    p.add_argument("--workers", type=int, default=2)
    p.add_argument("--only", default="", help="comma list of task ids (ep-humaneval-NNN): an infra rerun or a regression recheck")
    p.add_argument("--timeout", type=int, default=900)
    p.add_argument("--harness", type=Path, default=None,
                   help="frozen harness tree (TC-26-03 frozen arm); needs the Harness² venv python")
    a = p.parse_args()

    cfg = json.loads(a.config.read_text())
    split = json.loads(a.split.read_text())
    raw = a.data.read_bytes()
    if hashlib.sha256(raw).hexdigest() != split["dataSha256"]:
        raise SystemExit("data file is not the one the split was made from")
    records = {}
    for line in gzip.decompress(raw).decode().splitlines():
        if line.strip():
            rec = json.loads(line)
            records[task_id_of(rec["task_id"])] = (rec, line.strip())
    ids = split["heldOut"][a.skip:]
    if a.first:
        ids = ids[: a.first]
    if a.only:
        want = [t.strip() for t in a.only.split(",") if t.strip()]
        unknown = [t for t in want if t not in split["heldOut"]]
        if unknown:
            raise SystemExit(f"not held-out tasks: {unknown}")
        ids = want
    key = os.environ.get(cfg["keyEnv"])
    if not key:
        raise SystemExit(f"{cfg['keyEnv']} is not set (load the env file first)")
    env = {**os.environ, "AGNES_SECRET_EVAL_KEY": key}
    a.out.mkdir(parents=True, exist_ok=True)
    dist = a.agh_dist.resolve()
    prof = json.dumps(profile(cfg, a.proxy), indent=2) + "\n"
    staged, fp = None, "base"
    if a.harness:
        # The same materialisation the WorkBuddy `ag` substrate uses, so both frozen arms install one tree alike.
        from types import SimpleNamespace

        from harness2.core.runmark import fingerprint
        from harness2.substrate.agh import AghSubstrate

        harness = a.harness.resolve()
        fp = fingerprint(harness)
        staged = AghSubstrate().materialise(harness, SimpleNamespace(install_mode="agh_home"), {}).staging_dir

    def one(tid: str) -> dict:
        rec, line = records[tid]
        d = (a.out / tid).resolve()
        if d.exists():
            shutil.rmtree(d)
        for sub in ("ws", "in", "out", "grader"):
            (d / sub).mkdir(parents=True)
        (d / "ws" / "solution.py").write_text(rec["prompt"])
        (d / "in" / "prompt.txt").write_text(prompt_text(rec["entry_point"]))
        (d / "in" / "profile.yaml").write_text(prof)
        (d / "in" / "run.sh").write_text(RUN)
        if staged is not None:
            if fingerprint(harness) != fp:
                raise SystemExit(f"frozen harness {harness} changed during the run")
            h = d / "in" / "h"
            h.mkdir()
            if (staged / "_agh").is_dir():
                shutil.copytree(staged / "_agh", h / "home")
            if (staged / "scripts").is_dir():
                shutil.copytree(staged / "scripts", h / "scripts")
            if (staged / "systemprompt.md").is_file():
                shutil.copy2(staged / "systemprompt.md", h / "systemprompt.md")
        (d / "grader" / "problem.json").write_text(line + "\n")
        shutil.copy2(GRADER, d / "grader" / "evalplus_grade.py")
        name = f"h2eval-ep-{tid}-{os.getpid()}"
        t0 = time.time()
        run = subprocess.run(
            [DOCKER, "run", "--rm", "--name", name, "--memory", "3g", "--cpus", "2",
             "-v", f"{dist}:/opt/agh:ro", "-v", f"{d/'ws'}:/workspace", "-v", f"{d/'in'}:/run-in:ro",
             "-v", f"{d/'out'}:/run-out", "-e", "AGNES_SECRET_EVAL_KEY",
             "-e", f"MODEL={cfg['model']}", "-e", f"TIMEOUT={a.timeout}",
             IMAGE, "bash", "/run-in/run.sh"],
            env=env, capture_output=True, text=True, timeout=a.timeout + 300,
        )
        wall = time.time() - t0
        # The grader's own budget allows for a slow container start (seen: 4-6 min under Docker VM load); a grader
        # that still times out is an infra failure for this task, not a crash of the whole arm.
        try:
            grade = subprocess.run(
                [DOCKER, "run", "--rm", "--network", "none", "--memory", "2g",
                 "-v", f"{d/'grader'}:/g:ro", "-v", f"{d/'ws'}:/ws:ro", IMAGE,
                 "python3", "-I", "/g/evalplus_grade.py", "/g/problem.json", "/ws/solution.py"],
                capture_output=True, text=True, timeout=900,
            )
            verdict = (grade.stdout.strip().splitlines() or [""])[-1]
        except subprocess.TimeoutExpired:
            verdict = "GRADER TIMEOUT"
        ec = (d / "out" / "exit-code").read_text().strip() if (d / "out" / "exit-code").is_file() else ""
        row = {"task": tid, "problem": rec["task_id"], "pass": verdict.startswith("EVALPLUS PASS"),
               "verdict": verdict[:200], "wall_s": round(wall, 1), "docker_rc": run.returncode, "fingerprint": fp,
               # AGH killed (137 = SIGKILL, e.g. the Docker VM out of memory) is an infra failure: rerun once.
               # So is a container that never ran (Docker down) or a grader that gave no verdict.
               "agent_exit": ec, "infra": ec == "137" or not ec or not verdict.startswith("EVALPLUS "),
               **ledger(d / "out" / "agh.jsonl")}
        with (a.out / "results.jsonl").open("a") as f:
            f.write(json.dumps(row) + "\n")
        print(f"[{time.strftime('%H:%M:%S')}] {tid} {'PASS' if row['pass'] else 'FAIL'} {wall:.0f}s "
              f"{(row['result'] or {}).get('reason')}", flush=True)
        return row

    with cf.ThreadPoolExecutor(max_workers=max(1, a.workers)) as pool:
        rows = list(pool.map(one, ids))
    print(f"off arm: {sum(r['pass'] for r in rows)}/{len(rows)} pass")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
