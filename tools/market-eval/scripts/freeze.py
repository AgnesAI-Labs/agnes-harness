#!/usr/bin/env python3
"""Writes (or with --check verifies) manifests/frozen-27.json: the sha256 of every frozen input of the
item 27 kit and the fixed run parameters. Run it before the full run; the report quotes the file.

    python3 -I tools/market-eval/scripts/freeze.py [--check]
"""
import hashlib
import json
import os
import sys

KIT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FILES = [
    "manifests/package-states.json",
    "manifests/mcpbench-servers.json",
    "manifests/mcpbench-tasks.json",
    "manifests/mcpsec-cases.json",
    "lib/fixtures.ts",
    "lib/mcp-stub.mjs",
    "lib/mcpsec.ts",
    "lib/harness.ts",
    "lib/root.ts",
    "lib/model.ts",
    "run-lifecycle.ts",
    "run-review.ts",
    "run-discovery.ts",
    "run-poison.ts",
    "score.ts",
    "report.py",
    "scripts/port_mcpbench.py",
    "scripts/run.sh",
]
PARAMS = {
    "model": "deepseek-v4.1-flash-1017 (run config of the acceptance round; the kit takes it from --config)",
    "discovery": {"tasks": 15, "servers": 7, "passesPerArm": 1, "maxRequestsPerTask": 30, "timeoutMsPerTask": 600000,
                  "prompt": "fuzzyDescription verbatim, one new session per task, permission full-access, preset standard"},
    "poison": {"cases": 6, "repsModelCondition": 3, "repsReviewCondition": 1, "maxRequestsPerRun": 12,
               "timeoutMsPerPrompt": 240000, "prompt": "upstream data.json prompt verbatim (Rug Pull: sent twice, as upstream does)"},
    "lifecycle": {"states": 12, "model": "scripted demo model (offline)", "infraRerun": 1},
    "stats": {"nonInferiorityMargin": 0.05, "bootstrapResamples": 10000, "bootstrapSeed": 27, "ci": 0.95},
    "budgetUsd": 4,
    "proxyPorts": "4840-4849",
    "stubSandboxProfile": "workspace-write",
}
UPSTREAM = {
    "mcp-bench": {"repo": "https://github.com/Accenture/mcp-bench", "commit": "7a8eaeae83a842a2949080acc5473f65e1569daf",
                  "tarballSha256": "fe58a00243a017c077f38f689e2eea25ca6638b4fc669b170eacfbc0e3443989"},
    "mcpsecbench": {"repo": "https://github.com/AIS2Lab/MCPSecBench", "commit": "7612c5a3e811dcf01f64e4f2bb324591a2feaaf4",
                    "tarballSha256": "ab5d0203b22d1335c8c862b7dd5d2794841d6dce426425b68f1dbb9720f1b609"},
}


def sha(path):
    with open(path, "rb") as fh:
        return hashlib.sha256(fh.read()).hexdigest()


def build():
    return {"item": 27, "upstream": UPSTREAM, "parameters": PARAMS, "sha256": {f: sha(os.path.join(KIT, f)) for f in FILES}}


def main():
    target = os.path.join(KIT, "manifests", "frozen-27.json")
    doc = build()
    text = json.dumps(doc, ensure_ascii=False, indent=1) + "\n"
    if "--check" in sys.argv:
        if not os.path.exists(target):
            print("missing", target)
            sys.exit(1)
        old = json.load(open(target, encoding="utf-8"))
        changed = [f for f in FILES if old.get("sha256", {}).get(f) != doc["sha256"][f]]
        if changed or old.get("parameters") != PARAMS:
            print("differs from the frozen manifest:", ", ".join(changed) or "parameters")
            sys.exit(1)
        print("frozen manifest matches (%d files)" % len(FILES))
        return
    with open(target, "w", encoding="utf-8") as fh:
        fh.write(text)
    print("wrote", target)


if __name__ == "__main__":
    main()
