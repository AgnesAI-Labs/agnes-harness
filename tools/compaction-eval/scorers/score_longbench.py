#!/usr/bin/env python3
"""LongBench v1 QA-F1 scorer for the compaction acceptance kit (test-plan item 04).

Standard library only (jieba is imported only for `--zh-tokenizer jieba`). Run with `python3 -I`:

  python3 -I scorers/score_longbench.py --items <longbench-60.jsonl> --pred <predictions.jsonl> --out <scored.json>
                                        [--zh-tokenizer char|jieba]
  python3 -I scorers/score_longbench.py --self-test

Port of upstream THUDM/LongBench (https://github.com/THUDM/LongBench), commit
2e00731f8d0bff23dc4325161044d0ed8af94c1e:

  LongBench/metrics.py (sha256 e22e2a2662e0f7e683137fa3541f64edb6a801e9138d16d2f3459a6ab9941323)
    normalize_answer, normalize_zh_answer, f1_score, qa_f1_score, qa_f1_zh_score
  LongBench/eval.py (sha256 1a3acfc25d9b053e9bb75c479f7e385d0cb9989f0f7115346b7d632655967721)
    dataset2metric (multifieldqa_zh -> qa_f1_zh_score; qasper, hotpotqa -> qa_f1_score) and the per-item
    part of scorer(): score = max over the item's answers, starting from 0.

First-line rule, eval.py scorer():
    if dataset in ["trec", "triviaqa", "samsum", "lsht"]:
        prediction = prediction.lstrip('\\n').split('\\n')[0]
  None of multifieldqa_zh / qasper / hotpotqa is in that list, so for the kit's three datasets the WHOLE
  prediction is scored, with no first-line cut. The rule is ported as written (apply_first_line_rule).

Chinese tokenizer (qa_f1_zh_score):
  jieba  upstream behaviour: jieba.cut(text, cut_all=False), each token normalised with normalize_zh_answer,
         empty tokens dropped. Needs the jieba package; the scorer stops with an error when it is missing.
  char   documented fallback, no dependency: normalize_zh_answer(text), then every remaining character is one
         token (the normalisation already removes all whitespace and punctuation). Numbers and Latin words
         are split per character too. Scores are NOT comparable with upstream jieba numbers; compare arms
         only when they were scored with the same tokenizer.

Predictions file: one JSON object per line,
  {"id": "<dataset>:<_id>", "arm": "...", "condition": "...", "response": "...", "scorable": true|false}
A row with "scorable": false gets score null and counts in n but not in scored / mean.
"""

import argparse
import hashlib
import json
import os
import re
import string
import sys
from collections import Counter

SCHEMA_SCORED = "compaction-eval/longbench-scored/v1"
UPSTREAM_REPO = "https://github.com/THUDM/LongBench"
UPSTREAM_COMMIT = "2e00731f8d0bff23dc4325161044d0ed8af94c1e"
UPSTREAM_METRICS_SHA256 = "e22e2a2662e0f7e683137fa3541f64edb6a801e9138d16d2f3459a6ab9941323"
UPSTREAM_EVAL_SHA256 = "1a3acfc25d9b053e9bb75c479f7e385d0cb9989f0f7115346b7d632655967721"

# eval.py dataset2metric, restricted to the kit's three datasets.
DATASET2METRIC = {
    "multifieldqa_zh": "qa_f1_zh_score",
    "qasper": "qa_f1_score",
    "hotpotqa": "qa_f1_score",
}
# eval.py scorer(): datasets whose prediction is cut to its first line.
FIRST_LINE_DATASETS = ("trec", "triviaqa", "samsum", "lsht")
FIRST_LINE_RULE = (
    "eval.py scorer(): `if dataset in [\"trec\", \"triviaqa\", \"samsum\", \"lsht\"]: "
    "prediction = prediction.lstrip('\\n').split('\\n')[0]`; multifieldqa_zh, qasper and hotpotqa are not "
    "in the list, so the whole prediction is scored."
)
DATASET_ORDER = ("multifieldqa_zh", "qasper", "hotpotqa")
TIER_ORDER = ("short", "medium", "long")
ZH_TOKENIZERS = ("char", "jieba")

# metrics.py normalize_zh_answer: cn_punctuation, verbatim (written as escapes so no editor can alter it).
CN_PUNCTUATION = (
    "！？｡。＂＃＄％＆＇（）＊＋，－／"
    "：；＜＝＞＠［＼］＾＿｀｛｜｝～｟"
    "｠｢｣､、〃》「」『』【】〔〕〖〗"
    "〘〙〚〛〜〝〞〟〰〾〿–—‘’‛“"
    "”„‟…‧﹏."
)


class ScoreError(Exception):
    pass


# --- port of LongBench/metrics.py ------------------------------------------------------------------

def normalize_answer(s):
    """Lower text and remove punctuation, articles and extra whitespace."""

    def remove_articles(text):
        return re.sub(r"\b(a|an|the)\b", " ", text)

    def white_space_fix(text):
        return " ".join(text.split())

    def remove_punc(text):
        exclude = set(string.punctuation)
        return "".join(ch for ch in text if ch not in exclude)

    def lower(text):
        return text.lower()

    return white_space_fix(remove_articles(remove_punc(lower(s))))


def normalize_zh_answer(s):
    """Lower text and remove punctuation, extra whitespace."""

    def white_space_fix(text):
        return "".join(text.split())

    def remove_punc(text):
        all_punctuation = set(string.punctuation + CN_PUNCTUATION)
        return "".join(ch for ch in text if ch not in all_punctuation)

    def lower(text):
        return text.lower()

    return white_space_fix(remove_punc(lower(s)))


def f1_score(prediction, ground_truth, **kwargs):
    common = Counter(prediction) & Counter(ground_truth)
    num_same = sum(common.values())
    if num_same == 0:
        return 0
    precision = 1.0 * num_same / len(prediction)
    recall = 1.0 * num_same / len(ground_truth)
    f1 = (2 * precision * recall) / (precision + recall)
    return f1


def qa_f1_score(prediction, ground_truth, **kwargs):
    normalized_prediction = normalize_answer(prediction)
    normalized_ground_truth = normalize_answer(ground_truth)

    prediction_tokens = normalized_prediction.split()
    ground_truth_tokens = normalized_ground_truth.split()
    return f1_score(prediction_tokens, ground_truth_tokens)


def jieba_cut(text):
    """Upstream tokenizer call: list(jieba.cut(text, cut_all=False))."""
    import jieba  # checked for presence in load_zh_tokenizer()
    return list(jieba.cut(text, cut_all=False))


def qa_f1_zh_score(prediction, ground_truth, cut=jieba_cut, **kwargs):
    """Upstream qa_f1_zh_score; `cut` is the word segmenter (upstream: jieba)."""
    prediction_tokens = cut(prediction)
    ground_truth_tokens = cut(ground_truth)
    prediction_tokens = [normalize_zh_answer(token) for token in prediction_tokens]
    ground_truth_tokens = [normalize_zh_answer(token) for token in ground_truth_tokens]
    prediction_tokens = [token for token in prediction_tokens if len(token) > 0]
    ground_truth_tokens = [token for token in ground_truth_tokens if len(token) > 0]
    return f1_score(prediction_tokens, ground_truth_tokens)


# --- kit additions ---------------------------------------------------------------------------------

def qa_f1_zh_char_score(prediction, ground_truth, **kwargs):
    """Fallback without jieba: same normalisation, then one token per remaining character."""
    return f1_score(list(normalize_zh_answer(prediction)), list(normalize_zh_answer(ground_truth)))


def load_zh_tokenizer(name):
    """Return (zh metric function, jieba version or None)."""
    if name == "char":
        return qa_f1_zh_char_score, None
    if name == "jieba":
        try:
            import jieba
        except ImportError:
            raise ScoreError("--zh-tokenizer jieba: the jieba package cannot be imported in this Python. "
                             "Run where jieba is installed, or use --zh-tokenizer char (documented fallback).")
        return qa_f1_zh_score, getattr(jieba, "__version__", "unknown")
    raise ScoreError("unknown zh tokenizer %r (choose from %s)" % (name, ", ".join(ZH_TOKENIZERS)))


def apply_first_line_rule(dataset, prediction):
    """eval.py scorer(): first-line cut for trec / triviaqa / samsum / lsht only."""
    if dataset in FIRST_LINE_DATASETS:
        prediction = prediction.lstrip("\n").split("\n")[0]
    return prediction


def score_item(dataset, prediction, answers, zh_metric):
    """Per-item part of eval.py scorer(): max over the answers. Returns the raw score in [0, 1]."""
    metric_name = DATASET2METRIC.get(dataset)
    if metric_name is None:
        raise ScoreError("dataset %r is not supported by this scorer" % dataset)
    metric = zh_metric if metric_name == "qa_f1_zh_score" else qa_f1_score
    score = 0.0
    prediction = apply_first_line_rule(dataset, prediction)
    for ground_truth in answers:
        score = max(score, metric(prediction, ground_truth))
    return score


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


def load_items(path):
    rows, digest = read_jsonl(path)
    items = {}
    for line_number, row in rows:
        for field in ("id", "dataset", "tier", "answers"):
            if field not in row:
                raise ScoreError("%s line %d: field %r is missing" % (path, line_number, field))
        if row["dataset"] not in DATASET2METRIC:
            raise ScoreError("%s line %d: dataset %r is not supported" % (path, line_number, row["dataset"]))
        if not isinstance(row["answers"], list) or not row["answers"] \
                or not all(isinstance(answer, str) for answer in row["answers"]):
            raise ScoreError("%s line %d: answers must be a non-empty list of strings" % (path, line_number))
        if row["id"] in items:
            raise ScoreError("%s line %d: id %r is repeated" % (path, line_number, row["id"]))
        items[row["id"]] = row
    if not items:
        raise ScoreError("%s: no items" % path)
    return items, digest


def round_score(raw):
    """0-100 with 2 decimals, as upstream reports (round(100 * score, 2))."""
    return round(100.0 * raw, 2)


def aggregate(scored, key_field, key_order):
    groups = {}
    for row, raw in scored:
        key = (row["arm"], row["condition"], row[key_field]) if key_field else (row["arm"], row["condition"])
        group = groups.setdefault(key, {"n": 0, "scored": 0, "sum": 0.0})
        group["n"] += 1
        if raw is not None:
            group["scored"] += 1
            group["sum"] += raw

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
        # Mean of the unrounded per-item scores, then x100 and rounded, as upstream scorer() does.
        entry["mean"] = round_score(group["sum"] / group["scored"]) if group["scored"] else None
        out.append(entry)
    return out


def score_predictions(items, predictions, zh_tokenizer, zh_metric, pred_label="predictions"):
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
        dataset = item["dataset"]
        metric_name = DATASET2METRIC[dataset]
        raw = None
        if row["scorable"]:
            if not isinstance(row.get("response"), str):
                raise ScoreError("%s: scorable row needs a string 'response'" % where)
            raw = score_item(dataset, row["response"], item["answers"], zh_metric)
        out_row = {
            "id": row["id"],
            "dataset": dataset,
            "tier": item["tier"],
            "arm": row["arm"],
            "condition": row["condition"],
            "score": round_score(raw) if raw is not None else None,
            "metric": metric_name,
            "zhTokenizer": zh_tokenizer if metric_name == "qa_f1_zh_score" else None,
        }
        scored.append((out_row, raw))
    aggregates = {
        "byDataset": aggregate(scored, "dataset", DATASET_ORDER),
        "byTier": aggregate(scored, "tier", TIER_ORDER),
        "overall": aggregate(scored, None, ()),
    }
    return [row for row, _ in scored], aggregates


def run_scoring(args):
    zh_metric, jieba_version = load_zh_tokenizer(args.zh_tokenizer)
    items, items_sha256 = load_items(args.items)
    predictions, pred_sha256 = read_jsonl(args.pred)
    rows, aggregates = score_predictions(items, predictions, args.zh_tokenizer, zh_metric, pred_label=args.pred)
    result = {
        "schema": SCHEMA_SCORED,
        "scorer": {
            "upstreamRepo": UPSTREAM_REPO,
            "upstreamCommit": UPSTREAM_COMMIT,
            "metricsPySha256": UPSTREAM_METRICS_SHA256,
            "evalPySha256": UPSTREAM_EVAL_SHA256,
            "datasetMetric": dict(DATASET2METRIC),
            "firstLineRule": FIRST_LINE_RULE,
            "scoreRule": "per row: 100 * max over the item's answers of the metric, 2 decimals; null when the "
                         "row is not scorable. mean: 100 * mean of the unrounded scores of the scored rows, "
                         "2 decimals; null when no row was scored. overall = all items of an (arm, condition).",
        },
        "zhTokenizer": args.zh_tokenizer,
        "jiebaVersion": jieba_version,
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
    print("scored %d rows (%d not scorable), zh tokenizer: %s -> %s" % (
        len(rows), sum(1 for row in rows if row["score"] is None), args.zh_tokenizer, args.out))
    for entry in aggregates["byDataset"]:
        print("  %s / %s / %-16s n=%d scored=%d mean=%s" % (
            entry["arm"], entry["condition"], entry["dataset"], entry["n"], entry["scored"], entry["mean"]))
    return 0


# --- self-test -------------------------------------------------------------------------------------

def self_test():
    failures = []

    def check(name, got, want):
        ok = got == want
        print("%s  %s%s" % ("ok  " if ok else "FAIL", name, "" if ok else "  got %r, want %r" % (got, want)))
        if not ok:
            failures.append(name)

    def en(prediction, answers, dataset="hotpotqa"):
        return round_score(score_item(dataset, prediction, answers, qa_f1_zh_char_score))

    def zh(prediction, answers):
        return round_score(score_item("multifieldqa_zh", prediction, answers, qa_f1_zh_char_score))

    # normalisation
    check("normalize_answer: case, punctuation, articles, spaces",
          normalize_answer("  The  Eiffel-Tower, an A+ site! "), "eiffeltower site")
    check("normalize_zh_answer: punctuation (ASCII + CJK), spaces, case",
          normalize_zh_answer(" 厦门 大学。（ABC）,《书》"),
          "厦门大学abc《书")  # upstream list has no left book-title mark
    check("cn_punctuation: 75 characters as upstream", len(CN_PUNCTUATION), 75)

    # English token F1: pred tokens {cat, sat, on, mat}, answer {cat, sat}: P=2/4, R=2/2, F1=2/3
    check("en F1 partial overlap = 66.67", en("The cat sat on the mat.", ["a cat sat"]), 66.67)
    check("en F1 exact after normalisation = 100", en("The Eiffel Tower!", ["eiffel tower"]), 100.0)
    check("en F1 no overlap = 0", en("London", ["Paris"]), 0.0)
    # multiset overlap: pred x y y, answer y y z: same=2, P=2/3, R=2/3, F1=2/3
    check("en F1 counts repeated tokens = 66.67", en("x y y", ["y y z"]), 66.67)
    check("en empty prediction = 0", en("", ["Paris"]), 0.0)
    check("en prediction of punctuation only = 0", en("...", ["Paris"]), 0.0)

    # multi-answer: best answer wins
    check("multi-answer max = 100", en("yes", ["no", "yes"], dataset="qasper"), 100.0)
    # pred {paris, france}: vs "Paris" F1=2/3, vs "Lyon" 0, vs "Paris, France" 1
    check("multi-answer max picks the best of three = 100", en("Paris France", ["Paris", "Lyon", "Paris, France"]), 100.0)
    check("multi-answer max keeps the partial best = 66.67", en("Paris France", ["Paris", "Lyon"]), 66.67)

    # first-line rule: not applied to our datasets (whole prediction scored), applied to upstream's four
    # pred tokens {paris, because, it, is, capital}: P=1/5, R=1, F1=1/3
    check("no first-line cut for hotpotqa = 33.33", en("Paris\nBecause it is the capital", ["Paris"]), 33.33)
    check("first-line cut for triviaqa (upstream list)",
          apply_first_line_rule("triviaqa", "\n\nParis\nBecause it is the capital"), "Paris")
    check("no first-line cut for qasper / multifieldqa_zh",
          [apply_first_line_rule(name, "a\nb") for name in ("qasper", "multifieldqa_zh", "hotpotqa")], ["a\nb"] * 3)

    # Chinese char F1: pred chars {bei, jing, da, xue}, answer {bei, jing}: P=2/4, R=1, F1=2/3
    check("zh char F1 partial = 66.67", zh("北京大学。", ["北京"]), 66.67)
    check("zh char F1 exact with punctuation and spaces = 100",
          zh(" 厦门 大学 ", ["厦门大学。"]), 100.0)
    # pred "shanghai" + 2 CJK chars = 10 tokens, answer 2 tokens: P=2/10, R=1, F1=1/3
    check("zh char F1 mixed Latin + CJK = 33.33", zh("Shanghai，上海。", ["上海"]), 33.33)
    check("zh empty prediction = 0", zh("", ["北京"]), 0.0)
    check("zh no overlap = 0", zh("上海", ["北京"]), 0.0)

    # jieba code path with a stand-in segmenter (split on '|'): tokens are normalised, empty ones dropped
    def fake_cut(text):
        return text.split("|")
    # pred tokens {bei jing, da xue} (the "。" token normalises to empty), answer {bei jing}: P=1/2, R=1
    check("zh word-level path (stand-in segmenter) = 66.67",
          round_score(qa_f1_zh_score("北京|大学|。", "北京", cut=fake_cut)), 66.67)
    try:
        import jieba  # noqa: F401
        have_jieba = True
    except ImportError:
        have_jieba = False
    if have_jieba:
        check("zh jieba exact = 100", round_score(qa_f1_zh_score("厦门大学。", "厦门大学")), 100.0)
    else:
        print("skip  real jieba case (jieba is not importable here)")
        try:
            load_zh_tokenizer("jieba")
            check("--zh-tokenizer jieba fails clearly without jieba", "no error", "ScoreError")
        except ScoreError:
            check("--zh-tokenizer jieba fails clearly without jieba", "ScoreError", "ScoreError")

    # end to end: rows, null for unscorable rows, aggregates
    items = {
        "hotpotqa:a": {"id": "hotpotqa:a", "dataset": "hotpotqa", "tier": "short", "answers": ["Paris"]},
        "hotpotqa:b": {"id": "hotpotqa:b", "dataset": "hotpotqa", "tier": "long", "answers": ["a cat sat"]},
        "qasper:c": {"id": "qasper:c", "dataset": "qasper", "tier": "short", "answers": ["no", "yes"]},
        "multifieldqa_zh:d": {"id": "multifieldqa_zh:d", "dataset": "multifieldqa_zh", "tier": "short",
                              "answers": ["北京"]},
    }
    predictions = [
        (1, {"id": "hotpotqa:a", "arm": "A", "condition": "c1", "response": "Paris", "scorable": True}),
        (2, {"id": "hotpotqa:b", "arm": "A", "condition": "c1", "response": "The cat sat on the mat.",
             "scorable": True}),
        (3, {"id": "qasper:c", "arm": "A", "condition": "c1", "response": "", "scorable": False}),
        (4, {"id": "multifieldqa_zh:d", "arm": "A", "condition": "c1", "response": "北京大学",
             "scorable": True}),
        (5, {"id": "hotpotqa:a", "arm": "B", "condition": "c1", "response": "London", "scorable": True}),
    ]
    rows, aggregates = score_predictions(items, predictions, "char", qa_f1_zh_char_score)
    check("rows: scores in file order", [row["score"] for row in rows], [100.0, 66.67, None, 66.67, 0.0])
    check("rows: metric per dataset", [row["metric"] for row in rows],
          ["qa_f1_score", "qa_f1_score", "qa_f1_score", "qa_f1_zh_score", "qa_f1_score"])
    check("rows: zhTokenizer only on zh rows", [row["zhTokenizer"] for row in rows], [None, None, None, "char", None])
    check("rows: keys", sorted(rows[0].keys()),
          ["arm", "condition", "dataset", "id", "metric", "score", "tier", "zhTokenizer"])
    # hotpotqa arm A: (1 + 2/3) / 2 = 0.8333 -> 83.33; qasper: 1 row, 0 scored -> null
    check("aggregate by dataset", aggregates["byDataset"], [
        {"arm": "A", "condition": "c1", "dataset": "multifieldqa_zh", "n": 1, "scored": 1, "mean": 66.67},
        {"arm": "A", "condition": "c1", "dataset": "qasper", "n": 1, "scored": 0, "mean": None},
        {"arm": "A", "condition": "c1", "dataset": "hotpotqa", "n": 2, "scored": 2, "mean": 83.33},
        {"arm": "B", "condition": "c1", "dataset": "hotpotqa", "n": 1, "scored": 1, "mean": 0.0},
    ])
    # tier short arm A: rows a (1), c (unscorable), d (2/3): n=3, scored=2, mean = 0.8333 -> 83.33
    check("aggregate by tier", aggregates["byTier"], [
        {"arm": "A", "condition": "c1", "tier": "short", "n": 3, "scored": 2, "mean": 83.33},
        {"arm": "A", "condition": "c1", "tier": "long", "n": 1, "scored": 1, "mean": 66.67},
        {"arm": "B", "condition": "c1", "tier": "short", "n": 1, "scored": 1, "mean": 0.0},
    ])
    # overall arm A: (1 + 2/3 + 2/3) / 3 = 0.7778 -> 77.78
    check("aggregate overall", aggregates["overall"], [
        {"arm": "A", "condition": "c1", "n": 4, "scored": 3, "mean": 77.78},
        {"arm": "B", "condition": "c1", "n": 1, "scored": 1, "mean": 0.0},
    ])
    for name, bad_row in (
        ("unknown id is rejected", {"id": "hotpotqa:zzz", "arm": "A", "condition": "c1", "response": "x",
                                    "scorable": True}),
        ("missing scorable is rejected", {"id": "hotpotqa:a", "arm": "A", "condition": "c1", "response": "x"}),
        ("scorable row without response is rejected", {"id": "hotpotqa:a", "arm": "A", "condition": "c1",
                                                       "scorable": True}),
    ):
        try:
            score_predictions(items, [(1, bad_row)], "char", qa_f1_zh_char_score)
            check(name, "no error", "ScoreError")
        except ScoreError:
            check(name, "ScoreError", "ScoreError")
    try:
        score_predictions(items, [predictions[0], predictions[0]], "char", qa_f1_zh_char_score)
        check("repeated (id, arm, condition) is rejected", "no error", "ScoreError")
    except ScoreError:
        check("repeated (id, arm, condition) is rejected", "ScoreError", "ScoreError")

    print("self-test: %s" % ("FAILED (%d)" % len(failures) if failures else "all passed"))
    return 1 if failures else 0


def main(argv=None):
    parser = argparse.ArgumentParser(description="LongBench v1 QA-F1 scorer (compaction eval kit).")
    parser.add_argument("--items", help="longbench-60.jsonl written by prepare_longbench.py materialize")
    parser.add_argument("--pred", help="predictions.jsonl")
    parser.add_argument("--out", help="scored.json to write")
    parser.add_argument("--zh-tokenizer", choices=ZH_TOKENIZERS, default="char",
                        help="Chinese tokenizer for multifieldqa_zh: jieba (upstream) or char (fallback, default)")
    parser.add_argument("--self-test", action="store_true", help="run the built-in hand-checkable cases and exit")
    args = parser.parse_args(argv)
    if args.self_test:
        return self_test()
    if not (args.items and args.pred and args.out):
        parser.error("--items, --pred and --out are required (or use --self-test)")
    try:
        return run_scoring(args)
    except ScoreError as error:
        sys.stderr.write("error: %s\n" % error)
        return 1


if __name__ == "__main__":
    sys.exit(main())
