"""Scores and summarises one run output folder of evaluation item #24.

MemoryAgentBench Conflict_Resolution is scored with the benchmark's own functions (normalize_answer,
substring_exact_match_score, drqa_metric_max_over_ground_truths, parse_output and default_post_process from
MemoryAgentBench utils/eval_other_utils.py at commit 538026089d1a8a8eff05121d0db89b388f360eba, copied below;
MIT, Copyright (c) 2026 Yuanzhe Hu). Two numbers are kept:
  - `sem_answer_line`: substring exact match on the parsed `Answer:` line only (the primary number; the
    official setup caps generation at 10 tokens, so its whole output is the answer line);
  - `sem_official`: default_post_process as written, the max over the whole reply and the parsed line (lenient
    for a long agent reply that names both the old and the new value).
LongMemEval is scored by judge.ts (official judge prompt); this file reads its labels.

Usage: python -I tools/knowledge-eval/score.py --material <material> --out <run output> --write <results.jsonl>
       [--summary <summary.json>] [--prices '{"input":0.27,"cacheRead":0.07,"output":1.10,"cacheWrite":0}']
"""

from __future__ import annotations

import argparse
import json
import os
import re
import string
from collections import defaultdict

# ---------------------------------------------------------------- MemoryAgentBench (verbatim logic)


def normalize_answer(answer_text):
    text = answer_text.lower()
    text = "".join(char for char in text if char not in string.punctuation)
    text = re.sub(r"\b(a|an|the)\b", " ", text)
    text = " ".join(text.split())
    return text


def substring_exact_match_score(prediction, ground_truth):
    return normalize_answer(ground_truth) in normalize_answer(prediction)


def drqa_metric_max_over_ground_truths(metric_function, prediction, ground_truths):
    if isinstance(ground_truths, str):
        ground_truth_list = [ground_truths]
    elif ground_truths and isinstance(ground_truths[0], list):
        ground_truth_list = [gt for gt_sublist in ground_truths for gt in gt_sublist]
    else:
        ground_truth_list = ground_truths
    return max(metric_function(prediction, gt) for gt in ground_truth_list)


def parse_output(output_text, answer_prefix="Answer:"):
    extraction_patterns = [
        re.compile(f"(?:{answer_prefix})(.*)(?:\n|$)", flags=re.IGNORECASE),
        re.compile(r"(?:^)(.*)(?:\n|$)"),
    ]
    for pattern in extraction_patterns:
        match = pattern.search(output_text)
        if match:
            extracted_text = match[1].strip()
            clean_answer = re.sub(f"^{re.escape(answer_prefix)}", "", extracted_text, flags=re.IGNORECASE).strip()
            return clean_answer
    return None


def last_answer_line(output_text):
    """The last `Answer:` line of the reply (an agent may restate it); parse_output on that line."""
    lines = [line for line in output_text.splitlines() if re.search(r"answer:", line, re.IGNORECASE)]
    return parse_output(lines[-1]) if lines else None


def score_mab(reply: str, answers) -> dict:
    parsed = last_answer_line(reply)
    sem_line = bool(parsed) and drqa_metric_max_over_ground_truths(substring_exact_match_score, parsed, answers)
    sem_full = drqa_metric_max_over_ground_truths(substring_exact_match_score, reply, answers)
    official_parsed = parse_output(reply)
    sem_official = sem_full or (
        official_parsed is not None
        and drqa_metric_max_over_ground_truths(substring_exact_match_score, official_parsed, answers)
    )
    return {"parsed": parsed, "sem_answer_line": bool(sem_line), "sem_official": bool(sem_official)}


# ---------------------------------------------------------------- run folder


def read_jsonl(path):
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def unscored_reason(r):
    if r.get("infraFailed"):
        return f"infra: {r['infraFailed']['reason']}"
    if r.get("timedOut"):
        return "timeout"
    if r.get("blocked"):
        return "blocked: " + ",".join(r["blocked"])
    if r.get("error") is not None and r.get("endReason") != "completed":
        return "host error: " + r["error"][:200]
    return None


def evidence_reads(transcript, key):
    """Which evidence session files (LongMemEval) the agent's tool calls named, by file name."""
    names = [os.path.basename(path) for path, info in key["files"].items() if info["evidence"]]
    blob = json.dumps([c.get("args") for c in transcript.get("calls", [])], ensure_ascii=False)
    return {"evidenceFiles": names, "named": [n for n in names if n in blob]}


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--material", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--write", required=True)
    p.add_argument("--summary")
    p.add_argument("--prices", default='{"input":0.27,"cacheRead":0.07,"output":1.10,"cacheWrite":0}')
    a = p.parse_args()
    prices = json.loads(a.prices)
    items = {i["id"]: i for i in read_jsonl(os.path.join(a.material, "items.jsonl"))}
    labels = {(j["runId"], j["proxyId"]): j for j in read_jsonl(os.path.join(a.out, "judge-longmemeval.jsonl"))}
    rows = []
    for name in sorted(os.listdir(a.out)):
        rf = os.path.join(a.out, name, "result.json")
        if not os.path.exists(rf):
            continue
        with open(rf, encoding="utf-8") as f:
            r = json.load(f)
        item = items[r["itemId"]]
        tf = os.path.join(a.out, name, "transcript.json" if "~a" not in r["proxyId"] else f"transcript~a{r['proxyId'].split('~a')[1]}.json")
        transcript = json.load(open(tf, encoding="utf-8")) if os.path.exists(tf) else {}
        u = r["usage"]
        cost = (u["input"] * prices["input"] + u["output"] * prices["output"] + u["cacheRead"] * prices["cacheRead"]
                + u["cacheWrite"] * prices.get("cacheWrite", 0)) / 1e6
        row = {
            "runId": r["runId"], "arm": r["arm"], "rep": r["rep"], "itemId": r["itemId"], "benchmark": r["benchmark"],
            "stratum": r["stratum"], "question": item["question"], "reference": item["answer"],
            "answer": r["answer"], "endReason": r["endReason"], "capped": r.get("capped", False),
            "redone": "~a" in r["proxyId"], "unscored": unscored_reason(r), "toolCalls": r["toolCalls"],
            "toolNames": r["toolNames"], "compactions": r["compactions"], "seconds": round(r["ms"] / 1000),
            "requests": u["requests"], "tokens": {k: u[k] for k in ("input", "cacheRead", "output", "cacheWrite")},
            "costUsd": round(cost, 5),
        }
        if r["benchmark"] == "longmemeval":
            row["questionType"] = item.get("questionType")
            row["abstention"] = item.get("abstention", False)
            row["inItem11Fixed30"] = item.get("inItem11Fixed30", False)
            key_file = os.path.join(a.material, item["material"], "key.json")
            if os.path.exists(key_file):
                row["evidence"] = evidence_reads(transcript, json.load(open(key_file, encoding="utf-8")))
            j = labels.get((r["runId"], r["proxyId"]))
            row["correct"] = None if row["unscored"] or j is None else bool(j["label"])
            row["judgeRaw"] = j["raw"] if j else None
        else:
            s = score_mab(r["answer"], item["answer"])
            row.update({"parsedAnswer": s["parsed"], "semOfficial": s["sem_official"]})
            row["correct"] = None if row["unscored"] else s["sem_answer_line"]
            if row["unscored"]:
                row["semOfficial"] = None
        rows.append(row)
    with open(a.write, "w", encoding="utf-8") as f:
        for row in rows:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")

    groups = defaultdict(list)
    for row in rows:
        groups[(row["benchmark"], row["stratum"])].append(row)
        groups[(row["benchmark"], "ALL")].append(row)
        if row["benchmark"] == "longmemeval":
            groups[("longmemeval", "abstention (all)" if row["abstention"] else "knowledge-update (not abstention)")].append(row)
            if row["inItem11Fixed30"]:
                groups[("longmemeval", "overlap with #11 fixed 30")].append(row)
    summary = {}
    for (bench, stratum), rs in sorted(groups.items()):
        scored = [r for r in rs if r["correct"] is not None]
        entry = {
            "n": len(rs), "scored": len(scored), "correct": sum(1 for r in scored if r["correct"]),
            "unscored": len(rs) - len(scored),
            "accuracy": round(sum(1 for r in scored if r["correct"]) / len(scored), 4) if scored else None,
            "costUsd": round(sum(r["costUsd"] for r in rs), 4),
        }
        if bench == "memoryagentbench":
            entry["semOfficialCorrect"] = sum(1 for r in scored if r.get("semOfficial"))
        summary[f"{bench}/{stratum}"] = entry
    summary["total"] = {
        "runs": len(rows), "costUsd": round(sum(r["costUsd"] for r in rows), 4),
        "requests": sum(r["requests"] for r in rows),
        "redone": sum(1 for r in rows if r["redone"]), "unscored": sum(1 for r in rows if r["unscored"]),
    }
    text = json.dumps(summary, indent=2, ensure_ascii=False)
    if a.summary:
        with open(a.summary, "w", encoding="utf-8") as f:
            f.write(text + "\n")
    print(text)


if __name__ == "__main__":
    main()
