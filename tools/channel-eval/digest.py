#!/usr/bin/env python3
"""One line per replay from a check.json: the details behind each verdict (order policy, approvals, callbacks,
history pages, redelivery). Reading aid only; verdicts come from check.py.

    python3 -I tools/channel-eval/digest.py <check.json>
"""
import json
import sys


def main():
    check = json.load(open(sys.argv[1], encoding="utf-8"))
    for r in check["replays"]:
        if r["verdict"] == "未测":
            print(r["id"], "未测")
            continue
        bits = []
        if r.get("orderPolicy"):
            bits.append("order=%s processed=%s" % (r["orderPolicy"], r["processedOrder"]))
        for a in r["approvals"]:
            bits.append(
                "appr %s: ledger=%s answers=%s revs=%s ui=%s card=%s/%s '%s' effects=%s keys=%s feedback=%s"
                % (
                    a["token"], a.get("ledger"), a.get("ledgerAnswers"), a.get("ledgerRevisions"), a.get("ui"),
                    a.get("card"), a.get("cardRevisions"), a.get("cardText"), a.get("effects"),
                    len(a.get("idempotencyKeys", [])), [f["text"] for f in a.get("feedbackMessages", [])],
                )
            )
        cb = r["callbacks"]
        if cb["clicks"]:
            bits.append("clicks=%s latencyMs=%s silent=%s" % (cb["clicks"], cb["latenciesMs"], cb["noVisibleOutcome"]))
        for h in r["history"]:
            bits.append(
                "hist %s %s/%s repeated=%s toolCalls=%s platformPages=%s"
                % (
                    h["tool"], h["returnedUnique"], h["expected"], h["repeatedAcrossCalls"],
                    [(t["returned"], t["hasMore"], t["truncated"], t["error"]) for t in h["toolCalls"]],
                    [(p["page_token"], p["page_size"], p["returned"], p["has_more"]) for p in h["platformPages"]],
                )
            )
        if r.get("redelivery"):
            bits.append("redelivery=%s" % r["redelivery"])
        if r.get("pendingAfterRefusedClick"):
            bits.append("afterRefusedClick:%s" % r["pendingAfterRefusedClick"])
        if r["observations"]:
            bits.append("obs=%s" % r["observations"])
        for item in r["hard"]:
            bits.append("HARD: %s" % item)
        print(r["id"], r["verdict"], "%ss" % round(r.get("durationMs", 0) / 1000), "|", " ; ".join(bits))
    print(json.dumps(check["summary"], ensure_ascii=False))


if __name__ == "__main__":
    main()
