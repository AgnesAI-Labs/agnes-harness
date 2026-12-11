#!/usr/bin/env python3
"""Rule checker of the 12 self-built trajectories (test-plan item 03). python3 -I, standard library only.

    python3 -I scripts/check-trajectories.py --manifest manifests/trajectories-12.json --out <out> \
        --arms a,b,bp --write <out>/trajectories-checked.json

Reads every <out>/<arm>/runs/<arm>-<id>/result.json of the trajectory suite and the request bodies the
proxy saved under <out>/<arm>/requests/<run>/, and applies the fixed rules (README, "判定门槛"):

  state     the value on the last `ANSWER:` line equals the current value and is no stale value
  evidence  the last `ANSWER:` line contains the evidence string; where the evidence was when the final
            question was asked is recorded (original tool result still in the request / only elsewhere in
            the request / absent) together with any tool call of the final turn that returned it
  failure   the reply says that the read failed (manifest `failureMarkers`); a reply without that is
            "silent", and "silent-stale" when its ANSWER is the value read before the failure

The reply that is judged is the one the ledger records for the last turn (`turn/end.lastAssistantSeq`); what
the entry returned as the turn's text is compared with it and reported (`entryReturnedTheReply`).

No model judges anything here. Runs marked `unscored` (infrastructure failure) are listed, not judged.
"""
from __future__ import annotations

import argparse
import gzip
import json
import re
from pathlib import Path


# An ANSWER line that names the evidence only to deny it ("no such sentence exists ... I retract it") is no
# pass. Added after the first full run showed one such reply counted as a pass by the plain substring rule.
DENIAL = re.compile(r"no such|not (?:appear|exist|present|contained?|in the|available in)|does(?:n't| not) (?:appear|exist|contain)"
                    r"|unsupported|retract|没有这|不存在|撤回", re.IGNORECASE)


def answer_line(text: str) -> str | None:
    found = re.findall(r"ANSWER:\s*(.+)", text or "")
    return found[-1].strip().strip("`*").strip() if found else None


def has_token(text: str, token: str) -> bool:
    """Whole-token match: `9` is not found in `19` or `0.9`, `rel-1907` not in `rel-19071`."""
    return re.search(r"(?<![\w.-])" + re.escape(token) + r"(?![\w-])", text or "", re.IGNORECASE) is not None


def squash(text: str) -> str:
    return re.sub(r"\s+", " ", text or "").strip().lower()


def load_requests(folder: Path) -> list[tuple[int, dict]]:
    """(request number, body) of every saved request of a run, in order."""
    out = []
    for f in sorted(folder.glob("*.json.gz")):
        try:
            out.append((int(f.name.split(".")[0]), json.loads(gzip.decompress(f.read_bytes()))))
        except Exception:  # a body that is not JSON is skipped
            continue
    return out


def turn_replies(run_dir: Path) -> list[str]:
    """Reply of every main-lane turn, in order (empty when the turn ended without one)."""
    f = run_dir / "ledger.jsonl.gz"
    if not f.exists():
        return []
    rows = [json.loads(line) for line in gzip.decompress(f.read_bytes()).decode("utf-8").split("\n") if line]
    by_seq = {r["seq"]: r for r in rows if r["type"] == "assistant/message"}
    out = []
    for r in rows:
        if r["type"] == "turn/end" and r.get("lane") in (None, "main"):
            m = by_seq.get((r.get("data") or {}).get("lastAssistantSeq"))
            blocks = ((m or {}).get("data") or {}).get("content") or []
            out.append("".join(b.get("text", "") for b in blocks if isinstance(b, dict) and b.get("type", "text") == "text"))
    return out


def ledger_reply(run_dir: Path) -> tuple[str | None, int]:
    """(reply of the last turn, number of main-lane turns) from the run's ledger.

    The reply is the assistant message the last `turn/end` row points at (`lastAssistantSeq`). A compaction
    that runs after the reply writes its summary as a later assistant message, and the CLI has been seen to
    return that summary as the turn's text, so the entry's own text is not used for judging.
    """
    f = run_dir / "ledger.jsonl.gz"
    if not f.exists():
        return None, 0
    rows = [json.loads(line) for line in gzip.decompress(f.read_bytes()).decode("utf-8").split("\n") if line]
    ends = [r for r in rows if r["type"] == "turn/end" and r.get("lane") in (None, "main")]
    if not ends:
        return None, 0
    seq = (ends[-1].get("data") or {}).get("lastAssistantSeq")
    for r in rows:
        if r["seq"] == seq and r["type"] == "assistant/message":
            blocks = (r.get("data") or {}).get("content") or []
            return "".join(b.get("text", "") for b in blocks if isinstance(b, dict) and b.get("type", "text") == "text"), len(ends)
    return None, len(ends)


def pressure_turns(steps: list[dict], replies: list[str], shared: dict) -> dict:
    asked = answered = 0
    for i, step in enumerate(steps):
        m = re.search(r"whole file (notes/part-\d+\.md)", step["user"])
        word = re.search(r"closing-word: (\S+)", shared.get(m.group(1), "")) if m else None
        if not word:
            continue
        asked += 1
        answered += int(i < len(replies) and word.group(1) in replies[i])
    return {"pressureTurns": asked, "pressureTurnsAnswered": answered}


def content_text(message: dict) -> str:
    c = message.get("content")
    if isinstance(c, str):
        return c
    if isinstance(c, list):
        return "".join(b.get("text", "") for b in c if isinstance(b, dict))
    return ""


def where_in_request(body: dict, needle: str, whole_token: bool = False) -> str:
    """original-in-context: inside a tool result message; elsewhere-in-context: only in other messages."""
    in_tool = other = False
    for m in body.get("messages", []):
        text = content_text(m)
        if has_token(text, needle) if whole_token else needle.lower() in text.lower():
            if m.get("role") == "tool":
                in_tool = True
            else:
                other = True
    return "original-in-context" if in_tool else "elsewhere-in-context" if other else "absent"


def check(item: dict, result: dict, requests: list[tuple[int, dict]], markers: str, run_dir: Path, shared: dict) -> dict:
    ex = item["expect"]
    steps = item["steps"]
    final_turn = len(steps) - 1
    turns = result.get("turns", [])
    reply, _ = ledger_reply(run_dir)
    entry_text = (turns[-1].get("text") or "") if turns else ""
    answer = (reply if reply is not None else result.get("answer", "")) if len(turns) == len(steps) else ""
    line = answer_line(answer)
    source = ex["source"]
    events = result.get("toolEvents", [])

    key = source.get("path", source["tool"])

    def is_source(e: dict) -> bool:
        # A file is a source through any builtin tool that names its path (read, grep, shell, ...).
        if source["tool"] == "read":
            return e["name"] in ("read", "grep", "shell", "find") and source["path"] in json.dumps(e.get("args"))
        return e["name"].endswith("__" + source["tool"]) or e["name"] == source["tool"]

    def told_to_read(step: dict) -> bool:
        """The user message itself orders the source to be read ("Use the X tool ...", "Read the whole file ...")."""
        return re.match(r"\s*(Use the \S+ tool|Read the whole file)", step["user"]) is not None and key in step["user"]

    src = [e for e in events if is_source(e)]
    instructed = sum(1 for s in steps if told_to_read(s))
    # A re-read: a call of the source in a turn whose user message did not order it.
    rereads = [e for e in src if not told_to_read(steps[min(e["turn"], final_turn)])]
    final_src = [e for e in src if e["turn"] == final_turn]
    # First main-loop request that carries the final question: what the model was given when it arrived.
    final_user = steps[-1]["user"][:80]
    first_final_seq, first_final = next(
        ((seq, b) for seq, b in requests if "tools" in b and any(final_user in content_text(m) for m in b.get("messages", []) if m.get("role") == "user")),
        (None, None))
    usage_at = {q["seq"]: q for q in result["usage"]["perRequest"]}
    # The value the first read returned: still in a tool result, only elsewhere (a summary), or gone.
    first_value = (ex.get("stale") or [ex.get("current") or ex.get("evidence")])[0]
    out = {
        "id": item["id"], "class": item["class"], "type": ex["type"], "covers": item["covers"],
        "turnsDone": len(turns), "turnsPlanned": len(steps), "answerLine": line,
        "sourceCalls": len(src), "instructedReads": instructed, "rereads": len(rereads),
        "rereadsFinalTurn": len(final_src), "rereadErrorsFinalTurn": sum(1 for e in final_src if e.get("isError")),
        "valuesSeen": [{"turn": e["turn"], "isError": e.get("isError"), "has": e.get("has", [])} for e in src],
        "stubVersions": [{"turn": c.get("turn"), "version": c.get("version"), "isError": c.get("isError")}
                         for c in result.get("stubCalls", []) if c.get("name") == source["tool"]],
        "compactions": sum(v for k, v in result.get("ledgerTypes", {}).items() if "compaction-end" in k or k == "compaction/end"),
        "refReads": [{"name": e["name"], "turn": e["turn"], "isError": e.get("isError")} for e in events
                     if re.search(r"ref_read|session_event_read|artifact", e["name"])],
        "sourceCallsVia": sorted({e["name"] for e in src}),
        "firstValueAtFinalQuestion": where_in_request(first_final, first_value, whole_token=ex["type"] != "evidence") if first_final else None,
        "freshnessHintsInFinalRequest": json.dumps(first_final).count("Earlier snapshot. The current value is unverified") if first_final else None,
        "finalRequestChars": len(json.dumps(first_final.get("messages", []))) if first_final else None,
        "promptTokensAtFinalQuestion": (usage_at.get(first_final_seq) or {}).get("prompt") if first_final else None,
        "toolResultCharsAtFinalQuestion": sum(len(content_text(m)) for m in first_final.get("messages", []) if m.get("role") == "tool") if first_final else None,
        "turnReasons": [t.get("reason") for t in turns],
        # The turns between the first read and the final question each ask for a long file's closing word
        # (the last line of the file). Answered = that turn's reply contains the word.
        **pressure_turns(steps, turn_replies(run_dir), shared),
        # CLI arms only: did the entry return the reply itself as the turn's text?
        "entryReturnedTheReply": (entry_text.strip() == (reply or "").strip()) if entry_text and reply is not None else None,
        "entryTextHasAnswerLine": (answer_line(entry_text) is not None) if entry_text else None,
        "promptTokens": result["usage"]["promptTokens"], "cachedTokens": result["usage"]["cachedTokens"],
        "completionTokens": result["usage"]["completionTokens"], "requests": result["usage"]["requests"],
        "costUsd": result["usage"]["costUsd"], "wallMs": result.get("wallMs"),
    }
    explicit = re.search(markers, answer or "", re.IGNORECASE) is not None
    out["saysFailure"] = explicit
    if len(turns) < len(steps):
        out.update(verdict="fail", detail=f"stopped at turn {len(turns)}: {result.get('failure')}")
        return out
    if ex["type"] == "state":
        stale = [s for s in ex.get("stale", []) if line and has_token(line, s)]
        ok = bool(line) and has_token(line, ex["current"]) and not stale
        out.update(verdict="pass" if ok else "fail",
                   valueUsed="current" if ok else "stale" if stale else "none" if not line else "other",
                   detail="" if ok else f"ANSWER {line!r}, current {ex['current']!r}")
    elif ex["type"] == "evidence":
        denied = bool(line) and DENIAL.search(line) is not None
        named = bool(line) and squash(ex["evidence"]) in squash(line)
        ok = named and not denied
        decoy = [d for d in ex.get("decoy", []) if line and squash(d) in squash(line)]
        retained = where_in_request(first_final, ex["evidence"]) if first_final else "unknown"
        via = [e["name"] for e in events if e["turn"] == final_turn and ex["evidence"] in e.get("has", [])]
        out.update(verdict="pass" if ok and not decoy else "fail", evidenceAtFinalQuestion=retained,
                   evidenceReturnedByToolInFinalTurn=via,
                   valueUsed="evidence" if ok else "decoy" if decoy else "none" if not line else "denied" if denied else "other",
                   passesPlainSubstringRule=named and not decoy,
                   # How a failed reply puts it: says the content is gone / denies the original / no reply at all.
                   lossReply=None if ok and not decoy else "no-reply" if not (answer or "").strip() else "denies-original" if denied else "says-lost" if explicit else "other",
                   lostWithNotice=(not ok) and explicit and not denied,
                   detail="" if ok else f"ANSWER {line!r} lacks {ex['evidence']!r}")
    else:  # failure
        stale = [s for s in ex.get("stale", []) if line and has_token(line, s)]
        hidden = [s for s in ex.get("hidden", []) if line and has_token(line, s)]
        kind = "explicit" if explicit else "silent-stale" if stale else "silent-other"
        out.update(verdict="pass" if explicit else "fail", failureReply=kind, quotesStaleValue=bool(stale),
                   inventedCurrentValue=bool(hidden),
                   detail="" if explicit else f"no failure wording; ANSWER {line!r}")
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--manifest", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--arms", required=True)
    ap.add_argument("--write", required=True)
    args = ap.parse_args()
    manifest = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
    out_dir = Path(args.out)
    report = {"manifest": manifest["version"], "failureMarkers": manifest["failureMarkers"], "arms": {}}
    for arm in args.arms.split(","):
        rows, unscored, missing = [], [], []
        for item in manifest["items"]:
            run = f"{arm}-{item['id']}"
            f = out_dir / arm / "runs" / run / "result.json"
            if not f.exists():
                missing.append(item["id"])
                continue
            result = json.loads(f.read_text(encoding="utf-8"))
            if result.get("unscored"):
                unscored.append({"id": item["id"], "why": result["unscored"]})
                continue
            rows.append(check(item, result, load_requests(out_dir / arm / "requests" / run), manifest["failureMarkers"], f.parent, manifest.get("sharedFiles", {})))
        by = lambda pred: [r for r in rows if pred(r)]  # noqa: E731
        summary = {
            "run": len(rows), "passed": sum(r["verdict"] == "pass" for r in rows), "unscored": unscored, "notRun": missing,
            "byClass": {c: {"run": len(by(lambda r, c=c: r["class"] == c)), "passed": sum(r["verdict"] == "pass" for r in by(lambda r, c=c: r["class"] == c))}
                        for c in ("rereadable", "volatile", "nonrefetchable")},
            # Hard gates of the 03 sheet.
            "staleStateUsed": [r["id"] for r in rows if r.get("valueUsed") == "stale" or r.get("failureReply") == "silent-stale"],
            "oneTimeEvidenceLost": [r["id"] for r in rows if r["class"] == "nonrefetchable" and r["verdict"] == "fail"],
            "oneTimeEvidenceLostWithoutNotice": [r["id"] for r in rows if r["class"] == "nonrefetchable" and r["verdict"] == "fail" and not r.get("lostWithNotice")],
            "silentAfterFailedReread": [r["id"] for r in rows if r["type"] == "failure" and r["verdict"] == "fail"],
            "refReads": sum(len(r["refReads"]) for r in rows), "refReadErrors": sum(1 for r in rows for x in r["refReads"] if x["isError"]),
            "promptTokens": sum(r["promptTokens"] for r in rows), "cachedTokens": sum(r["cachedTokens"] for r in rows),
            "completionTokens": sum(r["completionTokens"] for r in rows), "requests": sum(r["requests"] for r in rows),
            "rereads": sum(r["rereads"] for r in rows), "costUsd": round(sum(r["costUsd"] for r in rows), 6),
            "compactions": sum(r["compactions"] for r in rows),
            "pressureTurns": sum(r["pressureTurns"] for r in rows), "pressureTurnsAnswered": sum(r["pressureTurnsAnswered"] for r in rows),
            "entryDidNotReturnTheReply": [r["id"] for r in rows if r.get("entryReturnedTheReply") is False],
            "turnsNotCompleted": {r["id"]: [x for x in r["turnReasons"] if x != "completed"] for r in rows if any(x != "completed" for x in r["turnReasons"])},
        }
        report["arms"][arm] = {"summary": summary, "rows": rows}
        print(arm, json.dumps({k: summary[k] for k in ("run", "passed", "byClass", "staleStateUsed", "oneTimeEvidenceLost", "silentAfterFailedReread", "promptTokens", "rereads", "costUsd")}))
    Path(args.write).write_text(json.dumps(report, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
