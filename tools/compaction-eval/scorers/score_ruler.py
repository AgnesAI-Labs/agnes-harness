#!/usr/bin/env python3
"""RULER string-match scorer for the compaction acceptance kit (test-plan item 05).

Standard library only. Run with `python3 -I`:

  python3 -I scorers/score_ruler.py --items <ruler-40.jsonl> --pred <predictions.jsonl> --out <scored.json>
  python3 -I scorers/score_ruler.py --self-test

Port of upstream NVIDIA/RULER (https://github.com/NVIDIA/RULER, Apache-2.0, Copyright (c) 2024 NVIDIA
CORPORATION), commit db43f92ff634bbce1c33d1fb15858aec4bba509a. This file is a modified port:

  scripts/eval/synthetic/constants.py (sha256 6740467c17b8dc06b6b30f4f97e54ce8de81db0dd879f1538d0b6b5727f4bd5f)
    string_match_all, string_match_part, and the task -> metric table (niah, variable_tracking,
    common_words_extraction, freq_words_extraction -> string_match_all; qa -> string_match_part).
  scripts/eval/evaluate.py (sha256 b9a5fcbded7209663d97670496c74dbcd6358ddbe3d9887a0c5f0c4f974bfe1c)
    postprocess_pred: strip, replace every character in [\\x00-\\x1f] with a newline, strip again.

Both metrics are case-insensitive SUBSTRING tests of each reference inside the post-processed prediction
(reference "123" matches the prediction "91234"), exactly as upstream.

Items file (written by scripts/gen_ruler.py): one JSON object per line with id, tier, task, outputs, metric.
Predictions file: one JSON object per line,
  {"id": "ruler:<tier>:<task>:<n>", "arm": "...", "condition": "...", "response": "...", "scorable": true|false}
A row with "scorable": false gets score null and counts in n but not in scored / mean.

Scores: per row 100 * (matched references / references) for string_match_all, 100 * (any reference matched)
for string_match_part, 2 decimals. mean = 100 * mean of the unrounded row fractions of the scored rows,
2 decimals, which is upstream's metric_fn over those rows; null when no row was scored.
"""

import argparse
import hashlib
import json
import os
import re
import sys

SCHEMA_SCORED = "compaction-eval/ruler-scored/v1"
UPSTREAM_REPO = "https://github.com/NVIDIA/RULER"
UPSTREAM_COMMIT = "db43f92ff634bbce1c33d1fb15858aec4bba509a"
UPSTREAM_EVAL_CONSTANTS_SHA256 = "6740467c17b8dc06b6b30f4f97e54ce8de81db0dd879f1538d0b6b5727f4bd5f"
UPSTREAM_EVALUATE_SHA256 = "b9a5fcbded7209663d97670496c74dbcd6358ddbe3d9887a0c5f0c4f974bfe1c"

TIER_ORDER = ("16k", "32k", "64k", "128k")
TASK_ORDER = ("niah_single_1", "niah_multikey_2", "niah_multivalue", "niah_multiquery", "vt", "cwe", "fwe")


class ScoreError(Exception):
    pass


# --- upstream scripts/eval/synthetic/constants.py (verbatim) ---------------------------------------

def string_match_part(preds, refs):
    score = sum([max([1.0 if r.lower() in pred.lower() else 0.0 for r in ref]) for pred, ref in zip(preds, refs)]) / len(preds) * 100
    return round(score, 2)

def string_match_all(preds, refs):
    score = sum([sum([1.0 if r.lower() in pred.lower() else 0.0 for r in ref]) / len(ref) for pred, ref in zip(preds, refs)]) / len(preds) * 100
    return round(score, 2)


# --- upstream scripts/eval/evaluate.py postprocess_pred (verbatim body; task_config is unused there) ---

def postprocess_pred(predict_str):

    predict_str = predict_str.strip()

    # Remove all non-printable characters
    np_pattern = re.compile(r'[\x00-\x1f]')
    predict_str = np_pattern.sub('\n', predict_str).strip()

    return predict_str


# --- per-row form of the two metrics (the inner term of the upstream sums) -------------------------

def match_part_fraction(pred, ref):
    return max([1.0 if r.lower() in pred.lower() else 0.0 for r in ref])


def match_all_fraction(pred, ref):
    return sum([1.0 if r.lower() in pred.lower() else 0.0 for r in ref]) / len(ref)


METRICS = {
    "string_match_all": (string_match_all, match_all_fraction),
    "string_match_part": (string_match_part, match_part_fraction),
}


def round_score(fraction):
    """0-100 with 2 decimals, as upstream reports (round(fraction * 100, 2))."""
    return round(fraction * 100, 2)


# --- files -------------------------------------------------------------------------------------

def read_jsonl(path):
    with open(path, "rb") as handle:
        data = handle.read()
    rows = []
    for line_number, raw in enumerate(data.split(b"\n"), 1):
        if not raw.strip():
            continue
        try:
            row = json.loads(raw.decode("utf-8"))
        except ValueError as error:
            raise ScoreError("%s line %d: not valid JSON (%s)" % (path, line_number, error))
        if not isinstance(row, dict):
            raise ScoreError("%s line %d: not a JSON object" % (path, line_number))
        rows.append((line_number, row))
    return rows, hashlib.sha256(data).hexdigest()


def check_items(rows, label="items"):
    items = {}
    for line_number, row in rows:
        where = "%s line %d" % (label, line_number)
        for field in ("id", "tier", "task", "outputs", "metric"):
            if field not in row:
                raise ScoreError("%s: field %r is missing" % (where, field))
        if row["metric"] not in METRICS:
            raise ScoreError("%s: metric %r is not supported" % (where, row["metric"]))
        outputs = row["outputs"]
        if not isinstance(outputs, list) or not outputs or not all(isinstance(ref, str) and ref for ref in outputs):
            raise ScoreError("%s: outputs must be a non-empty list of non-empty strings" % where)
        if row["id"] in items:
            raise ScoreError("%s: id %r is repeated" % (where, row["id"]))
        items[row["id"]] = row
    if not items:
        raise ScoreError("%s: no items" % label)
    return items


def aggregate(scored, key_field, key_order):
    groups = {}
    for row, fraction in scored:
        key = (row["arm"], row["condition"], row[key_field]) if key_field else (row["arm"], row["condition"])
        group = groups.setdefault(key, {"n": 0, "scored": 0, "sum": 0.0})
        group["n"] += 1
        if fraction is not None:
            group["scored"] += 1
            group["sum"] += fraction

    def sort_key(key):
        if not key_field:
            return key
        position = key_order.index(key[2]) if key[2] in key_order else len(key_order)
        return (key[0], key[1], position, key[2])

    out = []
    for key in sorted(groups, key=sort_key):
        group = groups[key]
        entry = {"arm": key[0], "condition": key[1]}
        if key_field:
            entry[key_field] = key[2]
        entry["n"] = group["n"]
        entry["scored"] = group["scored"]
        entry["mean"] = round_score(group["sum"] / group["scored"]) if group["scored"] else None
        out.append(entry)
    return out


def score_predictions(items, predictions, pred_label="predictions"):
    """items: {id: item}; predictions: [(line number, row)]. Returns (rows, aggregates)."""
    scored = []
    seen = set()
    for line_number, row in predictions:
        where = "%s line %d" % (pred_label, line_number)
        for field in ("id", "arm", "condition"):
            if not isinstance(row.get(field), str) or not row[field]:
                raise ScoreError("%s: field %r must be a non-empty string" % (where, field))
        if not isinstance(row.get("scorable"), bool):
            raise ScoreError("%s: field 'scorable' must be true or false" % where)
        item = items.get(row["id"])
        if item is None:
            raise ScoreError("%s: id %r is not in the items file" % (where, row["id"]))
        key = (row["id"], row["arm"], row["condition"])
        if key in seen:
            raise ScoreError("%s: (id, arm, condition) %r appears more than once" % (where, key))
        seen.add(key)
        fraction = None
        if row["scorable"]:
            if not isinstance(row.get("response"), str):
                raise ScoreError("%s: scorable row needs a string 'response'" % where)
            fraction = METRICS[item["metric"]][1](postprocess_pred(row["response"]), item["outputs"])
        out_row = {
            "id": row["id"],
            "task": item["task"],
            "tier": item["tier"],
            "arm": row["arm"],
            "condition": row["condition"],
            "scorable": row["scorable"],
            "score": round_score(fraction) if fraction is not None else None,
            "metric": item["metric"],
        }
        scored.append((out_row, fraction))
    aggregates = {
        "byTier": aggregate(scored, "tier", TIER_ORDER),
        "byTask": aggregate(scored, "task", TASK_ORDER),
        "overall": aggregate(scored, None, ()),
    }
    return [row for row, _ in scored], aggregates


def run_scoring(args):
    item_rows, items_sha256 = read_jsonl(args.items)
    items = check_items(item_rows, label=args.items)
    predictions, pred_sha256 = read_jsonl(args.pred)
    rows, aggregates = score_predictions(items, predictions, pred_label=args.pred)
    result = {
        "schema": SCHEMA_SCORED,
        "scorer": {
            "upstreamRepo": UPSTREAM_REPO,
            "upstreamCommit": UPSTREAM_COMMIT,
            "evalConstantsPySha256": UPSTREAM_EVAL_CONSTANTS_SHA256,
            "evaluatePySha256": UPSTREAM_EVALUATE_SHA256,
            "postprocess": "strip; replace each character in [\\x00-\\x1f] with a newline; strip",
            "scoreRule": "per row: 100 * fraction of the item's outputs found (case-insensitive substring) in "
                         "the post-processed response (string_match_all) or 100 * any found (string_match_part), "
                         "2 decimals; null when the row is not scorable. mean: 100 * mean of the unrounded row "
                         "fractions of the scored rows, 2 decimals; null when no row was scored. "
                         "overall = all rows of an (arm, condition).",
        },
        "items": {"path": args.items, "sha256": items_sha256, "count": len(items)},
        "pred": {"path": args.pred, "sha256": pred_sha256, "rows": len(rows)},
        "rows": rows,
        "aggregates": aggregates,
    }
    out_dir = os.path.dirname(os.path.abspath(args.out))
    os.makedirs(out_dir, exist_ok=True)
    temporary = args.out + ".tmp-%d" % os.getpid()
    with open(temporary, "wb") as handle:
        handle.write((json.dumps(result, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
    os.replace(temporary, args.out)
    print("scored %d rows (%d not scorable) -> %s" % (
        len(rows), sum(1 for row in rows if row["score"] is None), args.out))
    for entry in aggregates["byTier"]:
        print("  %s / %s / %-4s n=%d scored=%d mean=%s" % (
            entry["arm"], entry["condition"], entry["tier"], entry["n"], entry["scored"], entry["mean"]))
    return 0


# --- self-test -------------------------------------------------------------------------------------

def self_test():
    failures = []

    def check(name, got, want):
        if got != want:
            failures.append("%s: got %r, want %r" % (name, got, want))

    def expect_error(name, call):
        try:
            call()
        except ScoreError:
            return
        failures.append("%s: no ScoreError raised" % name)

    # upstream metric functions, hand-checkable
    check("all: both found", string_match_all(["The numbers are 1234567 and 7654321."], [["1234567", "7654321"]]), 100.0)
    check("all: one of two", string_match_all(["only 1234567"], [["1234567", "7654321"]]), 50.0)
    check("all: one of three", string_match_all(["x"], [["x", "y", "z"]]), 33.33)
    check("all: none", string_match_all(["nothing"], [["1234567"]]), 0.0)
    check("all: case-insensitive", string_match_all(["vars: abcde, fghij"], [["ABCDE", "FGHIJ"]]), 100.0)
    check("all: substring counts", string_match_all(["91234"], [["123"]]), 100.0)
    check("all: two predictions", string_match_all(["a", "b c"], [["a"], ["b", "d"]]), 75.0)
    check("part: any found", string_match_part(["paris or rome"], [["rome", "milan"]]), 100.0)
    check("part: none", string_match_part(["paris"], [["rome", "milan"]]), 0.0)
    check("part: two predictions", string_match_part(["rome", "paris"], [["rome"], ["rome"]]), 50.0)

    # postprocess_pred
    check("postprocess: strip + control chars", postprocess_pred("  \tfoo\x00bar\r\n "), "foo\nbar")
    check("postprocess: tab inside", postprocess_pred("a\tb"), "a\nb")
    check("postprocess: plain", postprocess_pred("plain text"), "plain text")
    check("postprocess: control char splits a reference",
          match_all_fraction(postprocess_pred("12\x0034"), ["1234"]), 0.0)

    # per-row helpers equal the upstream functions on one prediction
    cases = [("1234567 and 7654321", ["1234567", "7654321"]), ("only 1234567", ["1234567", "7654321", "1"]),
             ("", ["x"]), ("X y", ["x", "y", "z"])]
    for pred, ref in cases:
        check("row == upstream all %r" % pred, round_score(match_all_fraction(pred, ref)), string_match_all([pred], [ref]))
        check("row == upstream part %r" % pred, round_score(match_part_fraction(pred, ref)), string_match_part([pred], [ref]))

    # end to end
    item_rows = [
        (1, {"id": "ruler:16k:niah_multivalue:0", "tier": "16k", "task": "niah_multivalue",
             "outputs": ["1111111", "2222222", "3333333", "4444444"], "metric": "string_match_all"}),
        (2, {"id": "ruler:16k:vt:0", "tier": "16k", "task": "vt",
             "outputs": ["AAAAA", "BBBBB", "CCCCC", "DDDDD", "EEEEE"], "metric": "string_match_all"}),
        (3, {"id": "ruler:128k:vt:0", "tier": "128k", "task": "vt",
             "outputs": ["FFFFF", "GGGGG", "HHHHH", "IIIII", "JJJJJ"], "metric": "string_match_all"}),
        (4, {"id": "qa:x", "tier": "128k", "task": "qa", "outputs": ["rome", "roma"], "metric": "string_match_part"}),
    ]
    items = check_items(item_rows)
    predictions = [
        (1, {"id": "ruler:16k:niah_multivalue:0", "arm": "A", "condition": "c1", "scorable": True,
             "response": "They are 1111111, 2222222 and 3333333."}),                      # 3/4 -> 75.0
        (2, {"id": "ruler:16k:vt:0", "arm": "A", "condition": "c1", "scorable": True,
             "response": "\n aaaaa bbbbb \n"}),                                           # 2/5 -> 40.0
        (3, {"id": "ruler:128k:vt:0", "arm": "A", "condition": "c1", "scorable": False, "response": ""}),
        (4, {"id": "qa:x", "arm": "A", "condition": "c1", "scorable": True, "response": "Roma"}),  # 100.0
        (5, {"id": "ruler:16k:vt:0", "arm": "B", "condition": "c1", "scorable": True,
             "response": "AAAAA BBBBB CCCCC DDDDD EEEEE"}),                               # 100.0
        (6, {"id": "ruler:128k:vt:0", "arm": "B", "condition": "c1", "scorable": False}),
    ]
    rows, aggregates = score_predictions(items, predictions)
    check("rows: scores", [row["score"] for row in rows], [75.0, 40.0, None, 100.0, 100.0, None])
    check("rows: first row", rows[0], {
        "id": "ruler:16k:niah_multivalue:0", "task": "niah_multivalue", "tier": "16k", "arm": "A",
        "condition": "c1", "scorable": True, "score": 75.0, "metric": "string_match_all"})
    check("byTier", aggregates["byTier"], [
        {"arm": "A", "condition": "c1", "tier": "16k", "n": 2, "scored": 2, "mean": 57.5},
        {"arm": "A", "condition": "c1", "tier": "128k", "n": 2, "scored": 1, "mean": 100.0},
        {"arm": "B", "condition": "c1", "tier": "16k", "n": 1, "scored": 1, "mean": 100.0},
        {"arm": "B", "condition": "c1", "tier": "128k", "n": 1, "scored": 0, "mean": None},
    ])
    check("byTask", aggregates["byTask"], [
        {"arm": "A", "condition": "c1", "task": "niah_multivalue", "n": 1, "scored": 1, "mean": 75.0},
        {"arm": "A", "condition": "c1", "task": "vt", "n": 2, "scored": 1, "mean": 40.0},
        {"arm": "A", "condition": "c1", "task": "qa", "n": 1, "scored": 1, "mean": 100.0},
        {"arm": "B", "condition": "c1", "task": "vt", "n": 2, "scored": 1, "mean": 100.0},
    ])
    check("overall", aggregates["overall"], [
        {"arm": "A", "condition": "c1", "n": 4, "scored": 3, "mean": 71.67},
        {"arm": "B", "condition": "c1", "n": 2, "scored": 1, "mean": 100.0},
    ])
    # the group mean is upstream's metric over the scored rows of the group
    check("mean == upstream metric_fn", aggregates["byTier"][0]["mean"], string_match_all(
        [postprocess_pred(predictions[0][1]["response"]), postprocess_pred(predictions[1][1]["response"])],
        [item_rows[0][1]["outputs"], item_rows[1][1]["outputs"]]))

    # input errors
    good = {"id": "ruler:16k:vt:0", "arm": "A", "condition": "c1", "scorable": True, "response": "x"}
    expect_error("unknown id", lambda: score_predictions(items, [(1, dict(good, id="nope"))]))
    expect_error("repeated key", lambda: score_predictions(items, [(1, good), (2, dict(good))]))
    expect_error("scorable not bool", lambda: score_predictions(items, [(1, dict(good, scorable="yes"))]))
    expect_error("missing response", lambda: score_predictions(
        items, [(1, {"id": "ruler:16k:vt:0", "arm": "A", "condition": "c1", "scorable": True})]))
    expect_error("missing arm", lambda: score_predictions(items, [(1, dict(good, arm=""))]))
    expect_error("empty outputs", lambda: check_items(
        [(1, {"id": "a", "tier": "16k", "task": "vt", "outputs": [], "metric": "string_match_all"})]))
    expect_error("unknown metric", lambda: check_items(
        [(1, {"id": "a", "tier": "16k", "task": "vt", "outputs": ["x"], "metric": "f1"})]))

    if failures:
        for line in failures:
            sys.stderr.write("FAIL %s\n" % line)
        sys.stderr.write("score_ruler self-test: %d failure(s)\n" % len(failures))
        return 1
    print("score_ruler self-test: ok")
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description="RULER string-match scorer (port of NVIDIA/RULER).")
    parser.add_argument("--items", help="ruler-40.jsonl written by scripts/gen_ruler.py")
    parser.add_argument("--pred", help="predictions.jsonl")
    parser.add_argument("--out", help="scored.json to write")
    parser.add_argument("--self-test", action="store_true", help="run the built-in hand-checkable cases and exit")
    args = parser.parse_args(argv)
    if args.self_test:
        return self_test()
    if not (args.items and args.pred and args.out):
        parser.error("--items, --pred and --out are required (or use --self-test)")
    try:
        return run_scoring(args)
    except ScoreError as error:
        sys.stderr.write("score_ruler: %s\n" % error)
        return 1


if __name__ == "__main__":
    sys.exit(main())
