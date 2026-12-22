#!/usr/bin/env python3
"""
Official IFEval scorer wrapper using google-research/instruction_following_eval verbatim.
Excludes infraFailed/blocked tasks from the accuracy numerator/denominator and reports them separately.
Usage: score-ifeval.py --input <results.json> --manifest <ifeval-40.jsonl> --output <scored.json>
"""
import argparse
import json
import os
import sys
from collections import Counter
from pathlib import Path

from eval_common import cache_dir, calibrate_outcome


def load_scorer():
    cache = cache_dir()
    os.environ.setdefault("NLTK_DATA", str(cache / "nltk_data"))
    sys.path.insert(0, str(cache / "repos" / "instruction_following_eval"))
    from langdetect import DetectorFactory
    DetectorFactory.seed = 0
    from instruction_following_eval import evaluation_lib
    return evaluation_lib


def compute_subset_metrics(rows):
    excluded = [r for r in rows if r.get("excluded")]
    total = len(rows)
    eligible = [r for r in rows if not r.get("excluded")]
    infra_failed = [r for r in eligible if r.get("infraFailed")]
    blocked = [r for r in eligible if not r.get("infraFailed") and r.get("blocked")]
    scorable = [r for r in eligible if not r.get("infraFailed") and not r.get("blocked")]

    prompt_strict = [r["strict"]["follow_all_instructions"] for r in scorable]
    prompt_loose = [r["loose"]["follow_all_instructions"] for r in scorable]
    inst_strict = [x for r in scorable for x in r["strict"]["follow_instruction_list"]]
    inst_loose = [x for r in scorable for x in r["loose"]["follow_instruction_list"]]

    failed_inst_counts = Counter()
    for r in scorable:
        for iid, ok in zip(r["instruction_id_list"], r["strict"]["follow_instruction_list"]):
            if not ok:
                failed_inst_counts[iid] += 1

    return {
        "planned": total,
        "excludedKeys": [r["key"] for r in excluded],
        "scored": len(scorable),
        "infraFailedCount": len(infra_failed),
        "blockedCount": len(blocked),
        "promptStrictPassCount": sum(1 for x in prompt_strict if x),
        "promptStrictRate": round(sum(prompt_strict) / len(prompt_strict), 4) if prompt_strict else None,
        "promptLoosePassCount": sum(1 for x in prompt_loose if x),
        "promptLooseRate": round(sum(prompt_loose) / len(prompt_loose), 4) if prompt_loose else None,
        "instStrictCount": len(inst_strict),
        "instStrictPassCount": sum(1 for x in inst_strict if x),
        "instStrictRate": round(sum(inst_strict) / len(inst_strict), 4) if inst_strict else None,
        "instLooseCount": len(inst_loose),
        "instLoosePassCount": sum(1 for x in inst_loose if x),
        "instLooseRate": round(sum(inst_loose) / len(inst_loose), 4) if inst_loose else None,
        "spuriousToolCallsTotal": sum(len(r.get("toolCalls", [])) for r in rows),
        "tasksWithToolCalls": sum(1 for r in rows if len(r.get("toolCalls", [])) > 0),
        "failedInstructionTypesStrict": dict(failed_inst_counts.most_common()),
        "infraFailedKeys": [r["key"] for r in infra_failed],
        "blockedKeys": [r["key"] for r in blocked],
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--rescore", choices=["legacy", "v2"], nargs="?", const="legacy", default="v2")
    args = parser.parse_args()
    evaluation_lib = load_scorer()

    manifest_items = {}
    for line in open(args.manifest, encoding="utf-8"):
        if line.strip():
            obj = json.loads(line)
            manifest_items[obj["key"]] = obj

    raw_results = json.loads(Path(args.input).read_text(encoding="utf-8"))
    scored_rows = []

    for row in raw_results["items"]:
        key = row["key"]
        item = manifest_items[key]
        if args.rescore == "v2":
            row = calibrate_outcome(row)
            if key == 374:
                row = {**row, "excluded": "contradictory instructions"}
            if key == 202:
                row = {**row, "sensitivity": "short lowercase language detection: etchings"}
        inp = evaluation_lib.InputExample(
            key=item["key"],
            instruction_id_list=item["instruction_id_list"],
            prompt=item["prompt"],
            kwargs=item["kwargs"],
        )
        prompt_to_response = {item["prompt"]: "" if row.get("outcome", "").startswith("TIMEOUT_") else row.get("response") or ""}
        if row.get("infraFailed") or row.get("blocked"):
            scored_rows.append({
                **row,
                "split": item["split"],
                "instruction_id_list": item["instruction_id_list"],
                "strict": None,
                "loose": None,
            })
        else:
            strict_out = evaluation_lib.test_instruction_following_strict(inp, prompt_to_response)
            loose_out = evaluation_lib.test_instruction_following_loose(inp, prompt_to_response)
            if row.get("outcome", "").startswith("REQUEST_CONTRACT_"):
                misses = {"follow_all_instructions": False, "follow_instruction_list": [False] * len(item["instruction_id_list"])}
                scored_rows.append({**row, "split": item["split"], "instruction_id_list": item["instruction_id_list"], "strict": misses, "loose": misses})
                continue
            scored_rows.append({
                **row,
                "split": item["split"],
                "instruction_id_list": item["instruction_id_list"],
                "strict": {
                    "follow_all_instructions": bool(strict_out.follow_all_instructions),
                    "follow_instruction_list": [bool(x) for x in strict_out.follow_instruction_list],
                },
                "loose": {
                    "follow_all_instructions": bool(loose_out.follow_all_instructions),
                    "follow_instruction_list": [bool(x) for x in loose_out.follow_instruction_list],
                },
            })

    summary = {
        "scoringVersion": args.rescore,
        "scorer": "instruction_following_eval/evaluation_lib.py",
        "overall_40": compute_subset_metrics(scored_rows),
        "shared_20": compute_subset_metrics([r for r in scored_rows if r["split"] == "shared_20"]),
        "dev_20": compute_subset_metrics([r for r in scored_rows if r["split"] == "dev_20"]),
        "without_short_lowercase_202": compute_subset_metrics([r for r in scored_rows if r["key"] != 202]),
        "items": scored_rows,
    }
    Path(args.output).write_text(json.dumps(summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps({
        "overall_40": {k: v for k, v in summary["overall_40"].items() if k != "failedInstructionTypesStrict"},
        "shared_20": {k: v for k, v in summary["shared_20"].items() if k != "failedInstructionTypesStrict"},
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
