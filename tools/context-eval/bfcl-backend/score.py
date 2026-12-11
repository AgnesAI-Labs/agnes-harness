"""Official BFCL scoring of a run folder. Runs only inside the container.

  python score.py --manifest /kit/manifests/bfcl-120.json --runs /runs/<arm folder> --out /runs/<arm folder>/bfcl-scored.json

Single-turn: upstream ast_checker (bfcl_eval/eval_checker/ast_eval/ast_checker.py) on the benchmark-tool
calls of the turn; irrelevance passes when no benchmark tool was called (upstream
_evaluate_single_relevance_entry). Multi-turn: upstream _evaluate_single_multi_turn_entry
(bfcl_eval/eval_checker/eval_runner.py): a turn-count mismatch fails as force-terminated, then
multi_turn_checker (state check and response check per turn). multi_turn_irrelevance_checker, which the
pinned upstream runner does not call, is reported next to it as `irrelevance` and does not change `valid`.

Only the categories present in the run folder are reported; there is no overall figure over categories
that were not run.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

from common import load_upstream

load_upstream()
from bfcl_eval.constants.enums import Language  # noqa: E402
from bfcl_eval.eval_checker.ast_eval.ast_checker import ast_checker  # noqa: E402
from bfcl_eval.eval_checker.multi_turn_eval.multi_turn_checker import (  # noqa: E402
    multi_turn_checker,
    multi_turn_irrelevance_checker,
)
from bfcl_eval.eval_checker.multi_turn_eval.multi_turn_utils import is_empty_execute_response  # noqa: E402

MODEL = "eval-dot-preserved"


def jsonable(value):
    try:
        json.dumps(value)
        return value
    except TypeError:
        return json.loads(json.dumps(value, default=str))


def score_single(item: dict, row: dict) -> dict:
    cat = item["category"]
    calls = row.get("benchCalls", [])
    output, parse_errors = [], []
    for call in calls:
        original = item["name_map"].get(call["name"], call["name"])
        args = call.get("args")
        if not isinstance(args, dict):
            parse_errors.append(f"Expected an argument object for {call['name']}")
            args = {}
        output.append({original: args})
    if cat == "irrelevance":
        if output:
            return {"valid": False, "error": [f"called {[list(o)[0] for o in output]}"],
                    "error_type": "irrelevance_error:called_function"}
        if not (row.get("answer") or "").strip():
            return {"valid": False, "error": ["no answer text"], "error_type": "invalid_response"}
        return {"valid": True, "error": [], "error_type": None}
    if parse_errors:
        return {"valid": False, "error": parse_errors, "error_type": "json_parse_error"}
    res = ast_checker(item["function"], output, item["ground_truth"], Language.PYTHON, cat, MODEL)
    out = {"valid": bool(res.get("valid")), "error": res.get("error", []), "error_type": res.get("error_type")}
    # Sensitivity only: the same check after dropping repeated identical calls (an agent loop can repeat one).
    distinct = list({json.dumps(o, sort_keys=True): o for o in output}.values())
    lenient = out["valid"]
    if not lenient and len(distinct) < len(output):
        lenient = bool(ast_checker(item["function"], distinct, item["ground_truth"], Language.PYTHON, cat, MODEL).get("valid"))
    out["lenient"] = lenient
    return out


def score_multi(item: dict, row: dict) -> dict:
    turns = row.get("turns")
    truth = item["ground_truth"]
    if not isinstance(turns, list):
        return {"valid": False, "error_type": "multi_turn:inference_error", "error": ["no turn list"]}
    if len(turns) != len(truth):
        return {"valid": False, "error_type": "multi_turn:force_terminated",
                "error": [f"model turns {len(turns)} != ground truth turns {len(truth)}"]}
    decoded = []
    for turn in turns:
        steps = [step for step in turn.get("steps", []) if not is_empty_execute_response(step)]
        decoded.append(steps)
    entry = {"id": item["id"], "initial_config": item["initial_config"], "involved_classes": item["involved_classes"]}
    # A unique name per scored row: upstream keeps instances in module globals keyed by model name and id.
    name = MODEL + "_" + row["runId"].replace("-", "_")
    res = multi_turn_checker(decoded, truth, entry, item["category"], name)
    irrelevance = multi_turn_irrelevance_checker(decoded, truth)
    out = {"valid": bool(res.get("valid")), "error_type": res.get("error_type"),
           "error": [res.get("error_message")] if res.get("error_message") else [],
           "irrelevance": {"valid": bool(irrelevance.get("valid")), "error": irrelevance.get("error_message")}}
    if not out["valid"]:
        out["details"] = jsonable(res.get("details"))
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--manifest", required=True)
    ap.add_argument("--runs", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    manifest = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
    items = {i["id"]: i for i in manifest["items"]}
    rows = []
    for result in sorted(Path(args.runs).glob("*/result.json")):
        row = json.loads(result.read_text(encoding="utf-8"))
        if row.get("suite") != "bfcl" or row["itemId"] not in items:
            continue
        item = items[row["itemId"]]
        base = {"runId": row["runId"], "itemId": row["itemId"], "category": item["category"], "arm": row["arm"],
                "phase": row.get("phase", "main")}
        if row.get("unscored"):
            rows.append({**base, "scored": False, "unscored": row["unscored"]})
            continue
        try:
            verdict = score_single(item, row) if item["kind"] == "single" else score_multi(item, row)
        except Exception as e:  # a checker crash is reported, never counted as a pass
            verdict = {"valid": False, "error_type": "checker_exception", "error": [f"{type(e).__name__}: {e}"]}
        rows.append({**base, "scored": True, **verdict})
    by_cat: dict[str, dict] = {}
    for r in rows:
        if r["phase"] != "main":
            continue
        c = by_cat.setdefault(r["category"], {"planned": 0, "scored": 0, "unscored": 0, "passed": 0})
        c["planned"] += 1
        if r["scored"]:
            c["scored"] += 1
            c["passed"] += int(r["valid"])
        else:
            c["unscored"] += 1
    for c in by_cat.values():
        c["accuracy"] = round(c["passed"] / c["scored"], 4) if c["scored"] else None
    summary = {
        "scorer": "upstream ast_checker / multi_turn_checker at " + manifest["upstream"]["commit"],
        "note": "categories actually run only; unscored runs are left out of the denominator and counted",
        "byCategory": by_cat,
        "rows": rows,
    }
    Path(args.out).write_text(json.dumps(summary, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(json.dumps(by_cat))


if __name__ == "__main__":
    main()
