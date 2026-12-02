#!/usr/bin/env python3
"""
Official LongBench v1 scorer wrapper using THUDM/LongBench/LongBench/metrics.py verbatim.
Usage: score-longbench.py --input <results.json> --manifest <longbench-10.jsonl> --output <scored.json>
"""
import argparse
import json
import sys
from collections import defaultdict
from pathlib import Path

from eval_common import cache_dir, calibrate_outcome


def normalize_answer(text):
    return text.replace("–", "-").replace("—", "-")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--rescore", choices=["legacy", "v2"], nargs="?", const="legacy", default="v2")
    args = parser.parse_args()
    sys.path.insert(0, str(cache_dir() / "repos" / "LongBench" / "LongBench"))
    from metrics import qa_f1_score, qa_f1_zh_score
    metrics = {"multifieldqa_zh": qa_f1_zh_score, "qasper": qa_f1_score, "hotpotqa": qa_f1_score}

    manifest = {}
    for line in open(args.manifest, encoding="utf-8"):
        if line.strip():
            obj = json.loads(line)
            manifest[obj["_id"]] = obj

    raw = json.loads(Path(args.input).read_text(encoding="utf-8"))
    scored_items = []
    by_ds = defaultdict(list)

    for row in raw["items"]:
        item = manifest[row["_id"]]
        ds = item["dataset"]
        metric_fn = metrics[ds]
        metric_name = metric_fn.__name__
        if args.rescore == "v2":
            row = calibrate_outcome(row)
        if row.get("infraFailed") or row.get("blocked"):
            scored_items.append({**row, "dataset": ds, "metric": metric_name, "score": None})
            continue
        pred = row.get("response") or ""
        best = 0.0
        for gt in item["answers"]:
            if args.rescore == "v2":
                pred, gt = normalize_answer(pred), normalize_answer(gt)
            best = max(best, float(metric_fn(pred, gt, all_classes=item.get("all_classes"))))
        score_pct = 0 if row.get("outcome", "").startswith(("TIMEOUT_", "REQUEST_CONTRACT_")) else round(100.0 * best, 2)
        by_ds[ds].append(score_pct)
        scored_items.append({**row, "dataset": ds, "metric": metric_name, "score": score_pct})

    infra_count = sum(1 for r in scored_items if r.get("infraFailed"))
    blocked_count = sum(1 for r in scored_items if not r.get("infraFailed") and r.get("blocked"))
    valid_scores = [r["score"] for r in scored_items if r["score"] is not None]

    per_dataset = {}
    for ds in ["multifieldqa_zh", "qasper", "hotpotqa"]:
        ds_items = [r for r in scored_items if r["dataset"] == ds]
        ds_valid = [r["score"] for r in ds_items if r["score"] is not None]
        per_dataset[ds] = {
            "planned": len(ds_items),
            "scored": len(ds_valid),
            "metric": metrics[ds].__name__,
            "meanScorePct": round(sum(ds_valid) / len(ds_valid), 2) if ds_valid else None,
        }

    reduced = [r["score"] for r in scored_items if r["score"] is not None and not (r["dataset"] == "qasper" and r["_id"].startswith("c2df5ec4"))]
    summary = {
        "scoringVersion": args.rescore,
        "sensitivity": {name: {"n": len(scores), "label": "TREND_ONLY", "mean": round(sum(scores)/len(scores), 2) if scores else None} for name, scores in [("all", valid_scores), ("withoutAmbiguousQasper", reduced)]},
        "scorer": "THUDM/LongBench/LongBench/metrics.py",
        "smallSampleWarning": "n=10 (<30): report as directional trend only, not statistically significant.",
        "planned": len(scored_items),
        "scored": len(valid_scores),
        "infraFailedCount": infra_count,
        "blockedCount": blocked_count,
        "overallMeanScorePct": round(sum(valid_scores) / len(valid_scores), 2) if valid_scores else None,
        "spuriousToolCallsTotal": sum(len(r.get("toolCalls", [])) for r in scored_items),
        "compactionEventsTotal": sum(r.get("compactionCount", 0) for r in scored_items),
        "perDataset": per_dataset,
        "items": scored_items,
    }
    Path(args.output).write_text(json.dumps(summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps({
        "planned": summary["planned"],
        "scored": summary["scored"],
        "overallMeanScorePct": summary["overallMeanScorePct"],
        "perDataset": summary["perDataset"],
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
