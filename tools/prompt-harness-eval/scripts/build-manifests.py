#!/usr/bin/env python3
"""
Build and lock frozen benchmark manifests for Mainline 3 (#20 & #21) baseline evaluation.
Produces tools/prompt-harness-eval/manifests/frozen-20-21-v1.json plus materialized
task slices so every evaluation run uses identical task IDs, inputs, and ground truths.
"""
import hashlib
import json
import os
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
EVAL_ROOT = ROOT / "tools" / "prompt-harness-eval"
CACHE = Path(os.environ["AGH_EVAL_CACHE_DIR"]).resolve()
if CACHE.is_relative_to(ROOT):
    raise ValueError("Cache must be external")
REPOS = CACHE / "repos"
DATA = CACHE / "data"
MANIFEST_DIR = EVAL_ROOT / "manifests"

SCIFACT_DIR = CACHE / "datasets/scifact"
LME_DIR = CACHE / "datasets/longmemeval"
LME_BASELINE = CACHE / "results/item11/baseline-longmemeval-30.json"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(1024 * 1024):
            h.update(chunk)
    return h.hexdigest()


def git_head(repo_dir: Path) -> str:
    return subprocess.check_output(["git", "-C", str(repo_dir), "rev-parse", "HEAD"], text=True).strip()


def select_ifeval():
    src = REPOS / "instruction_following_eval" / "instruction_following_eval" / "data" / "input_data.jsonl"
    rows = [json.loads(line) for line in open(src, encoding="utf-8") if line.strip()]
    # Stratified deterministic selection across instruction families (40 items = 20 shared_20 + 20 dev_20)
    buckets = {}
    for r in rows:
        fam = r["instruction_id_list"][0].split(":")[0]
        buckets.setdefault(fam, []).append(r)
    for fam in buckets:
        buckets[fam].sort(key=lambda x: x["key"])

    fam_order = sorted(buckets.keys())
    selected = []
    seen_keys = set()
    idx = 0
    while len(selected) < 40:
        added_round = False
        for fam in fam_order:
            if len(selected) >= 40:
                break
            if idx < len(buckets[fam]):
                item = buckets[fam][idx]
                if item["key"] not in seen_keys:
                    seen_keys.add(item["key"])
                    selected.append(item)
                    added_round = True
        if not added_round:
            break
        idx += 1

    assert len(selected) == 40
    # Alternate into shared_20 (#21 + #20) and dev_20 (#20 only) so both splits cover all families
    shared_20 = [selected[i] for i in range(0, 40, 2)]
    dev_20 = [selected[i] for i in range(1, 40, 2)]
    out_rows = []
    for item in shared_20:
        out_rows.append({**item, "split": "shared_20"})
    for item in dev_20:
        out_rows.append({**item, "split": "dev_20"})

    out_path = MANIFEST_DIR / "ifeval-40.jsonl"
    with open(out_path, "w", encoding="utf-8") as f:
        for row in out_rows:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")

    return {
        "repo": "https://github.com/google-research/google-research/tree/master/instruction_following_eval",
        "repoCommit": git_head(REPOS / "instruction_following_eval"),
        "sourceFile": str(src.relative_to(CACHE)),
        "sourceSha256": sha256_file(src),
        "sliceFile": str(out_path.relative_to(ROOT)),
        "sliceSha256": sha256_file(out_path),
        "scorer": "instruction_following_eval/evaluation_lib.py (test_instruction_following_strict & loose)",
        "scorerSha256": sha256_file(REPOS / "instruction_following_eval" / "instruction_following_eval" / "evaluation_lib.py"),
        "totalCount": 40,
        "shared20Keys": [x["key"] for x in shared_20],
        "dev20Keys": [x["key"] for x in dev_20],
    }


def select_bfcl():
    bfcl_data = REPOS / "gorilla-bfcl" / "berkeley-function-call-leaderboard" / "bfcl_eval" / "data"
    cats = ["simple_python", "multiple", "parallel", "irrelevance"]
    out_rows = []
    shared_ids = []
    dev_ids = []
    file_hashes = {}

    for cat in cats:
        q_path = bfcl_data / f"BFCL_v4_{cat}.json"
        file_hashes[f"BFCL_v4_{cat}.json"] = sha256_file(q_path)
        questions = [json.loads(line) for line in open(q_path, encoding="utf-8") if line.strip()][:10]

        ans_map = {}
        ans_path = bfcl_data / "possible_answer" / f"BFCL_v4_{cat}.json"
        if ans_path.exists():
            file_hashes[f"possible_answer/BFCL_v4_{cat}.json"] = sha256_file(ans_path)
            for line in open(ans_path, encoding="utf-8"):
                if line.strip():
                    obj = json.loads(line)
                    ans_map[obj["id"]] = obj["ground_truth"]

        for i, q in enumerate(questions):
            split = "shared_20" if i < 5 else "dev_20"
            if split == "shared_20":
                shared_ids.append(q["id"])
            else:
                dev_ids.append(q["id"])
            out_rows.append({
                "id": q["id"],
                "category": cat,
                "split": split,
                "question": q["question"],
                "function": q["function"],
                "ground_truth": ans_map.get(q["id"]),
            })

    out_path = MANIFEST_DIR / "bfcl-40.jsonl"
    with open(out_path, "w", encoding="utf-8") as f:
        for row in out_rows:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")

    ast_checker = REPOS / "gorilla-bfcl" / "berkeley-function-call-leaderboard" / "bfcl_eval" / "eval_checker" / "ast_eval" / "ast_checker.py"
    return {
        "repo": "https://github.com/ShishirPatil/gorilla/tree/main/berkeley-function-call-leaderboard",
        "repoCommit": git_head(REPOS / "gorilla-bfcl"),
        "sourceFilesSha256": file_hashes,
        "preparedSha256": sha256_file(MANIFEST_DIR / "bfcl-40-prepared.json"),
        "sliceFile": str(out_path.relative_to(ROOT)),
        "sliceSha256": sha256_file(out_path),
        "scorer": "bfcl_eval/eval_checker/ast_eval/ast_checker.py + irrelevance zero-call check",
        "scorerSha256": sha256_file(ast_checker),
        "categories": cats,
        "totalCount": 40,
        "shared20Ids": shared_ids,
        "dev20Ids": dev_ids,
    }


def select_longbench():
    plan = [("multifieldqa_zh", 4), ("qasper", 3), ("hotpotqa", 3)]
    out_rows = []
    source_hashes = {}
    selected_ids = []
    for ds, n in plan:
        p = DATA / "longbench" / f"{ds}.jsonl"
        source_hashes[f"{ds}.jsonl"] = sha256_file(p)
        rows = [json.loads(line) for line in open(p, encoding="utf-8") if line.strip()]
        # Sort by context length ascending then pick evenly across quantiles (short/med/long) without truncation
        rows.sort(key=lambda r: (len(r["context"]), r["_id"]))
        step = max(1, len(rows) // (n + 1))
        picks = [rows[min(len(rows) - 1, (k + 1) * step)] for k in range(n)]
        for item in picks:
            out_rows.append(item)
            selected_ids.append({"dataset": ds, "_id": item["_id"], "contextChars": len(item["context"])})

    out_path = MANIFEST_DIR / "longbench-10.jsonl"
    with open(out_path, "w", encoding="utf-8") as f:
        for row in out_rows:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")

    metrics_py = REPOS / "LongBench" / "LongBench" / "metrics.py"
    return {
        "repo": "https://github.com/THUDM/LongBench/tree/main/LongBench",
        "repoCommit": git_head(REPOS / "LongBench"),
        "sourceFilesSha256": source_hashes,
        "sliceFile": str(out_path.relative_to(ROOT)),
        "sliceSha256": sha256_file(out_path),
        "scorer": "LongBench/LongBench/metrics.py (qa_f1_zh_score / qa_f1_score)",
        "scorerSha256": sha256_file(metrics_py),
        "totalCount": 10,
        "items": selected_ids,
    }


def lock_scifact():
    corpus_p = SCIFACT_DIR / "corpus.jsonl"
    queries_p = SCIFACT_DIR / "queries.jsonl"
    qrels_p = SCIFACT_DIR / "qrels" / "test.tsv"
    qrels_ids = set()
    for line in open(qrels_p, encoding="utf-8").read().splitlines()[1:]:
        if line.strip():
            qrels_ids.add(line.split("\t")[0].strip())
    queries = [json.loads(l) for l in open(queries_p, encoding="utf-8") if l.strip()]
    test_queries = sorted([q for q in queries if str(q["_id"]) in qrels_ids], key=lambda q: int(q["_id"]))[:50]
    corpus_count = sum(1 for l in open(corpus_p, encoding="utf-8") if l.strip())
    out_path = MANIFEST_DIR / "scifact-50-query-ids.json"
    out_path.write_text(json.dumps([str(q["_id"]) for q in test_queries], indent=2) + "\n", encoding="utf-8")
    return {
        "repo": "https://github.com/beir-cellar/beir",
        "datasetDir": str(SCIFACT_DIR.relative_to(CACHE)),
        "corpusDocs": corpus_count,
        "corpusSha256": sha256_file(corpus_p),
        "queriesSha256": sha256_file(queries_p),
        "qrelsTestSha256": sha256_file(qrels_p),
        "querySliceFile": str(out_path.relative_to(ROOT)),
        "queryCount": len(test_queries),
        "queryIds": [str(q["_id"]) for q in test_queries],
    }


def lock_longmemeval_reuse():
    ids_p = LME_DIR / "fixed-30-ids.json"
    data_p = LME_DIR / "longmemeval_s_cleaned.json"
    ids = json.loads(ids_p.read_text(encoding="utf-8"))
    data = json.loads(data_p.read_text(encoding="utf-8"))
    by_id = {d["question_id"]: d for d in data}
    missing = [qid for qid in ids if qid not in by_id]
    assert not missing, f"Missing LongMemEval IDs: {missing}"
    baseline_ref = json.loads(LME_BASELINE.read_text(encoding="utf-8"))
    return {
        "repo": "https://github.com/xiaowu0162/LongMemEval",
        "reuseSource": "Item #11 fixed 30 questions (TC-21-04)",
        "fixedIdsPath": str(ids_p.relative_to(CACHE)),
        "fixedIdsSha256": sha256_file(ids_p),
        "datasetPath": str(data_p.relative_to(CACHE)),
        "datasetSha256": sha256_file(data_p),
        "questionCount": len(ids),
        "questionIds": ids,
        "existingOriginMainSnapshotPath": str(LME_BASELINE.relative_to(CACHE)),
        "existingOriginMainSnapshotSha256": sha256_file(LME_BASELINE),
        "existingOriginMainSummary": {
            "suite": baseline_ref.get("suite"),
            "baseline": baseline_ref.get("baseline"),
            "model": baseline_ref.get("model"),
        },
    }


def lock_zh20():
    zh_p = MANIFEST_DIR / "zh-highfreq-20.json"
    zh = json.loads(zh_p.read_text(encoding="utf-8"))
    tasks = zh["tasks"]
    assert len(tasks) == 20
    dev = [t["id"] for t in tasks if t["split"] == "dev"]
    holdout = [t["id"] for t in tasks if t["split"] == "holdout"]
    assert len(dev) == 10 and len(holdout) == 10
    return {
        "file": str(zh_p.relative_to(ROOT)),
        "sha256": sha256_file(zh_p),
        "totalCount": 20,
        "devIds": dev,
        "holdoutIds": holdout,
    }


def main():
    MANIFEST_DIR.mkdir(parents=True, exist_ok=True)
    lock = {
        "manifestVersion": "frozen-20-21-v1",
        "createdAt": "2026-11-30",
        "benchmarks": {
            "ifeval": select_ifeval(),
            "bfcl": select_bfcl(),
            "longbench": select_longbench(),
            "scifact": lock_scifact(),
            "longmemevalWeeklyReuse": lock_longmemeval_reuse(),
            "zhHighfreq20": lock_zh20(),
            "zhUnseen15": {"file": "tools/prompt-harness-eval/manifests/zh-unseen-15.json",
                           "sha256": sha256_file(MANIFEST_DIR / "zh-unseen-15.json"),
                           "totalCount": 15, "shouldClarify": 10, "shouldExecute": 5},
        },
        "suites": {
            "item21_100": {
                "bfcl": 20,
                "ifeval": 20,
                "longbench": 10,
                "scifact": 50,
                "total": 100,
                "dimensionIsolation": "FORBID_CROSS_BENCHMARK_SUM",
            },
            "item20_100": {
                "ifeval": 40,
                "bfcl": 40,
                "zhHighfreq": 20,
                "total": 100,
            },
        },
    }
    lock_path = MANIFEST_DIR / "frozen-20-21-v1.json"
    lock_path.write_text(json.dumps(lock, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print("WROTE", lock_path)
    print("IFEval shared20/dev20:", len(lock["benchmarks"]["ifeval"]["shared20Keys"]), len(lock["benchmarks"]["ifeval"]["dev20Keys"]))
    print("BFCL shared20/dev20:", len(lock["benchmarks"]["bfcl"]["shared20Ids"]), len(lock["benchmarks"]["bfcl"]["dev20Ids"]))
    print("LongBench:", lock["benchmarks"]["longbench"]["totalCount"])
    print("SciFact:", lock["benchmarks"]["scifact"]["queryCount"], "docs:", lock["benchmarks"]["scifact"]["corpusDocs"])
    print("LongMemEval reuse:", lock["benchmarks"]["longmemevalWeeklyReuse"]["questionCount"])
    print("ZH20:", lock["benchmarks"]["zhHighfreq20"]["totalCount"])


if __name__ == "__main__":
    main()
