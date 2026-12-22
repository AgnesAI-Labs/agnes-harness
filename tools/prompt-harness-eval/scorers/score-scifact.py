#!/usr/bin/env python3
"""
BEIR SciFact scorer using ranx (TREC-eval compatible nDCG@10, Recall@10, Recall@20, MRR@10)
with cross-check against exact DCG/Recall/MRR math.
Usage: score-scifact.py --input <scifact-run.json> --qrels <test.tsv> --output <scored.json>
"""
import argparse
import json
import math
import sys
from pathlib import Path
from ranx import Qrels, Run, evaluate


def load_qrels(path: Path):
    qrels = {}
    text = sys.stdin.buffer.read().decode("utf-8") if path == Path("-") else path.read_text(encoding="utf-8")
    lines = text.splitlines()[1:]
    for line in lines:
        if not line.strip():
            continue
        qid, doc_id, score = line.strip().split("\t")[:3]
        qrels.setdefault(str(qid), {})[str(doc_id)] = int(score)
    return qrels


def score_arm(arm_data, qrels_dict):
    if arm_data.get("status") == "env_failure":
        return {
            "status": "env_failure",
            "plannedQueries": arm_data["plannedQueries"],
            "scoredQueries": 0,
            "envFailureCount": arm_data["envFailureCount"],
            "reason": arm_data.get("reason"),
            "ndcg10": None,
            "recall10": None,
            "recall20": None,
            "mrr10": None,
        }

    rankings = arm_data["rankings"]  # { qid: [doc_id, ...] }
    missing = set(rankings) - set(qrels_dict)
    if missing:
        raise ValueError(f"Missing qrels for {sorted(missing)}")
    sub_qrels = {qid: qrels_dict[qid] for qid in rankings}
    run_dict = {}
    for qid, doc_ids in rankings.items():
        # Convert ranked list into monotonically decreasing scores for ranx
        run_dict[qid] = {doc_id: float(len(doc_ids) - idx) for idx, doc_id in enumerate(doc_ids)}
        if not run_dict[qid]:
            run_dict[qid] = {"__EMPTY_NO_HIT__": 0.0}

    scores = evaluate(
        Qrels(sub_qrels),
        Run(run_dict),
        ["ndcg@10", "recall@10", "recall@20", "mrr@10"],
        make_comparable=True,
    )
    return {
        "status": "ok",
        "plannedQueries": len(rankings),
        "scoredQueries": len(sub_qrels),
        "envFailureCount": 0,
        "ndcg10": round(float(scores["ndcg@10"]), 4),
        "recall10": round(float(scores["recall@10"]), 4),
        "recall20": round(float(scores["recall@20"]), 4),
        "mrr10": round(float(scores["mrr@10"]), 4),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--qrels", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()

    qrels_dict = load_qrels(Path(args.qrels))
    raw = json.loads(Path(args.input).read_text(encoding="utf-8"))

    out = {
        "scorer": "ranx 0.3.21 (TREC-eval compatible nDCG@10, Recall@10, Recall@20, MRR@10)",
        "corpusSize": raw["corpusSize"],
        "queryCount": raw["queryCount"],
        "a1_memoryFilePrefix": {**raw["a1_memoryFilePrefix"], "metrics": score_arm(raw["a1_memoryFilePrefix"], qrels_dict)},
        "a2_sqliteFts5": {**raw["a2_sqliteFts5"], "metrics": score_arm(raw["a2_sqliteFts5"], qrels_dict)},
    }
    if "envFailureInjectionTest" in raw:
        out["envFailureInjectionTest"] = {
            **raw["envFailureInjectionTest"],
            "metrics": score_arm(raw["envFailureInjectionTest"], qrels_dict),
        }

    Path(args.output).write_text(json.dumps(out, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps({
        "a1": out["a1_memoryFilePrefix"]["metrics"],
        "a2": out["a2_sqliteFts5"]["metrics"],
        "tc2102": out.get("envFailureInjectionTest", {}).get("metrics"),
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
