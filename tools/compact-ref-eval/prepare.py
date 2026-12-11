"""Question list and replay material for evaluation item 06 (compaction references and ledger look-up).

Two subcommands, both deterministic:

  select       picks 20 of item 11's fixed 30 LongMemEval-S questions and writes the frozen manifest
               (manifests/frozen-06-v1.json). Run once; the manifest is committed and later runs only read it.
  materialize  writes, for every listed question, the replay script of its full history
               (`<out>/<questionId>/history.json`), the look-up key that never enters AGH
               (`<out>/<questionId>/key.json`) and `<out>/items.jsonl`; checks every file against the
               sha256 the manifest froze.

Selection rule (`select`). The source list is item 11's fixed 30
(tools/prompt-harness-eval/manifests/frozen-20-21-v1.json, benchmarks.longmemevalWeeklyReuse.questionIds), in
its own order. Stratum = `abstention` for ids ending in `_abs`, else the question type. Each stratum keeps
its first k ids in list order, k = its share of 20 by largest remainder (ties go to the stratum that
appears first). `order` interleaves the strata (first of each, then second of each, ...), so every prefix
of the run order is stratified.

Replay script (`materialize`). Sessions in chronological order (date, then original position). One replay
step = one user message and the assistant messages that follow it:

  * the first user message of a session is prefixed with one header line
    `[Chat session <pos> of <n> | <date>]` and a blank line; when a session opens with an assistant message,
    the header alone is the user message of that step;
  * two consecutive user messages (no reply recorded between them) are joined with a blank line;
  * consecutive assistant messages are joined with a blank line;
  * message text is the dataset's `content`, stripped of surrounding whitespace, otherwise unchanged.

Nothing in `history.json` says where the answer is: the original session ids (`answer_...`), the per-turn
`has_answer` flags and the reference answer are only in `key.json`, which the runner never writes into a
session (it is read by the scorer and the reference checker only).

Usage, from the repository root:

  python3 -I tools/compact-ref-eval/prepare.py select --lme <longmemeval_s_cleaned.json> \
      --fixed30 tools/prompt-harness-eval/manifests/frozen-20-21-v1.json \
      --manifest tools/compact-ref-eval/manifests/frozen-06-v1.json
  python3 -I tools/compact-ref-eval/prepare.py materialize --lme <longmemeval_s_cleaned.json> \
      --manifest tools/compact-ref-eval/manifests/frozen-06-v1.json --out <new material folder>
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from datetime import datetime

TOTAL = 20
DATASET = {
    "repo": "https://github.com/xiaowu0162/LongMemEval",
    "repoCommit": "9e0b455f4ef0e2ab8f2e582289761153549043fc",
    "dataset": "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned",
    "datasetRevision": "98d7416c24c778c2fee6e6f3006e7a073259d48f",
    "file": "longmemeval_s_cleaned.json",
    "url": "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/"
           "98d7416c24c778c2fee6e6f3006e7a073259d48f/longmemeval_s_cleaned.json",
    "sha256": "d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442",
    "bytes": 277383467,
    "license": "MIT",
}


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def canonical(value) -> bytes:
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")


def load_lme(path: str) -> dict:
    with open(path, encoding="utf-8") as f:
        return {q["question_id"]: q for q in json.load(f)}


def lme_date(text: str) -> datetime:
    return datetime.strptime(text[:10] + " " + text[-5:], "%Y/%m/%d %H:%M")


def stratum_of(q: dict) -> str:
    return "abstention" if q["question_id"].endswith("_abs") else q["question_type"]


def pick(fixed30: list[str], lme: dict) -> tuple[dict, list[str]]:
    """The 20 ids by stratum (largest remainder) and the interleaved run order."""
    strata: dict[str, list[str]] = {}
    for qid in fixed30:
        strata.setdefault(stratum_of(lme[qid]), []).append(qid)
    exact = {name: len(ids) * TOTAL / len(fixed30) for name, ids in strata.items()}
    keep = {name: int(share) for name, share in exact.items()}
    names = list(strata)
    by_remainder = sorted(names, key=lambda n: (-(exact[n] - keep[n]), names.index(n)))
    for name in by_remainder[: TOTAL - sum(keep.values())]:
        keep[name] += 1
    chosen = {name: strata[name][: keep[name]] for name in names}
    order: list[str] = []
    for rank in range(max(keep.values())):
        order += [chosen[name][rank] for name in names if rank < len(chosen[name])]
    return chosen, order


def replay_of(q: dict) -> tuple[dict, dict]:
    """The replay script of one question and its key (what must never enter AGH)."""
    n = len(q["haystack_sessions"])
    order = sorted(range(n), key=lambda i: (lme_date(q["haystack_dates"][i]), i))
    sessions = []
    key_sessions = []
    for pos, i in enumerate(order, start=1):
        date = q["haystack_dates"][i]
        header = f"[Chat session {pos} of {n} | {date}]"
        steps: list[dict] = []
        evidence_turns = []
        for turn in q["haystack_sessions"][i]:
            text = turn["content"].strip()
            role = turn["role"]
            if turn.get("has_answer"):
                evidence_turns.append({"step": None, "role": role, "sha256": sha256_bytes(text.encode("utf-8"))})
            if role == "user":
                if steps and not steps[-1]["assistant"]:
                    steps[-1]["user"] += "\n\n" + text
                elif not steps:
                    steps.append({"user": header + "\n\n" + text, "assistant": ""})
                else:
                    steps.append({"user": text, "assistant": ""})
            elif role == "assistant":
                if not steps:
                    steps.append({"user": header, "assistant": text})
                elif steps[-1]["assistant"]:
                    steps[-1]["assistant"] += "\n\n" + text
                else:
                    steps[-1]["assistant"] = text
            else:
                raise SystemExit(f"unknown role {role} in {q['question_id']}")
            if turn.get("has_answer"):
                evidence_turns[-1]["step"] = len(steps)
        sid = q["haystack_session_ids"][i]
        sessions.append({"pos": pos, "date": date, "steps": steps})
        key_sessions.append({
            "pos": pos,
            "originalSessionId": sid,
            "evidence": sid in q["answer_session_ids"],
            "evidenceTurns": evidence_turns,
        })
    history = {
        "questionId": q["question_id"],
        "questionType": q["question_type"],
        "question": q["question"],
        "questionDate": q["question_date"],
        "sessions": sessions,
    }
    key = {
        "questionId": q["question_id"],
        "answer": q["answer"],
        "answerSessionIds": q["answer_session_ids"],
        "sessions": key_sessions,
    }
    return history, key


def stats_of(history: dict) -> dict:
    steps = [s for session in history["sessions"] for s in session["steps"]]
    chars = sum(len(s["user"]) + len(s["assistant"]) for s in steps)
    return {"sessions": len(history["sessions"]), "steps": len(steps), "chars": chars}


def select(args: argparse.Namespace) -> None:
    if sha256_file(args.lme) != DATASET["sha256"]:
        sys.exit("the LongMemEval file does not match the pinned sha256")
    lme = load_lme(args.lme)
    with open(args.fixed30, encoding="utf-8") as f:
        reuse = json.load(f)["benchmarks"]["longmemevalWeeklyReuse"]
    fixed30 = reuse["questionIds"]
    if reuse["datasetSha256"] != DATASET["sha256"]:
        sys.exit("item 11's list was frozen against another dataset file")
    chosen, order = pick(fixed30, lme)
    items = []
    for qid in order:
        history, key = replay_of(lme[qid])
        items.append({
            "questionId": qid,
            "stratum": stratum_of(lme[qid]),
            "questionType": lme[qid]["question_type"],
            "abstention": qid.endswith("_abs"),
            **stats_of(history),
            "evidenceSessions": [s["pos"] for s in key["sessions"] if s["evidence"]],
            "historySha256": sha256_bytes(canonical(history)),
            "keySha256": sha256_bytes(canonical(key)),
        })
    manifest = {
        "manifestVersion": "frozen-06-v1",
        "item": "06 context: compaction references and ledger look-up",
        "longmemeval": DATASET,
        "item11Fixed30": {
            "path": "tools/prompt-harness-eval/manifests/frozen-20-21-v1.json",
            "field": "benchmarks.longmemevalWeeklyReuse.questionIds",
            "fixedIdsSha256": reuse["fixedIdsSha256"],
            "questionIds": fixed30,
        },
        "selection": {
            "rule": "stratum = abstention for *_abs ids, else question type; each stratum keeps its first k ids "
                    "in item 11's list order, k = share of 20 by largest remainder (ties: stratum that appears "
                    "first); run order interleaves the strata",
            "strata": chosen,
            "order": order,
        },
        "replay": {
            "header": "[Chat session <pos> of <n> | <date>]",
            "rule": "sessions by date then original position; one step = one user message and the assistant "
                    "messages after it; first user message of a session carries the header line; a session "
                    "that opens with an assistant message gets the header alone as its user message; "
                    "consecutive same-role messages are joined with a blank line; content stripped only",
        },
        "judge": "LongMemEval src/evaluation/evaluate_qa.py get_anscheck_prompt (official prompt), "
                 "temperature 0, max_tokens 10; judge model deviates, see README",
        "items": items,
    }
    os.makedirs(os.path.dirname(args.manifest), exist_ok=True)
    with open(args.manifest, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2, ensure_ascii=False)
        f.write("\n")
    print(f"{len(items)} questions -> {args.manifest}")
    for name, ids in chosen.items():
        print(f"  {name}: {', '.join(ids)}")


def materialize(args: argparse.Namespace) -> None:
    with open(args.manifest, encoding="utf-8") as f:
        manifest = json.load(f)
    if os.path.exists(args.out):
        sys.exit(f"{args.out} already exists; materialize into a new folder")
    if sha256_file(args.lme) != manifest["longmemeval"]["sha256"]:
        sys.exit("the LongMemEval file does not match the manifest sha256")
    lme = load_lme(args.lme)
    os.makedirs(args.out)
    lines = []
    for entry in manifest["items"]:
        qid = entry["questionId"]
        history, key = replay_of(lme[qid])
        h, k = canonical(history), canonical(key)
        if sha256_bytes(h) != entry["historySha256"] or sha256_bytes(k) != entry["keySha256"]:
            sys.exit(f"{qid}: the material does not match the frozen manifest")
        dest = os.path.join(args.out, qid)
        os.makedirs(dest)
        with open(os.path.join(dest, "history.json"), "wb") as f:
            f.write(h)
        with open(os.path.join(dest, "key.json"), "wb") as f:
            f.write(k)
        lines.append({
            "id": qid, "stratum": entry["stratum"], "questionType": entry["questionType"],
            "abstention": entry["abstention"], "question": history["question"],
            "questionDate": history["questionDate"], "steps": entry["steps"], "chars": entry["chars"],
        })
    with open(os.path.join(args.out, "items.jsonl"), "w", encoding="utf-8") as f:
        for line in lines:
            f.write(json.dumps(line, ensure_ascii=False) + "\n")
    print(f"{len(lines)} questions materialized, every file matches the manifest")


def main() -> None:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("select")
    p.add_argument("--lme", required=True)
    p.add_argument("--fixed30", required=True)
    p.add_argument("--manifest", required=True)
    p = sub.add_parser("materialize")
    p.add_argument("--lme", required=True)
    p.add_argument("--manifest", required=True)
    p.add_argument("--out", required=True)
    args = parser.parse_args()
    if args.cmd == "select":
        select(args)
    else:
        materialize(args)


if __name__ == "__main__":
    main()
