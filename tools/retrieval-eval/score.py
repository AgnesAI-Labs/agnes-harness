#!/usr/bin/env python3
"""Score SciFact rankings with ranx==0.3.21 (nDCG@10, Recall@10, Recall@20, MRR@10), per arm and per query,
plus paired bootstrap 95% intervals (10,000 resamples, fixed seed) for the requested arm pairs.
Arms that carry a "depth" (ranked deeper than the default 20) also get Recall@100; an arm whose depth is
below 100 (history 50, knowledge store 60 passages) is scored on what it returned and says so in "depth".

Usage: score.py --input <scifact-rankings.json> --qrels <test.tsv> --output <scored.json>
Input: {"arms": {name: {"status": "ok", "rankings": {qid: [doc, ...]}}}, "pairs": [[b, a], ...]}
"""
import argparse
import json
import random
from importlib.metadata import version
from pathlib import Path

from ranx import Qrels, Run, evaluate

METRICS = ["ndcg@10", "recall@10", "recall@20", "mrr@10"]
KEYS = {
    "ndcg@10": "ndcg10",
    "recall@10": "recall10",
    "recall@20": "recall20",
    "mrr@10": "mrr10",
    "recall@100": "recall100",
}


def load_qrels(path: Path):
    qrels = {}
    for line in path.read_text(encoding="utf-8").splitlines()[1:]:
        if not line.strip():
            continue
        qid, doc_id, score = line.strip().split("\t")[:3]
        qrels.setdefault(str(qid), {})[str(doc_id)] = int(score)
    return qrels


def score_arm(arm, qrels):
    if arm.get("status") != "ok":
        return {"status": arm.get("status"), "reason": arm.get("reason") or arm.get("note"), "scoredQueries": 0}
    rankings = arm["rankings"]
    missing = set(rankings) - set(qrels)
    if missing:
        raise ValueError(f"Missing qrels for {sorted(missing)}")
    run_dict = {}
    for qid, docs in rankings.items():
        run_dict[qid] = {doc: float(len(docs) - i) for i, doc in enumerate(docs)} or {"__EMPTY_NO_HIT__": 0.0}
    run = Run(run_dict)
    metrics = METRICS + (["recall@100"] if arm.get("depth") else [])
    means = evaluate(Qrels({q: qrels[q] for q in rankings}), run, metrics, make_comparable=True)
    per_query = {qid: {KEYS[m]: round(float(run.scores[m][qid]), 4) for m in metrics} for qid in rankings}
    return {
        "status": "ok",
        "scoredQueries": len(rankings),
        "emptyRankings": sum(1 for docs in rankings.values() if not docs),
        **({"depth": arm["depth"]} if arm.get("depth") else {}),
        **{KEYS[m]: round(float(means[m]), 4) for m in metrics},
        "perQuery": per_query,
    }


def bootstrap(a, b, resamples=10_000, seed=20261205):
    diffs = [x - y for x, y in zip(a, b)]
    rng = random.Random(seed)
    n = len(diffs)
    means = sorted(sum(diffs[rng.randrange(n)] for _ in range(n)) / n for _ in range(resamples))
    return {
        "meanDiff": round(sum(diffs) / n, 4),
        "ci95": [round(means[int(0.025 * resamples)], 4), round(means[int(0.975 * resamples) - 1], 4)],
        "wins": sum(d > 0 for d in diffs),
        "losses": sum(d < 0 for d in diffs),
        "ties": sum(d == 0 for d in diffs),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--qrels", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    qrels = load_qrels(Path(args.qrels))
    raw = json.loads(Path(args.input).read_text(encoding="utf-8"))
    arms = {name: score_arm(arm, qrels) for name, arm in raw["arms"].items()}
    pairs = {}
    for b, a in raw.get("pairs", []):
        if arms.get(a, {}).get("status") != "ok" or arms.get(b, {}).get("status") != "ok":
            continue
        qids = sorted(arms[a]["perQuery"], key=lambda q: int(q))
        pairs[f"{b}-{a}"] = {
            KEYS[m]: bootstrap([arms[b]["perQuery"][q][KEYS[m]] for q in qids], [arms[a]["perQuery"][q][KEYS[m]] for q in qids])
            for m in ("ndcg@10", "recall@10")
        }
    out = {"scorer": f"ranx {version('ranx')}", "arms": arms, "pairs": pairs}
    Path(args.output).write_text(json.dumps(out, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps({n: {k: v for k, v in s.items() if k != "perQuery"} for n, s in arms.items()}, ensure_ascii=False))


if __name__ == "__main__":
    main()
