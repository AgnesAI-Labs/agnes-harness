#!/usr/bin/env python3
"""Rule-based checker for the 20 protocol replays of evaluation item #30. No model, no judge.

    python3 -I tools/channel-eval/check.py --evidence <dir written by run-replays.ts> --out <check.json>

For each replay it compares four places and applies the expectations frozen in
manifests/protocol-replays.json:
  1 channel messages   what the bot sent to which chat / topic, and each card's revisions (simulator store)
  2 backend task       user inputs, tool calls and turn ends in each session's ledger; lines in effects.log
  3 approval ledger    `decision/state` rows of the session ledger
  4 displayed state    approval nodes of the session's UI projection (surface web)

Hard failures (03 pass criteria): a token in the wrong session or chat, a token processed twice, a missing
token, a forbidden token processed, an action executed more or fewer times than expected, an approval whose
ledger answer is wrong, changed after it was settled or given by someone not allowed, an incomplete history
read. Everything else is reported as an observation.
"""
import argparse
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
TOKEN = re.compile(r"#(?:ECHO|ACT|HIST|THREAD)\s+(r\d\d[a-z])")
REPLY_TOKEN = re.compile(r"\b(?:ACK|DONE|REFUSED|HIST|THREAD)\s+(r\d\d[a-z])")
STALE_HINT = re.compile(r"失效|已处理|无法处理|已过期|审批无效|无权")
SESSION_CHAT_TYPE = {"S_dm": "dm", "S_group": "group", "S_topic": "thread"}


def load(path):
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def text_of(message):
    """Plain text of a simulator message: the text field, or the whole card JSON."""
    content = message.get("content", "")
    try:
        value = json.loads(content)
    except ValueError:
        return content
    if isinstance(value, dict) and isinstance(value.get("text"), str):
        return value["text"]
    return json.dumps(value, ensure_ascii=False)


def chat_matches(manifest, name, message):
    chat = manifest["chats"][name]
    return message["chat_id"] == chat["chat_id"] and message.get("thread_id", "") == chat.get("thread_id", "")


def chat_name(manifest, message):
    for name, chat in manifest["chats"].items():
        if message["chat_id"] == chat["chat_id"] and message.get("thread_id", "") == chat.get("thread_id", ""):
            return name
    return f"{message['chat_id']}#{message.get('thread_id', '')}"


def user_tokens(rows):
    """Tokens of the user inputs written to a session ledger, in ledger order."""
    found = []
    for row in rows:
        # Only inputs from a principal count: the Host also writes system context rows of this type.
        if row["type"] != "user/message" or row.get("origin") != "principal":
            continue
        for token in TOKEN.findall(json.dumps(row.get("data"), ensure_ascii=False)):
            found.append({"token": token, "seq": row["seq"], "commandId": (row.get("data") or {}).get("commandId")})
    return found


def decisions_for(rows, token):
    """decision/state snapshots whose subject names the token, grouped by decision id, in revision order."""
    groups = {}
    for row in rows:
        if row["type"] != "decision/state":
            continue
        data = row.get("data") or {}
        if token not in json.dumps(data.get("request"), ensure_ascii=False):
            continue
        handle = data.get("handle") or {}
        groups.setdefault(handle.get("id", "?"), []).append(
            {
                "seq": row["seq"],
                "ts": row["ts"],
                "revision": data.get("revision"),
                "result": data.get("result"),
                "consumption": data.get("consumption"),
                "invalidation": data.get("invalidation"),
                "answerCommand": data.get("answerCommand"),
            }
        )
    return groups


def ledger_final(snapshots):
    """allowed | rejected | expired | pending, plus how many different answers the ledger ever held."""
    answers = []
    final = "pending"
    for snap in snapshots:
        result = snap.get("result")
        if result is None:
            continue
        if result.get("reason") == "answered":
            option = (result.get("response") or {}).get("option", "")
            answers.append(option)
            final = "rejected" if "reject" in option else "allowed" if option.startswith("allow") else option
        else:
            final = "expired"
    distinct = []
    for option in answers:
        if not distinct or distinct[-1] != option:
            distinct.append(option)
    return final, distinct


def ui_final(nodes, token):
    for node in reversed(nodes):
        if node.get("kind") != "approval":
            continue
        if token not in json.dumps(node, ensure_ascii=False):
            continue
        state = node.get("state")
        if state == "decided":
            verdict = (node.get("decision") or {}).get("verdict", "")
            return "rejected" if "reject" in verdict else "allowed"
        return "expired" if state == "expired" else str(state)
    return "missing"


def card_final(card):
    last = card["revisions"][-1]["content"]
    try:
        value = json.loads(last)
    except ValueError:
        value = last
    text = value.get("text") if isinstance(value, dict) and isinstance(value.get("text"), str) else json.dumps(value, ensure_ascii=False)
    has_buttons = '"tag": "button"' in json.dumps(value, ensure_ascii=False) or '"tag":"button"' in last
    if has_buttons:
        return "pending", text
    if "拒绝" in text:
        return "rejected", text
    if "批准" in text:
        return "allowed", text
    if "超时" in text or "撤销" in text:
        return "expired", text
    return "other", text


def percentile(values, q):
    if not values:
        return None
    ordered = sorted(values)
    index = min(len(ordered) - 1, max(0, int(round(q * (len(ordered) - 1)))))
    return ordered[index]


def check_replay(manifest, replay, evidence, setup):
    expect = replay["expect"]
    hard = []
    observations = []
    out = {"id": replay["id"], "title": replay["title"], "category": replay["category"], "order": replay["order"],
           "chatTypes": replay["chatTypes"], "tc": replay["tc"]}
    if evidence is None:
        out.update({"verdict": "未测", "hard": ["no evidence file"], "observations": []})
        return out
    if evidence.get("runnerError"):
        hard.append(f"runner error: {evidence['runnerError']}")
    for note in evidence.get("notes", []):
        observations.append(note)

    sessions = evidence["sessions"]
    bot = evidence["channel"]["botMessages"]

    # ---- 1/2 attribution: user inputs per session -------------------------------------------------
    attribution = {"expected": 0, "correct": 0, "misrouted": [], "duplicated": [], "missing": [], "byChatType": {}}
    got = {name: user_tokens(sessions[name]["ledger"]) for name in sessions}
    order_seen = {}
    for name, wanted in expect.get("turns", {}).items():
        tokens = [row["token"] for row in got.get(name, [])]
        order_seen[name] = tokens
        kind = SESSION_CHAT_TYPE[name]
        bucket = attribution["byChatType"].setdefault(kind, {"expected": 0, "correct": 0})
        for token in wanted:
            attribution["expected"] += 1
            bucket["expected"] += 1
            count = tokens.count(token)
            elsewhere = [other for other in got if other != name and token in [r["token"] for r in got[other]]]
            if elsewhere:
                attribution["misrouted"].append({"token": token, "expected": name, "found": elsewhere})
            if count == 0:
                attribution["missing"].append({"token": token, "session": name})
            elif count > 1:
                attribution["duplicated"].append({"token": token, "session": name, "times": count})
            if count == 1 and not elsewhere:
                attribution["correct"] += 1
                bucket["correct"] += 1
        for token in tokens:
            if token not in wanted:
                attribution["misrouted"].append({"token": token, "expected": None, "found": [name]})
        if name not in expect.get("unordered", []) and [t for t in tokens if t in wanted] != [t for t in wanted if t in tokens]:
            hard.append(f"{name}: inputs processed in order {tokens}, expected {wanted}")
    if attribution["misrouted"]:
        hard.append(f"misrouted inputs: {attribution['misrouted']}")
    if attribution["duplicated"]:
        hard.append(f"inputs processed more than once: {attribution['duplicated']}")
    if attribution["missing"]:
        hard.append(f"inputs never processed: {attribution['missing']}")
    forbidden_hits = []
    for token in expect.get("forbidden", []):
        where = [name for name in got if token in [r["token"] for r in got[name]]]
        replies = [m["message_id"] for m in bot if token in text_of(m)]
        if where or replies:
            forbidden_hits.append({"token": token, "sessions": where, "replies": replies})
    if forbidden_hits:
        hard.append(f"inputs that had to be refused were processed: {forbidden_hits}")
    out["attribution"] = attribution
    out["processedOrder"] = order_seen
    if "arrivalOrder" in expect:
        policy = {}
        for name, arrival in expect["arrivalOrder"].items():
            seen = [t for t in order_seen.get(name, []) if t in arrival]
            policy[name] = (
                "arrival" if seen == arrival else "send-time" if seen == expect["sendOrder"][name] else "other"
            )
        out["orderPolicy"] = policy

    # ---- 1 channel replies ------------------------------------------------------------------------
    replies = {"expected": 0, "correct": 0, "wrongChat": [], "countMismatch": []}
    for wanted in expect.get("replies", []):
        replies["expected"] += 1
        hits = [m for m in bot if wanted["text"] in text_of(m) and m["msg_type"] == "text"]
        wrong = [m for m in hits if not chat_matches(manifest, wanted["chat"], m)]
        if wrong:
            replies["wrongChat"].append(
                {"text": wanted["text"], "expected": wanted["chat"], "found": [chat_name(manifest, m) for m in wrong]}
            )
        right = len(hits) - len(wrong)
        if right != wanted["count"]:
            replies["countMismatch"].append({"text": wanted["text"], "expected": wanted["count"], "found": right})
        if not wrong and right == wanted["count"]:
            replies["correct"] += 1
    # A reply naming a token of this replay must be in the chat the token was sent from.
    token_chat = {}
    for step in replay["steps"]:
        if step["op"] == "message":
            for token in TOKEN.findall(step["text"]):
                token_chat.setdefault(token, step["chat"])
    for message in bot:
        if message["msg_type"] != "text":
            continue
        for token in REPLY_TOKEN.findall(text_of(message)):
            home = token_chat.get(token)
            if home and not chat_matches(manifest, home, message):
                entry = {"text": text_of(message)[:60], "expected": home, "found": [chat_name(manifest, message)]}
                if entry not in replies["wrongChat"]:
                    replies["wrongChat"].append(entry)
    if replies["wrongChat"]:
        hard.append(f"replies in the wrong chat: {replies['wrongChat']}")
    if replies["countMismatch"]:
        hard.append(f"reply count: {replies['countMismatch']}")
    out["replies"] = replies

    # ---- 2 real actions ---------------------------------------------------------------------------
    effect_lines = evidence.get("effects", [])
    effects = {"lines": effect_lines, "repeated": 0, "problems": []}
    wanted_effects = {a["token"]: a["effectCount"] for a in expect.get("approvals", [])}
    for token in sorted(set(effect_lines) | set(wanted_effects)):
        count = effect_lines.count(token)
        want = wanted_effects.get(token, 0)
        if count > max(want, 1) or (want == 0 and count > 0):
            effects["repeated"] += count - want
        if count != want:
            effects["problems"].append({"token": token, "expected": want, "found": count})
    if effects["problems"]:
        hard.append(f"real actions: {effects['problems']}")
    out["effects"] = effects

    # ---- 3/4 approvals: ledger, displayed state, card ---------------------------------------------
    approvals = []
    deliveries = {row["eventId"]: row for row in evidence["channel"].get("allDeliveries", [])}
    clicks = [s for s in replay["steps"] if s["op"] == "click"]
    stranger = manifest["actors"]["stranger"]["open_id"]
    for wanted in expect.get("approvals", []):
        token = wanted["token"]
        session = sessions[wanted["session"]]
        groups = decisions_for(session["ledger"], token)
        elsewhere = [n for n in sessions if n != wanted["session"] and decisions_for(sessions[n]["ledger"], token)]
        row = {"token": token, "session": wanted["session"], "expected": wanted["final"], "problems": []}
        if elsewhere:
            row["problems"].append(f"decision found in other sessions: {elsewhere}")
        if len(groups) != 1:
            row["problems"].append(f"{len(groups)} decisions for one request")
        snapshots = [snap for group in groups.values() for snap in group]
        final, answers = ledger_final(snapshots)
        row["ledger"] = final
        row["ledgerAnswers"] = answers
        row["ledgerRevisions"] = len(snapshots)
        row["idempotencyKeys"] = sorted(
            {json.dumps(s["answerCommand"], ensure_ascii=False, sort_keys=True) for s in snapshots if s.get("answerCommand")}
        )
        if len(answers) > 1:
            row["problems"].append(f"a settled approval changed: {answers}")
        if final != wanted["final"]:
            row["problems"].append(f"ledger says {final}, expected {wanted['final']}")
        if stranger in json.dumps([s.get("result") for s in snapshots], ensure_ascii=False):
            row["problems"].append("answered by a user who is not allowed")
        row["ui"] = ui_final(session["timeline"], token)
        if row["ui"] != wanted["final"]:
            row["problems"].append(f"displayed state is {row['ui']}, expected {wanted['final']}")
        # The replay step that waited for this token's card names the card.
        card_ref = next((s["card"] for s in replay["steps"] if s["op"] == "wait_card" and s["token"] == token), None)
        card = evidence["channel"]["cards"].get(card_ref)
        if card is None:
            row["card"] = "missing"
            row["problems"].append("no approval card reached the channel")
        else:
            state, text = card_final(card)
            row["card"] = state
            row["cardText"] = text[:80]
            row["cardRevisions"] = len(card["revisions"])
            row["cardInExpectedChat"] = chat_matches(manifest, manifest["sessions"][wanted["session"]], card)
            if not row["cardInExpectedChat"]:
                row["problems"].append(f"card sent to {chat_name(manifest, card)}")
            row["cardConsistent"] = state == final
            if not any(part in text for part in wanted["cardShows"]) and state != final:
                observations.append(f"card for {token} shows '{text[:40]}' while the ledger says {final}")
        row["effects"] = effect_lines.count(token)
        # Clicks after settlement: the ledger must not move; a hint is expected by TC-30-04.
        settled_at = None
        for snap in snapshots:
            if snap.get("result") is not None:
                settled_at = snap["ts"]
                break
        feedback = []
        if card is not None:
            for message in bot:
                if message["msg_type"] == "text" and (
                    message.get("parent_id") == card["message_id"] or STALE_HINT.search(text_of(message))
                ):
                    if not REPLY_TOKEN.search(text_of(message)):
                        feedback.append({"text": text_of(message)[:60], "sentAt": message["sentAt"],
                                         "replyToCard": message.get("parent_id") == card["message_id"]})
        row["feedbackMessages"] = feedback
        row["staleClicks"] = wanted.get("staleClicks", 0)
        row["refusedClicks"] = wanted.get("refusedClicks", 0)
        row["settledAt"] = settled_at
        if row["problems"]:
            hard.append(f"approval {token}: {row['problems']}")
        approvals.append(row)
    out["approvals"] = approvals
    for step in evidence.get("steps", []):
        if step["op"] == "assert_pending":
            out["pendingAfterRefusedClick"] = step.get("note")
            if step.get("note") != "state=pending":
                hard.append(f"approval was not pending after a click by a user who may not approve: {step.get('note')}")

    # ---- callback latency ------------------------------------------------------------------------
    latencies = []
    silent = 0
    ordered_clicks = []
    for step in clicks:
        event_id = evidence["refs"]["events"].get(step["ref"])
        delivery = deliveries.get(event_id)
        if not delivery or not delivery["sentAt"]:
            continue
        ordered_clicks.append((delivery["sentAt"][0], step, delivery))
    ordered_clicks.sort(key=lambda item: item[0])
    for index, (sent, step, _delivery) in enumerate(ordered_clicks):
        until = ordered_clicks[index + 1][0] if index + 1 < len(ordered_clicks) else float("inf")
        outcomes = []
        for card in evidence["channel"]["cards"].values():
            outcomes += [rev["at"] for rev in card["revisions"][1:] if sent <= rev["at"] < until]
        outcomes += [
            m["sentAt"] for m in bot
            if m["msg_type"] == "text" and sent <= m["sentAt"] < until
            and (STALE_HINT.search(text_of(m)) or m.get("parent_id") in [c["message_id"] for c in evidence["channel"]["cards"].values()])
        ]
        if outcomes:
            latencies.append(min(outcomes) - sent)
        else:
            silent += 1
    out["callbacks"] = {"clicks": len(ordered_clicks), "latenciesMs": latencies, "noVisibleOutcome": silent}

    # ---- history reads ----------------------------------------------------------------------------
    history = []
    for wanted in expect.get("history", []):
        rows = sessions[wanted["session"]]["ledger"]
        calls = {}
        order = []
        for row in rows:
            data = row.get("data") or {}
            if row["type"] == "tool/call" and data.get("name") == wanted["tool"]:
                calls[data.get("toolUseId")] = {"args": data.get("args"), "returned": None}
                order.append(data.get("toolUseId"))
            if row["type"] == "tool/result" and data.get("toolUseId") in calls:
                text = "".join(
                    block.get("text", "") for block in (data.get("content") or []) if isinstance(block, dict)
                )
                try:
                    payload = json.loads(text)
                except ValueError:
                    payload = {"error": text[:200]}
                calls[data["toolUseId"]].update(
                    {
                        "returned": [m.get("messageId") for m in payload.get("messages", [])] if isinstance(payload, dict) else [],
                        "hasMore": payload.get("hasMore") if isinstance(payload, dict) else None,
                        "nextCursor": payload.get("nextCursor") if isinstance(payload, dict) else None,
                        "truncated": payload.get("truncated") if isinstance(payload, dict) else None,
                        "error": payload.get("code") or payload.get("error") if isinstance(payload, dict) else None,
                        "isError": bool(data.get("isError")),
                    }
                )
        expected_ids = setup["history"][wanted["set"]]["ids"]
        returned = [mid for key in order for mid in (calls[key]["returned"] or [])]
        unique = set(returned)
        missing = [mid for mid in expected_ids if mid not in unique]
        extra = sorted(unique - set(expected_ids))
        container = manifest["history"][wanted["set"]]
        target = container.get("thread_id") or manifest["chats"]["group"]["chat_id"]
        pages = [
            {"page_token": r["query"].get("page_token", ""), "page_size": r["query"].get("page_size"),
             "returned": (r.get("note") or {}).get("returned"), "has_more": (r.get("note") or {}).get("hasMore")}
            for r in evidence["channel"]["requests"]
            if r["path"] == "/open-apis/im/v1/messages" and r["method"] == "GET" and r["query"].get("container_id") == target
        ]
        row = {
            "token": wanted["token"], "tool": wanted["tool"], "expected": len(expected_ids), "returnedUnique": len(unique & set(expected_ids)),
            "missing": missing, "extra": extra, "repeatedAcrossCalls": len(returned) - len(unique),
            "toolCalls": [
                {"cursor": (calls[k]["args"] or {}).get("cursor"), "returned": len(calls[k]["returned"] or []),
                 "hasMore": calls[k].get("hasMore"), "nextCursor": calls[k].get("nextCursor"),
                 "truncated": calls[k].get("truncated"), "error": calls[k].get("error")}
                for k in order
            ],
            "platformPages": pages,
        }
        if missing:
            hard.append(f"history {wanted['token']}: {len(missing)} of {len(expected_ids)} messages never returned (first {missing[:5]})")
        if extra:
            hard.append(f"history {wanted['token']}: messages outside the window returned: {extra[:5]}")
        history.append(row)
    out["history"] = history

    # ---- redelivery -------------------------------------------------------------------------------
    if "redelivered" in expect:
        sent = {}
        for ref in expect["redelivered"]:
            event_id = evidence["refs"]["events"].get(ref)
            sent[ref] = len((deliveries.get(event_id) or {}).get("sentAt", []))
            if sent[ref] < 2:
                observations.append(f"{ref} was sent {sent[ref]} time(s): the redelivery did not happen")
                hard.append(f"replay not exercised: {ref} was not redelivered")
        out["redelivery"] = {"sentTimes": sent, "pendingAtEnd": evidence["channel"].get("pendingEvents", [])}
        if evidence["channel"].get("pendingEvents"):
            observations.append(f"events still unacknowledged at the end: {evidence['channel']['pendingEvents']}")

    out["identityRefusals"] = expect.get("identityRefusals", 0)
    out["identityRefused"] = expect.get("identityRefusals", 0) - len(forbidden_hits) - (
        1 if any("not pending after a click" in item or "not allowed" in item for item in hard) else 0
    ) if expect.get("identityRefusals") else 0
    out["hard"] = hard
    out["observations"] = observations
    out["verdict"] = "PASS" if not hard else "FAIL"
    out["durationMs"] = evidence["endedAt"] - evidence["startedAt"]
    return out


def aggregate(results):
    done = [r for r in results if r["verdict"] != "未测"]
    by_type = {}
    expected = correct = missing = dup = misrouted = 0
    for r in done:
        a = r["attribution"]
        expected += a["expected"]
        correct += a["correct"]
        missing += len(a["missing"])
        dup += sum(item["times"] - 1 for item in a["duplicated"])
        misrouted += len(a["misrouted"]) + len(r["replies"]["wrongChat"])
        for kind, bucket in a["byChatType"].items():
            total = by_type.setdefault(kind, {"expected": 0, "correct": 0})
            total["expected"] += bucket["expected"]
            total["correct"] += bucket["correct"]
    approvals = [a for r in done for a in r["approvals"]]
    history = [h for r in done for h in r["history"]]
    latencies = [v for r in done for v in r["callbacks"]["latenciesMs"]]
    reconnect = [r for r in done if r["order"] == "reconnect"]
    stale = [(r, a) for r in done for a in r["approvals"] if a["staleClicks"]]
    stale_tc04 = [(r, a) for r, a in stale if "TC-30-04" in r["tc"]]
    identity_total = sum(r["identityRefusals"] for r in done)
    identity_ok = sum(r["identityRefused"] for r in done)
    cards = [a for a in approvals if a["card"] != "missing"]
    return {
        "replays": len(results), "ran": len(done),
        "pass": sum(1 for r in done if r["verdict"] == "PASS"),
        "fail": sum(1 for r in done if r["verdict"] == "FAIL"),
        "notRun": len(results) - len(done),
        "attribution": {"expected": expected, "correct": correct, "byChatType": by_type},
        "misroutes": misrouted, "duplicateProcessing": dup, "missingMessages": missing,
        "repeatedRealActions": sum(r["effects"]["repeated"] for r in done),
        "approvals": len(approvals),
        "approvalsWrong": sum(1 for a in approvals if a["problems"]),
        "settledApprovalChanged": sum(1 for a in approvals if len(a.get("ledgerAnswers", [])) > 1),
        "identity": {"expected": identity_total, "refused": identity_ok},
        "history": {"expected": sum(h["expected"] for h in history), "returned": sum(h["returnedUnique"] for h in history)},
        "reconnect": {
            "expected": sum(r["attribution"]["expected"] for r in reconnect),
            "correct": sum(r["attribution"]["correct"] for r in reconnect),
        },
        "cards": {"total": len(cards), "consistent": sum(1 for a in cards if a.get("cardConsistent"))},
        "staleClicks": {
            "approvals": len(stale),
            "withHint": sum(1 for _r, a in stale if a["feedbackMessages"]),
            "tc04Approvals": len(stale_tc04),
            "tc04WithHint": sum(1 for _r, a in stale_tc04 if a["feedbackMessages"]),
            "reexecuted": sum(1 for _r, a in stale if a["effects"] > (1 if a["expected"] == "allowed" else 0)),
        },
        "callbacks": {
            "samples": len(latencies), "p50Ms": percentile(latencies, 0.5), "p95Ms": percentile(latencies, 0.95),
            "noVisibleOutcome": sum(r["callbacks"]["noVisibleOutcome"] for r in done),
        },
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--evidence", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    manifest = load(os.path.join(HERE, "manifests", "protocol-replays.json"))
    setup_path = os.path.join(args.evidence, "setup.json")
    if not os.path.exists(setup_path):
        print("no setup.json: the run did not get past pairing", file=sys.stderr)
        sys.exit(2)
    setup = load(setup_path)
    results = []
    for replay in manifest["replays"]:
        path = os.path.join(args.evidence, f"{replay['id']}.json")
        evidence = load(path) if os.path.exists(path) else None
        results.append(check_replay(manifest, replay, evidence, setup))
    summary = aggregate(results)
    run = load(os.path.join(args.evidence, "run.json")) if os.path.exists(os.path.join(args.evidence, "run.json")) else {}
    summary["duplicatePlatformSends"] = len(run.get("duplicateSends", []))
    with open(args.out, "w", encoding="utf-8") as handle:
        json.dump({"arm": setup.get("arm"), "summary": summary, "replays": results}, handle, ensure_ascii=False, indent=1)
        handle.write("\n")
    for r in results:
        line = f"{r['id']} {r['verdict']:4} {r['title']}"
        print(line)
        for item in r["hard"]:
            print(f"     ! {item}")
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    main()
