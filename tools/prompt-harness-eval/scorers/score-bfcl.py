#!/usr/bin/env python3
"""
Official BFCL v4 scorer wrapper using gorilla/berkeley-function-call-leaderboard ast_checker.
Also handles Gorilla -> JSON Schema conversion helper when called with --convert-schemas.
Usage:
  score-bfcl.py --input <results.json> --manifest <bfcl-40.jsonl> --output <scored.json>
"""
import argparse
import copy
import json
import re
import sys
from collections import defaultdict
from pathlib import Path

from dataclasses import dataclass
from types import ModuleType
from eval_common import cache_dir

ROOT = Path(__file__).resolve().parents[3]
BFCL_REPO = cache_dir() / "repos" / "gorilla-bfcl" / "berkeley-function-call-leaderboard"
sys.path.insert(0, str(BFCL_REPO))

# ast_checker only reads MODEL_CONFIG_MAPPING[model_name].underscore_to_dot from model_config.py,
# which otherwise eagerly imports 15+ third-party API SDKs (anthropic, mistralai, google-genai, ...).
if "bfcl_eval.constants.model_config" not in sys.modules:
    @dataclass
    class _EvalModelCfg:
        underscore_to_dot: bool = False

    _mc_mod = ModuleType("bfcl_eval.constants.model_config")
    _mc_mod.MODEL_CONFIG_MAPPING = {"eval-dot-preserved": _EvalModelCfg(underscore_to_dot=False)}
    sys.modules["bfcl_eval.constants.model_config"] = _mc_mod

from bfcl_eval.constants.enums import Language  # noqa: E402
from bfcl_eval.constants.type_mappings import GORILLA_TO_OPENAPI  # noqa: E402
from bfcl_eval.eval_checker.ast_eval.ast_checker import ast_checker  # noqa: E402


def cast_properties(props):
    out = copy.deepcopy(props)
    for key, val in out.items():
        t = val.get("type", "string")
        if t == "float":
            val["format"] = "float"
            val["description"] = (val.get("description", "") + " This is a float type value.").strip()
        val["type"] = GORILLA_TO_OPENAPI.get(t, "string")
        if val["type"] == "object" and "properties" in val:
            val["properties"] = cast_properties(val["properties"])
        elif val["type"] == "array" and "items" in val and isinstance(val["items"], dict):
            it = val["items"].get("type", "string")
            val["items"]["type"] = GORILLA_TO_OPENAPI.get(it, "string")
            if val["items"]["type"] == "object" and "properties" in val["items"]:
                val["items"]["properties"] = cast_properties(val["items"]["properties"])
            elif val["items"]["type"] == "array" and "items" in val["items"] and isinstance(val["items"]["items"], dict):
                iit = val["items"]["items"].get("type", "string")
                val["items"]["items"]["type"] = GORILLA_TO_OPENAPI.get(iit, "string")
    return out


def convert_bfcl_functions(funcs):
    converted = []
    name_map = {}
    for fn in funcs:
        f = copy.deepcopy(fn)
        orig_name = f["name"]
        safe_name = re.sub(r"\.", "_", orig_name)
        name_map[safe_name] = orig_name
        f["name"] = safe_name
        params = f.get("parameters", {})
        params["type"] = "object"
        params["properties"] = cast_properties(params.get("properties", {}))
        f["parameters"] = params
        f.pop("response", None)
        converted.append(f)
    return converted, name_map


def summarize_subset(items):
    by_cat = defaultdict(list)
    for r in items:
        by_cat[r["category"]].append(r)

    cat_stats = {}
    for cat in ["simple_python", "multiple", "parallel", "irrelevance"]:
        c_items = by_cat.get(cat, [])
        if not c_items:
            continue
        infra = [r for r in c_items if r.get("infraFailed")]
        scorable = [r for r in c_items if not r.get("infraFailed")]
        passed = [r for r in scorable if r["valid"]]
        cat_stats[cat] = {
            "planned": len(c_items),
            "scored": len(scorable),
            "infraFailedCount": len(infra),
            "passed": len(passed),
            "accuracy": round(len(passed) / len(scorable), 4) if scorable else None,
        }

    infra_all = [r for r in items if r.get("infraFailed")]
    scorable_all = [r for r in items if not r.get("infraFailed")]
    passed_all = [r for r in scorable_all if r["valid"]]
    return {
        "planned": len(items),
        "scored": len(scorable_all),
        "infraFailedCount": len(infra_all),
        "passed": len(passed_all),
        "partialEvalAccuracy": round(len(passed_all) / len(scorable_all), 4) if scorable_all else None,
        "partialEvalNote": "Computed strictly over tested categories only (simple_python, multiple, parallel, irrelevance); untested categories excluded.",
        "duplicateToolCallItems": sum(1 for r in items if r.get("duplicateToolCallCount", 0) > 0),
        "duplicateToolCallTotal": sum(r.get("duplicateToolCallCount", 0) for r in items),
        "byCategory": cat_stats,
        "infraFailedIds": [r["id"] for r in infra_all],
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--rescore", choices=["legacy", "archived-v2", "previous-v2", "v2"], default="v2")
    parser.add_argument("--prepare-manifest")
    parser.add_argument("--prepared-out")
    parser.add_argument("--input")
    parser.add_argument("--manifest")
    parser.add_argument("--output")
    args = parser.parse_args()

    if args.prepare_manifest:
        rows = []
        for line in open(args.prepare_manifest, encoding="utf-8"):
            if line.strip():
                obj = json.loads(line)
                converted, name_map = convert_bfcl_functions(obj["function"])
                rows.append({
                    **obj,
                    "openai_functions": converted,
                    "name_map": name_map,
                })
        Path(args.prepared_out).write_text(json.dumps(rows, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"Prepared {len(rows)} BFCL items -> {args.prepared_out}")
        return

    manifest = {}
    for line in open(args.manifest, encoding="utf-8"):
        if line.strip():
            obj = json.loads(line)
            manifest[obj["id"]] = obj

    raw = json.loads(Path(args.input).read_text(encoding="utf-8"))
    scored_items = []
    for row in raw["items"]:
        item = manifest[row["id"]]
        cat = item["category"]
        if row.get("infraFailed"):
            scored_items.append({**row, "split": item["split"], "valid": False, "error": ["infraFailed"], "error_type": "infra_failure"})
            continue

        # Convert emitted tool calls [{name, arguments}] -> [{orig_name: args_dict}] expected by ast_checker
        _, name_map = convert_bfcl_functions(item["function"])
        model_output = []
        parse_errors = []
        for tc in row.get("toolCalls", []):
            safe_name = tc["name"]
            orig_name = name_map.get(safe_name, safe_name)
            args_val = tc.get("args")
            if args.rescore in ("archived-v2", "legacy") and isinstance(args_val, str):
                try:
                    args_val = json.loads(args_val)
                except Exception as exc:
                    parse_errors.append(f"Invalid JSON args for {safe_name}: {exc}")
                    args_val = {}
            if not isinstance(args_val, dict) or tc.get("argumentsValid") is False:
                parse_errors.append(f"Expected an argument object for {safe_name}")
            model_output.append({orig_name: args_val})

        terminal_error = row.get("outcome", "completed") != "completed"
        empty_reply = cat == "irrelevance" and not model_output and not (row.get("responseText") or "").strip()
        if args.rescore == "v2" and (terminal_error or empty_reply):
            res = {"valid": False, "error": ["No complete gateway answer"], "error_type": "invalid_response"}
        elif parse_errors:
            res = {"valid": False, "error": parse_errors, "error_type": "json_parse_error"}
        elif cat == "irrelevance":
            if len(model_output) == 0:
                res = {"valid": True, "error": [], "error_type": None}
            else:
                res = {
                    "valid": False,
                    "error": [f"Irrelevance violation: called {len(model_output)} tool(s): {[list(x.keys())[0] for x in model_output]}"],
                    "error_type": "irrelevance_error:called_function",
                }
        else:
            # ast_checker expects underscore_to_dot conversion disabled when orig_name already restored via name_map;
            # passing a known non-underscore_to_dot model id ("deepseek-v3" or "gpt-4o" check) — let's pass "Qwen/Qwen2.5-7B-Instruct" or handle dot names directly.
            res = ast_checker(
                item["function"],
                model_output,
                item["ground_truth"],
                Language.PYTHON,
                cat,
                "eval-dot-preserved",
            )
        # Secondary sensitivity: disregard duplicate identical calls only, preserving every argument.
        distinct = list({json.dumps(call, sort_keys=True): call for call in model_output}.values())
        lenient = res.get("valid", False)
        if not lenient and (args.rescore != "v2" or not terminal_error) and not parse_errors and cat != "irrelevance" and len(distinct) < len(model_output):
            lenient = ast_checker(item["function"], distinct, item["ground_truth"], Language.PYTHON, cat, "eval-dot-preserved").get("valid", False)
        if row.get("outcome", "").startswith(("TIMEOUT_", "REQUEST_CONTRACT_")):
            res["valid"] = lenient = False
        scored_items.append({
            **row,
            "split": item["split"],
            "lenient": bool(lenient),
            "valid": bool(res.get("valid", False)),
            "error": res.get("error", []),
            "error_type": res.get("error_type"),
        })

    summary = {
        "scoringVersion": {"previous-v2": "v2", "v2": "v2.1"}.get(args.rescore, args.rescore),
        "scorer": "bfcl_eval/eval_checker/ast_eval/ast_checker.py",
        "overall_40": summarize_subset(scored_items),
        "shared_20": summarize_subset([r for r in scored_items if r["split"] == "shared_20"]),
        "dev_20": summarize_subset([r for r in scored_items if r["split"] == "dev_20"]),
        "items": scored_items,
    }
    Path(args.output).write_text(json.dumps(summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps({
        "overall_40": summary["overall_40"],
        "shared_20": summary["shared_20"],
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
