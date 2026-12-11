#!/usr/bin/env python3
"""Freeze the BFCL 120-item subset of test-plan item 02 (and the 40 multi-turn items item 03 reuses).

Reads the upstream data files as data only (nothing from the checkout is imported or executed) and writes

  manifests/bfcl-120.json        the items in their fixed order, with tool schemas and ground truth
  manifests/bfcl-120.lock.json   upstream commit, sha256 of every source file read, sha256 of the slice

Usage (python3 -I, standard library only):

  python3 -I tools/context-eval/scripts/build-manifests.py \
    --bfcl <gorilla checkout>/berkeley-function-call-leaderboard/bfcl_eval --commit <sha> --out tools/context-eval/manifests

Selection (fixed, see README):
  single-turn  the first 20 entries of simple_python, multiple, parallel, irrelevance (a superset of the
               40 items frozen in tools/prompt-harness-eval/manifests/bfcl-40.jsonl, which are the first 10)
  multi-turn   entries 0, 20, 40, ... 180 of multi_turn_base, _miss_func, _miss_param, _long_context
               (the same ten scenarios in each of the four variants; together they use all eight backends)

Ported from upstream at the pinned commit (ShishirPatil/gorilla, berkeley-function-call-leaderboard):
  bfcl_eval/model_handler/utils.py   convert_to_tool / _cast_to_openai_type (OpenAI style)
  bfcl_eval/utils.py                 populate_test_cases_with_predefined_functions (hold-out handling)
"""
from __future__ import annotations

import argparse
import ast
import copy
import hashlib
import json
import re
from pathlib import Path

SINGLE = ["simple_python", "multiple", "parallel", "irrelevance"]
MULTI = ["multi_turn_base", "multi_turn_miss_func", "multi_turn_miss_param", "multi_turn_long_context"]
MULTI_INDEXES = list(range(0, 200, 20))
# Ten items replayed cold then hot (TC-02-02): two per single-turn category and two multi-turn items.
CACHE_10 = [
    "simple_python_0", "simple_python_10", "multiple_0", "multiple_10", "parallel_0", "parallel_10",
    "irrelevance_0", "irrelevance_10", "multi_turn_base_0", "multi_turn_miss_param_0",
]
# The 20 items of the development-stage run ("开发期先跑 20 题"): the first two single-turn items of each
# category and three scenarios of each multi-turn variant.
DEV_20 = [f"{c}_{i}" for c in SINGLE for i in (0, 1)] + [f"{c}_{i}" for c in MULTI for i in (0, 60, 100)]


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(1 << 20):
            h.update(chunk)
    return h.hexdigest()


def jsonl(path: Path):
    return [json.loads(line) for line in open(path, encoding="utf-8") if line.strip()]


def module_constant(path: Path, name: str):
    """A module-level literal of an upstream Python file, read with ast (the file is not executed)."""
    tree = ast.parse(path.read_text(encoding="utf-8"))
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id == name for t in node.targets):
            return ast.literal_eval(node.value)
    raise KeyError(f"{name} not found in {path}")


def cast_properties(properties: dict, mapping: dict) -> dict:
    """Port of upstream _cast_to_openai_type for mapping == GORILLA_TO_OPENAPI."""
    for key, value in properties.items():
        if "type" not in value:
            properties[key]["type"] = "string"
        else:
            var_type = value["type"]
            if var_type == "float":
                properties[key]["format"] = "float"
                properties[key]["description"] = properties[key].get("description", "") + " This is a float type value."
            properties[key]["type"] = mapping.get(var_type, "string")
        if properties[key]["type"] in ("array", "object"):
            if "properties" in properties[key]:
                properties[key]["properties"] = cast_properties(properties[key]["properties"], mapping)
            elif "items" in properties[key]:
                items = properties[key]["items"]
                items["type"] = mapping[items["type"]]
                if items["type"] == "array" and "items" in items:
                    items["items"]["type"] = mapping[items["items"]["type"]]
                elif items["type"] == "object" and "properties" in items:
                    items["properties"] = cast_properties(items["properties"], mapping)
    return properties


def to_openai(functions: list, mapping: dict):
    """Port of upstream convert_to_tool (OpenAI style): returns the tool list and safe-name -> original name."""
    tools, name_map = [], {}
    for item in copy.deepcopy(functions):
        original = item["name"]
        safe = re.sub(r"\.", "_", original)
        name_map[safe] = original
        params = item["parameters"]
        params["type"] = "object"
        params["properties"] = cast_properties(params.get("properties", {}), mapping)
        tools.append({"name": safe, "description": item.get("description", safe), "parameters": params})
    return tools, name_map


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--bfcl", required=True, help="path of upstream bfcl_eval")
    ap.add_argument("--commit", required=True, help="the upstream commit the checkout is at")
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    root = Path(args.bfcl)
    data = root / "data"
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    hashes: dict[str, str] = {}

    def read(rel: str):
        hashes[rel] = sha256_file(root / rel)
        return jsonl(root / rel)

    hashes["constants/type_mappings.py"] = sha256_file(root / "constants/type_mappings.py")
    hashes["constants/default_prompts.py"] = sha256_file(root / "constants/default_prompts.py")
    hashes["constants/executable_backend_config.py"] = sha256_file(root / "constants/executable_backend_config.py")
    mapping = module_constant(root / "constants/type_mappings.py", "GORILLA_TO_OPENAPI")
    holdout_prompt = module_constant(root / "constants/default_prompts.py", "DEFAULT_USER_PROMPT_FOR_ADDITIONAL_FUNCTION_FC")
    step_limit = module_constant(root / "constants/default_prompts.py", "MAXIMUM_STEP_LIMIT")
    doc_files = module_constant(root / "constants/executable_backend_config.py", "MULTI_TURN_FUNC_DOC_FILE_MAPPING")

    items = []
    for cat in SINGLE:
        questions = read(f"data/BFCL_v4_{cat}.json")[:20]
        answers = {}
        if (data / "possible_answer" / f"BFCL_v4_{cat}.json").exists():
            answers = {a["id"]: a["ground_truth"] for a in read(f"data/possible_answer/BFCL_v4_{cat}.json")}
        for q in questions:
            tools, name_map = to_openai(q["function"], mapping)
            items.append({
                "id": q["id"], "category": cat, "kind": "single",
                "question": q["question"], "function": q["function"], "ground_truth": answers.get(q["id"]),
                "tools": tools, "name_map": name_map,
            })

    class_docs: dict[str, list] = {}
    class_tools: dict[str, list] = {}
    for cat in MULTI:
        entries = read(f"data/BFCL_v4_{cat}.json")
        answers = {a["id"]: a["ground_truth"] for a in read(f"data/possible_answer/BFCL_v4_{cat}.json")}
        for index in MULTI_INDEXES:
            e = entries[index]
            assert e["id"] == f"{cat}_{index}", e["id"]
            for cls in e["involved_classes"]:
                if cls not in class_docs:
                    rel = f"data/multi_turn_func_doc/{doc_files[cls]}"
                    class_docs[cls] = read(rel)
                    class_tools[cls], _ = to_openai(class_docs[cls], mapping)
            all_names = [d["name"] for cls in e["involved_classes"] for d in class_docs[cls]]
            assert len(all_names) == len(set(all_names)), f"{e['id']}: function names collide across classes"
            missed = e.get("missed_function", {})
            held = {name for names in missed.values() for name in names}
            assert held <= set(all_names), f"{e['id']}: held-out function not in the class docs"
            for turn, names in missed.items():
                assert e["question"][int(turn)] == [], f"{e['id']}: hold-out turn {turn} has a user message"
            items.append({
                "id": e["id"], "category": cat, "kind": "multi",
                "question": e["question"], "initial_config": e["initial_config"],
                "involved_classes": e["involved_classes"], "ground_truth": answers[e["id"]],
                "missed_function": missed, "excluded_function": e.get("excluded_function", []),
                # Tool names offered from the first turn; a held-out tool joins at its turn.
                "initial_tools": [n for n in all_names if n not in held],
            })

    ids = [i["id"] for i in items]
    assert len(ids) == 120 and len(set(ids)) == 120
    assert all(i in ids for i in CACHE_10) and all(i in ids for i in DEV_20) and len(DEV_20) == 20
    manifest = {
        "version": "bfcl-120-v1",
        "upstream": {
            "repo": "https://github.com/ShishirPatil/gorilla",
            "path": "berkeley-function-call-leaderboard/bfcl_eval",
            "commit": args.commit,
        },
        "order": ids,
        "cache10": CACHE_10,
        "dev20": DEV_20,
        "holdoutUserPrompt": holdout_prompt,
        "maximumStepLimit": step_limit,
        "multiTurnFuncDocs": class_docs,
        "multiTurnTools": class_tools,
        "items": items,
    }
    slice_path = out / "bfcl-120.json"
    slice_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    counts: dict[str, int] = {}
    for i in items:
        counts[i["category"]] = counts.get(i["category"], 0) + 1
    lock = {
        "version": "bfcl-120-v1",
        "upstream": manifest["upstream"],
        "sourceFilesSha256": dict(sorted(hashes.items())),
        "sliceFile": "tools/context-eval/manifests/bfcl-120.json",
        "sliceSha256": sha256_file(slice_path),
        "counts": counts,
        "total": len(items),
        "order": ids,
        "cache10": CACHE_10,
        "dev20": DEV_20,
        "scorers": {
            "single": "bfcl_eval/eval_checker/ast_eval/ast_checker.py + zero-call check for irrelevance",
            "multi": "bfcl_eval/eval_checker/multi_turn_eval/multi_turn_checker.py (state + response + irrelevance)",
            "astCheckerSha256": sha256_file(root / "eval_checker/ast_eval/ast_checker.py"),
            "multiTurnCheckerSha256": sha256_file(root / "eval_checker/multi_turn_eval/multi_turn_checker.py"),
            "multiTurnUtilsSha256": sha256_file(root / "eval_checker/multi_turn_eval/multi_turn_utils.py"),
        },
    }
    (out / "bfcl-120.lock.json").write_text(json.dumps(lock, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(json.dumps({"total": len(items), "counts": counts, "sliceSha256": lock["sliceSha256"]}))


if __name__ == "__main__":
    main()
