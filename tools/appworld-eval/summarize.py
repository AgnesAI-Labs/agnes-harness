"""Joins the official AppWorld evaluation with the runner's per-task results (#29 AppWorld eval).

    python3 -I summarize.py --evaluation <root>/experiments/outputs/<exp>/evaluations/<dataset>.json \
        --runs <runner out> --tasks tasks.txt --out <runner out>/summary.json

Writes summary.json (per task: success, tests passed/total, end reason, wall time, requests, tokens, cost;
totals) and prints a markdown table. `success` is the evaluator's own field (all of the task's tests pass);
task_goal_completion is the evaluator's aggregate. Standard library only.
"""

import argparse
import json
import os


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--evaluation", required=True)
    parser.add_argument("--runs", required=True)
    parser.add_argument("--tasks", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    evaluation = json.load(open(args.evaluation))
    individual = evaluation.get("individual", {})
    task_ids = [line.strip() for line in open(args.tasks) if line.strip()]
    rows = []
    for task_id in task_ids:
        result_file = os.path.join(args.runs, task_id, "result.json")
        r = json.load(open(result_file)) if os.path.exists(result_file) else None
        t = individual.get(task_id)
        u = (r or {}).get("usage", {})
        rows.append(
            {
                "task_id": task_id,
                "ran": r is not None,
                "success": bool(t and t.get("success")),
                "tests_passed": len(t.get("passes", [])) if t else None,
                "tests_total": t.get("num_tests") if t else None,
                "failures": [f.get("requirement") for f in (t or {}).get("failures", [])],
                "end_reason": (r or {}).get("endReason"),
                "attempt": (r or {}).get("proxyId"),
                "seconds": round((r or {}).get("ms", 0) / 1000),
                "requests": u.get("requests", 0),
                "input": u.get("input", 0),
                "output": u.get("output", 0),
                "cache_read": u.get("cacheRead", 0),
                "cost_usd": round(u.get("costUsd", 0.0), 4),
                "aw_exec_calls": (r or {}).get("awExecCalls"),
                "web_calls": len((r or {}).get("webCalls", [])),
                "suspect_calls": len((r or {}).get("suspectCalls", [])),
            }
        )
    ran = [row for row in rows if row["ran"]]
    totals = {
        "tasks": len(rows),
        "ran": len(ran),
        "success": sum(row["success"] for row in rows),
        "task_goal_completion": evaluation.get("aggregate", {}).get("task_goal_completion"),
        "scenario_goal_completion": evaluation.get("aggregate", {}).get("scenario_goal_completion"),
        "seconds": sum(row["seconds"] for row in ran),
        "requests": sum(row["requests"] for row in ran),
        "input": sum(row["input"] for row in ran),
        "output": sum(row["output"] for row in ran),
        "cache_read": sum(row["cache_read"] for row in ran),
        "cost_usd": round(sum(row["cost_usd"] for row in ran), 4),
    }
    with open(args.out, "w") as f:
        json.dump({"totals": totals, "tasks": rows}, f, indent=2)
        f.write("\n")
    print("| task | success | tests | end | s | reqs | in / out / cacheRead | $ |")
    print("|---|---|---|---|---|---|---|---|")
    for row in rows:
        print(
            f"| {row['task_id']} | {'yes' if row['success'] else 'no'} | {row['tests_passed']}/{row['tests_total']} "
            f"| {row['end_reason']} | {row['seconds']} | {row['requests']} "
            f"| {row['input']} / {row['output']} / {row['cache_read']} | {row['cost_usd']:.4f} |"
        )
    print(json.dumps(totals, indent=2))


if __name__ == "__main__":
    main()
