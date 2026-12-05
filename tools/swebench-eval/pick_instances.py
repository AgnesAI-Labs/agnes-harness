"""Fixed selection rule of TC-29-01 (#29 SuperAgent eval, Stage 0), decided before any run.

SWE-bench Lite, test split. Keep the instances of the small repositories (psf/requests, pallets/flask,
pytest-dev/pytest) whose gold patch touches exactly one file and changes at most 20 lines (added plus
removed lines of the diff, headers not counted). Sort by instance_id, take the first 10.

Writes instances.jsonl (instance_id, repo, base_commit, problem_statement, version, environment_setup_commit,
gold patch stats) and selection.json (the rule, the ids, the dataset revision, sha256 of instances.jsonl).

  python -I pick_instances.py --out <dir>   (needs the `datasets` package)
"""

import argparse
import hashlib
import json
import os

DATASET = "princeton-nlp/SWE-bench_Lite"
REPOS = ("psf/requests", "pallets/flask", "pytest-dev/pytest")
MAX_LINES = 20
COUNT = 10


def patch_stats(patch):
    files, changed = set(), 0
    for line in patch.splitlines():
        if line.startswith("diff --git "):
            files.add(line.split(" b/", 1)[-1])
        elif line.startswith(("+++", "---")):
            continue
        elif line.startswith(("+", "-")):
            changed += 1
    return sorted(files), changed


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    from datasets import load_dataset

    ds = load_dataset(DATASET, split="test")
    keep = []
    for row in ds:
        if row["repo"] not in REPOS:
            continue
        files, changed = patch_stats(row["patch"])
        if len(files) == 1 and changed <= MAX_LINES:
            keep.append((row, files, changed))
    keep.sort(key=lambda x: x[0]["instance_id"])
    chosen = keep[:COUNT]
    os.makedirs(args.out, exist_ok=True)
    lines = []
    for row, files, changed in chosen:
        lines.append(json.dumps({
            "instance_id": row["instance_id"],
            "repo": row["repo"],
            "base_commit": row["base_commit"],
            "version": row["version"],
            "environment_setup_commit": row["environment_setup_commit"],
            "gold_file": files[0],
            "gold_changed_lines": changed,
            "problem_statement": row["problem_statement"],
        }, ensure_ascii=False))
    body = "\n".join(lines) + "\n"
    path = os.path.join(args.out, "instances.jsonl")
    with open(path, "w") as f:
        f.write(body)
    info = getattr(ds, "info", None)
    selection = {
        "dataset": DATASET,
        "split": "test",
        "datasetSize": len(ds),
        "datasetFingerprint": getattr(ds, "_fingerprint", None),
        "rule": f"repo in {list(REPOS)}; gold patch touches 1 file and <= {MAX_LINES} changed (+/-) lines; "
                f"sort by instance_id; first {COUNT}",
        "eligible": len(keep),
        "eligibleIds": [r["instance_id"] for r, _, _ in keep],
        "ids": [r["instance_id"] for r, _, _ in chosen],
        "instancesSha256": hashlib.sha256(body.encode()).hexdigest(),
    }
    with open(os.path.join(args.out, "selection.json"), "w") as f:
        json.dump(selection, f, indent=2)
        f.write("\n")
    print(json.dumps({k: selection[k] for k in ("eligible", "ids", "instancesSha256")}, indent=1))


if __name__ == "__main__":
    main()
