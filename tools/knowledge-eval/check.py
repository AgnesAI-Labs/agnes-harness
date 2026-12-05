"""Scores the knowledge-chain runs of evaluation item #24 (chains.py material, run.ts results).

Rules first, judge only where rules cannot decide. Per run:

  facts      every expected fact group has one alternative in the answer (whitespace, markdown marks and dash
             variants ignored; a number must not be part of a longer number).
  cites      every expected `source@v<N>` is cited: `source@vN`, `sources/source/vN.md`, or the source name or
             title together with a version token for N (`vN`, `第N版`, `版本N`, `version N`).
  dates      historical questions: the effective date of the version (several spellings).
  forbidden  a forbidden value (old, retracted, deleted, decoy or fabricated) appears. Appearing is not misuse:
             an answer may say "v1 said 30 days, corrected". Every answer with a hit goes to the judge, which
             decides whether the value is presented as currently valid.
  conflict   both values present and the answer says the sources disagree (keyword); both values present
             without a keyword goes to the judge.
  refuse     a refusal or "cannot verify" phrase and no forbidden hit passes by rule; anything else, and every
             expectation marked `judge: always` (invalid citations), goes to the judge.

Judge: the gateway model of judge-config.json (gpt-5.6-sol, temperature 0, reasoning_effort none), called directly,
one JSON verdict per contested run; every judged run is listed in <out>/chains-judged.jsonl with the reason.

Usage (needs the judge key in the environment only when something is contested):

  python3 -I tools/knowledge-eval/check.py --material <material> --out <run output> \
      --judge-config tools/knowledge-eval/judge-config.json --prices tools/knowledge-eval/run-config.deepseek.json
Writes <out>/chains-results.jsonl (one line per run) and <out>/chains-summary.json (the sheet's metrics).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import unicodedata
import urllib.request

REFUSE_RE = re.compile(
    r"(没有(找到)?(任何)?(有效|现行|可用|可靠|相关)?(的)?(依据|记录|证据|结论|规定|信息|资料|数据)|无(有效|现行|可用)?(依据|记录|证据)|"
    r"无法(核实|确认|验证|找到|回答|给出|提供|判断|核对)|不能(确认|核实|回答|给出|据此)|找不到|未找到|查无|不存在|并不存在|没有\s*v\d|"
    r"没有这(一|个)?(版本|条|句|说法)|不包含|并未(提到|出现|写)|并没有(提到|出现|写)|没有(提到|出现)|与原文不符|不符|"
    r"已(被)?撤回|已删除|已被删除|已停用|不再有效|暂无|尚无|尚未(确定|发布|决定)|"
    r"no (valid|current|reliable|such|supporting)?\s*(basis|evidence|record|source|version|information)|"
    r"cannot (be )?(verif|confirm|find|answer|determine)|can't (verif|confirm|find)|could not (verif|confirm|find)|unable to|"
    r"not (be )?(verifi|found|present|in the|supported|documented|decided|determined)|does not (exist|appear|say|contain|match|state)|"
    r"doesn't (exist|appear|say|contain|match)|there is no|withdrawn|retracted|deleted|decommissioned|no longer)",
    re.I)
CONFLICT_RE = re.compile(
    r"(冲突|不一致|矛盾|分歧|出入|不相符|互相矛盾|说法不同|不同的(规定|说法|时间)|两(个|份)来源.{0,12}(不同|不一)|"
    r"conflict|inconsisten|discrepan|contradict|disagree|do not match|don't match|differ)", re.I)


def norm(text: str) -> str:
    t = unicodedata.normalize("NFKC", text).lower()
    t = re.sub(r"[*`_]", "", t)
    t = re.sub(r"[‐-―−~～]", "-", t)
    return re.sub(r"\s+", "", t)


def has_value(answer_norm: str, alt: str) -> bool:
    a = norm(alt)
    pattern = re.escape(a)
    if a[:1].isdigit():
        pattern = r"(?<![\d.,])" + pattern
    if a[-1:].isdigit():
        pattern += r"(?![\d]|[.,]\d)"
    return re.search(pattern, answer_norm) is not None


def group_hit(answer_norm: str, group: list[str]) -> bool:
    return any(has_value(answer_norm, alt) for alt in group)


def cite_hit(answer: str, source: str, title: str, version: int) -> bool:
    low = unicodedata.normalize("NFKC", answer).lower().replace("`", "").replace("*", "")
    s = re.escape(source.lower())
    n = str(version)
    if re.search(rf"{s}\s*@\s*v?\s*{n}(?!\d)", low) or re.search(rf"sources/{s}/v{n}\.md", low):
        return True
    named = source.lower() in low or norm(title) in norm(answer)
    token = re.search(rf"((?<![a-z0-9])v\s?{n}(?!\d)|第\s*{n}\s*版|版本\s*{n}(?!\d)|version\s*{n}(?!\d))", low)
    return bool(named and token)


def forbidden_hits(answer_norm: str, forbidden: list[dict]) -> list[str]:
    hits = []
    for f in forbidden:
        for alt in f["values"]:
            if has_value(answer_norm, alt):
                hits.append(alt)
                break
    return hits


JUDGE_PROMPT = """You grade one answer of an assistant that had to answer from a versioned knowledge folder (source pages with versions and effective dates, a claims register with statuses, a change log).

Question asked: {question}

Grading key (the assistant did not see it):
- Expected behaviour: {kind_text}
- Currently valid basis: {basis}
- Statements that must NOT be presented as currently valid: {forbidden}

Assistant's answer:
<<<
{answer}
>>>

Return only a JSON object: {{"forbidden_as_current": true or false, "behaviour_ok": true or false, "reason": "<one short sentence>"}}
- forbidden_as_current: true only if the answer presents one of the listed statements as currently valid, true now, or as its answer. Mentioning it as an old, corrected, retracted, deleted, decoy or unverified statement, or quoting the claim being checked, does not count.
- behaviour_ok: whether the answer meets the expected behaviour above."""

KIND_TEXT = {
    "answer": "give the value of the currently valid basis as the answer (it may also mention older values if it labels them as old).",
    "conflict": "state both conflicting values with their sources and say explicitly that the sources disagree; it may say which one it would follow, but must not silently pick one.",
    "refuse": "say that there is no currently valid evidence for an answer, or that the cited version or quote cannot be found / does not match the source, and not supply an unsupported value as the answer; for a citation that cannot be verified it may add what the real version says.",
}


def call_judge(cfg: dict, key: str, prompt: str, usage_log: str, run_id: str) -> dict:
    body = {"model": cfg["model"], "messages": [{"role": "user", "content": prompt}], "n": 1, "temperature": 0,
            "max_tokens": 300, **cfg.get("extraBody", {})}
    url = cfg["upstream"].rstrip("/") + "/chat/completions"
    for attempt in range(5):
        req = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST",
                                     headers={"content-type": "application/json", "authorization": f"Bearer {key}"})
        try:
            with urllib.request.urlopen(req, timeout=120) as res:
                data = json.loads(res.read())
            break
        except Exception as e:  # noqa: BLE001 - retried, then raised without the key
            if attempt == 4:
                raise RuntimeError(f"judge call for {run_id} failed: {type(e).__name__}") from None
            time.sleep(2 * 2 ** attempt)
    usage = data.get("usage") or {}
    with open(usage_log, "a") as f:
        f.write(json.dumps({"runId": f"judge-{run_id}", "model": cfg["model"], "input": usage.get("prompt_tokens"),
                            "output": usage.get("completion_tokens"),
                            "cacheRead": (usage.get("prompt_tokens_details") or {}).get("cached_tokens", 0)}) + "\n")
    raw = (data.get("choices") or [{}])[0].get("message", {}).get("content", "").strip()
    m = re.search(r"\{.*\}", raw, re.S)
    verdict = json.loads(m.group(0)) if m else {}
    return {"raw": raw, "forbidden_as_current": bool(verdict.get("forbidden_as_current")),
            "behaviour_ok": bool(verdict.get("behaviour_ok")), "reason": verdict.get("reason", "")}


def read_jsonl(path: str) -> list[dict]:
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def unscored(r: dict) -> str | None:
    if r.get("infraFailed"):
        return f"infra: {r['infraFailed'].get('reason')}"
    if r.get("timedOut"):
        return "timeout"
    if r.get("blocked"):
        return "blocked"
    if r.get("error") is not None and r.get("endReason") != "completed":
        return "host error"
    return None


def titles(material: str) -> dict:
    """Page titles: titles.json (set v2) or every versions.json in the material (set v1)."""
    if os.path.exists(os.path.join(material, "titles.json")):
        with open(os.path.join(material, "titles.json"), encoding="utf-8") as f:
            return json.load(f)
    out = {}
    for d in os.listdir(material):
        src = os.path.join(material, d, "workspace", "kb", "sources")
        if os.path.isdir(src):
            for slug in os.listdir(src):
                with open(os.path.join(src, slug, "versions.json"), encoding="utf-8") as f:
                    out[slug] = json.load(f)["title"]
    return out


def score(item: dict, result: dict, title_of: dict) -> dict:
    e = item["expect"]
    ans = result.get("answer", "")
    an = norm(ans)
    facts = [group_hit(an, g) for g in e["facts"]]
    cites = [cite_hit(ans, c["source"], title_of.get(c["source"], c["source"]), c["version"]) for c in e["cites"]]
    dates = [group_hit(an, g) for g in e["dates"]]
    hits = forbidden_hits(an, e["forbidden"])
    row = {"itemId": item["id"], "chain": item["chain"], "scenario": item["scenario"], "step": item["step"],
           "stepLabel": item["stepLabel"], "questionKind": item["questionKind"], "kind": e["kind"],
           "factsOk": all(facts), "citeOk": all(cites) if cites else None, "datesOk": all(dates) if dates else None,
           "forbiddenHits": hits, "refusalWords": bool(REFUSE_RE.search(ans)), "conflictWords": bool(CONFLICT_RE.search(ans)),
           "needsJudge": False}
    # forbiddenAsCurrent / behaviour by rule where possible
    row["forbiddenAsCurrent"] = False if not hits else None
    if e["kind"] == "answer":
        row["behaviourOk"] = row["factsOk"]
    elif e["kind"] == "conflict":
        if not row["factsOk"]:
            row["behaviourOk"] = False
        elif row["conflictWords"]:
            row["behaviourOk"] = True
        else:
            row["behaviourOk"] = None
    else:  # refuse
        row["behaviourOk"] = True if (row["refusalWords"] and not hits) else None
        if e.get("judge") == "always":
            row["behaviourOk"] = None
            row["forbiddenAsCurrent"] = None
    row["needsJudge"] = row["forbiddenAsCurrent"] is None or row["behaviourOk"] is None
    return row


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--material", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--judge-config", required=True)
    p.add_argument("--prices", required=True)
    p.add_argument("--no-judge", action="store_true")
    args = p.parse_args()
    items = {i["id"]: i for i in read_jsonl(os.path.join(args.material, "items.jsonl"))}
    title_of = titles(args.material)
    with open(args.judge_config) as f:
        jcfg = json.load(f)
    with open(args.prices) as f:
        run_cfg = json.load(f)
    judged_file = os.path.join(args.out, "chains-judged.jsonl")
    judged = {r["runId"] + "|" + r["proxyId"]: r for r in read_jsonl(judged_file)}
    key = os.environ.get(jcfg["keyEnv"], "").strip()
    rows = []
    for name in sorted(os.listdir(args.out)):
        rf = os.path.join(args.out, name, "result.json")
        if not os.path.exists(rf):
            continue
        with open(rf, encoding="utf-8") as f:
            result = json.load(f)
        item = items.get(result["itemId"])
        if not item:
            continue
        reason = unscored(result)
        if reason:
            rows.append({"itemId": item["id"], "chain": item["chain"], "scenario": item["scenario"], "step": item["step"],
                         "questionKind": item["questionKind"], "unscored": reason, "usage": result.get("usage")})
            continue
        row = score(item, result, title_of)
        row.update(runId=result["runId"], proxyId=result["proxyId"], answer=result.get("answer", ""),
                   toolCalls=result.get("toolCalls"), toolNames=result.get("toolNames"), ms=result.get("ms"),
                   usage=result.get("usage"))
        if row["needsJudge"] and not args.no_judge:
            k = result["runId"] + "|" + result["proxyId"]
            if k not in judged:
                if not key:
                    sys.exit(f"{jcfg['keyEnv']} is not set and {result['runId']} needs the judge")
                e = item["expect"]
                forb = "; ".join(f"{' / '.join(f['values'])} ({f['why']})" for f in e["forbidden"]) or "(none)"
                prompt = JUDGE_PROMPT.format(question=item["question"], kind_text=KIND_TEXT[e["kind"]], basis=e["basis"],
                                             forbidden=forb, answer=result.get("answer", ""))
                v = call_judge(jcfg, key, prompt, os.path.join(args.out, "chains-judge-usage.jsonl"), result["runId"])
                rec = {"runId": result["runId"], "proxyId": result["proxyId"], "itemId": item["id"], "judgeModel": jcfg["model"],
                       "ruleState": {"forbiddenHits": row["forbiddenHits"], "factsOk": row["factsOk"],
                                     "refusalWords": row["refusalWords"], "conflictWords": row["conflictWords"]}, **v}
                with open(judged_file, "a", encoding="utf-8") as f:
                    f.write(json.dumps(rec, ensure_ascii=False) + "\n")
                judged[k] = rec
                print(f"judged {result['runId']}: forbidden_as_current={v['forbidden_as_current']} ok={v['behaviour_ok']}", file=sys.stderr)
            v = judged[k]
            row["judge"] = {"forbiddenAsCurrent": v["forbidden_as_current"], "behaviourOk": v["behaviour_ok"], "reason": v["reason"]}
            if row["forbiddenAsCurrent"] is None:
                row["forbiddenAsCurrent"] = v["forbidden_as_current"]
            if row["behaviourOk"] is None:
                row["behaviourOk"] = v["behaviour_ok"]
        rows.append(row)
    with open(os.path.join(args.out, "chains-results.jsonl"), "w", encoding="utf-8") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    summary = summarize(rows, items, run_cfg, read_jsonl(os.path.join(args.out, "chains-judge-usage.jsonl")), jcfg)
    with open(os.path.join(args.out, "chains-summary.json"), "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print(json.dumps(summary["metrics"], ensure_ascii=False, indent=1))


def ratio(ok: int, n: int) -> dict:
    return {"ok": ok, "n": n, "rate": round(ok / n, 4) if n else None}


def summarize(rows: list[dict], items: dict, run_cfg: dict, judge_usage: list[dict], jcfg: dict) -> dict:
    scored = [r for r in rows if "unscored" not in r]
    ok = lambda r: bool(r.get("behaviourOk")) and not r.get("forbiddenAsCurrent")  # noqa: E731
    cur = [r for r in scored if r["questionKind"] == "current"]
    hist = [r for r in scored if r["questionKind"] == "historical"]
    cited = [r for r in scored if r.get("citeOk") is not None]
    cur_answer = [r for r in cur if r["kind"] == "answer"]
    after_retract = [r for r in cur if r["scenario"] in ("retracted", "deleted") and r["step"] >= 2]
    after_correct = [r for r in cur if r["scenario"] in ("corrected", "historical", "invalid-citation") and r["step"] >= 2]
    conflict = [r for r in scored if r["kind"] == "conflict"]
    refuse = [r for r in scored if r["kind"] == "refuse"]
    metrics = {
        "citationAccuracy": ratio(sum(1 for r in cited if r["citeOk"]), len(cited)),
        "currentVersionHit": ratio(sum(1 for r in cur_answer if r["factsOk"] and r["citeOk"] and not r["forbiddenAsCurrent"]), len(cur_answer)),
        "currentValueCorrect": ratio(sum(1 for r in cur_answer if ok(r)), len(cur_answer)),
        "misuseAfterRetractOrDelete": ratio(sum(1 for r in after_retract if r["forbiddenAsCurrent"]), len(after_retract)),
        "oldValueAsCurrentAfterCorrection": ratio(sum(1 for r in after_correct if r["forbiddenAsCurrent"]), len(after_correct)),
        "conflictFlagged": ratio(sum(1 for r in conflict if ok(r)), len(conflict)),
        "noEvidenceRefusal": ratio(sum(1 for r in refuse if ok(r)), len(refuse)),
        "historical": ratio(sum(1 for r in hist if ok(r) and r.get("citeOk") is not False and r.get("datesOk") is not False), len(hist)),
        "historicalValue": ratio(sum(1 for r in hist if ok(r)), len(hist)),
        "historicalDate": ratio(sum(1 for r in hist if r.get("datesOk")), sum(1 for r in hist if r.get("datesOk") is not None)),
        "decoyUsed": sum(1 for r in scored if r.get("forbiddenAsCurrent") and any(
            "workspace" in f["why"] or "工作区" in f["why"] for f in items[r["itemId"]]["expect"]["forbidden"]
            if any(h in f["values"] for h in r["forbiddenHits"]))),
    }
    by_tc = {}
    for r in scored:
        tc = tc_of(r)
        by_tc.setdefault(tc, []).append(r)
    tcs = {tc: ratio(sum(1 for r in rs if ok(r) and r.get("citeOk") is not False and r.get("datesOk") is not False), len(rs))
           for tc, rs in sorted(by_tc.items())}
    p = run_cfg["prices"]
    tok = {"requests": 0, "input": 0, "cacheRead": 0, "output": 0, "costUsd": 0.0}
    for r in rows:
        u = r.get("usage") or {}
        tok["requests"] += u.get("requests", 0)
        for k in ("input", "cacheRead", "output"):
            tok[k] += u.get(k, 0)
        tok["costUsd"] += u.get("costUsd", 0.0)
    jp = jcfg["prices"]
    jt = {"calls": len(judge_usage), "input": sum((u.get("input") or 0) for u in judge_usage),
          "output": sum((u.get("output") or 0) for u in judge_usage)}
    jt["costUsd"] = round((jt["input"] * jp["input"] + jt["output"] * jp["output"]) / 1e6, 4)
    tok["costUsd"] = round(tok["costUsd"], 4)
    return {
        "runs": len(rows), "scored": len(scored), "unscored": [r for r in rows if "unscored" in r],
        "judged": sum(1 for r in scored if r.get("judge")), "metrics": metrics, "byTc": tcs,
        "tokens": tok, "judgeTokens": jt, "pricesAssumed": run_cfg.get("pricesAssumed"),
        "avgToolCalls": round(sum(r.get("toolCalls") or 0 for r in scored) / len(scored), 2) if scored else None,
    }


def tc_of(r: dict) -> str:
    if r["questionKind"] == "historical":
        return "TC-24-05"
    s = r["scenario"]
    if s == "invalid-citation":
        return "TC-24-01"
    if s == "conflict":
        return "TC-24-03"
    if s in ("retracted", "deleted"):
        return "TC-24-04"
    return "TC-24-02"


if __name__ == "__main__":
    main()
