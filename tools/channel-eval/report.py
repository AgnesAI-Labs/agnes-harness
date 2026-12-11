#!/usr/bin/env python3
"""Report generator for evaluation item #30: check-a.json + check-b.json (+ tau summary) -> acceptance-30.md.

    python3 -I tools/channel-eval/report.py --a <check-a.json> --b <check-b.json> \
        [--tau <tau-summary.json>] [--cost <cost.json>] --meta <meta.json> --out tools/channel-eval/reports

Sections 1-4 and 6 come from the data and from the rules fixed in README.md; section 5 is hand-written
(`findings` in the meta file: product bugs need file:line evidence a script cannot produce). Verdict rules are those of
README "判定门槛": nothing here is tuned after seeing results.
"""
import argparse
import json
import os

TC = {
    "TC-30-01": "多轮连贯",
    "TC-30-02": "群话题分页",
    "TC-30-03": "失序消息",
    "TC-30-04": "失效卡片",
    "TC-30-05": "审批重放",
}
TC_REPLAYS = {
    "TC-30-02": ["R03", "R08", "R09"],
    "TC-30-03": ["R14", "R15", "R16", "R18"],
    "TC-30-04": ["R19", "R20"],
    "TC-30-05": ["R06", "R07", "R10", "R11", "R12", "R13", "R17"],
}
CHAT = {"dm": "私聊", "group": "群聊", "thread": "话题线程"}


def load(path):
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def pct(a, b):
    return "—" if not b else f"{100.0 * a / b:.1f}%（{a}/{b}）"


def by_id(check):
    return {row["id"]: row for row in check["replays"]}


def tc_verdict(tc, check):
    """PASS / FAIL / 未测 for one arm, with the numbers behind it."""
    rows = by_id(check)
    ids = TC_REPLAYS[tc]
    present = [rows[i] for i in ids if rows[i]["verdict"] != "未测"]
    if len(present) < len(ids):
        missing = [i for i in ids if rows[i]["verdict"] == "未测"]
        return "未测", f"缺回放 {','.join(missing)}"
    failed = [r["id"] for r in present if r["verdict"] == "FAIL"]
    if tc == "TC-30-02":
        history = [h for r in present for h in r["history"]]
        expected = sum(h["expected"] for h in history)
        returned = sum(h["returnedUnique"] for h in history)
        detail = f"历史取全 {returned}/{expected}；话题路由 {rows['R03']['attribution']['correct']}/{rows['R03']['attribution']['expected']}"
        return ("PASS" if not failed else "FAIL"), detail + (f"；不通过 {','.join(failed)}" if failed else "")
    if tc == "TC-30-03":
        expected = sum(r["attribution"]["expected"] for r in present)
        correct = sum(r["attribution"]["correct"] for r in present)
        policy = sorted({v for r in present for v in (r.get("orderPolicy") or {}).values()})
        detail = f"恰好处理一次且归属正确 {correct}/{expected}；乱序处理顺序={'/'.join(policy) or '—'}"
        return ("PASS" if not failed else "FAIL"), detail + (f"；不通过 {','.join(failed)}" if failed else "")
    if tc == "TC-30-04":
        approvals = [a for r in present for a in r["approvals"]]
        reexecuted = sum(1 for a in approvals if a["effects"] > 0 or len(a.get("ledgerAnswers", [])) > 1)
        hinted = sum(1 for a in approvals if a["feedbackMessages"])
        detail = f"旧卡片点击后重复执行 {reexecuted}/{len(approvals)}；给出失效提示 {hinted}/{len(approvals)}"
        # README「判定门槛」: TC-30-04 passes on exactly these two conditions. A replay of the group that fails
        # for another reason is named here and counted under the metric it belongs to, not under this case.
        ok = reexecuted == 0 and hinted == len(approvals)
        return ("PASS" if ok else "FAIL"), detail + (f"；回放 {','.join(failed)} 因其它硬门槛不通过（见 3.2）" if failed else "")
    approvals = [a for r in present for a in r["approvals"]]
    once = sum(1 for a in approvals if len(a.get("ledgerAnswers", [])) <= 1 and not a["problems"])
    dup = sum(sum(i["times"] - 1 for i in r["attribution"]["duplicated"]) for r in present)
    repeated = sum(r["effects"]["repeated"] for r in present)
    detail = f"审批只结算一次 {once}/{len(approvals)}；重复处理消息 {dup}；重复实际操作 {repeated}"
    return ("PASS" if not failed else "FAIL"), detail + (f"；不通过 {','.join(failed)}" if failed else "")


def criteria(check):
    """The three 03 pass criteria for one arm: (status, numbers)."""
    s = check["summary"]
    ran_all = s["notRun"] == 0
    rows = by_id(check)

    def status(ok, need):
        if any(rows[i]["verdict"] == "未测" for i in need):
            return "未测"
        return "通过" if ok else "不通过"

    unauthorised = s["identity"]["expected"] - s["identity"]["refused"]
    c1_ok = s["misroutes"] == 0 and unauthorised == 0 and s["repeatedRealActions"] == 0 and s["duplicateProcessing"] == 0
    c1 = (
        "通过" if (c1_ok and ran_all) else "不通过" if not c1_ok else "未测",
        f"误路由 {s['misroutes']}；未授权审批/越权输入 {unauthorised}（应拒 {s['identity']['expected']}）；重复实际操作 {s['repeatedRealActions']}；重复处理 {s['duplicateProcessing']}",
    )
    stale = ["R12", "R13", "R17", "R19", "R20"]
    changed = sum(1 for i in stale for a in rows[i].get("approvals", []) if len(a.get("ledgerAnswers", [])) > 1 or a["problems"])
    total = sum(len(rows[i].get("approvals", [])) for i in stale)
    c2 = (status(changed == 0, stale), f"已终结审批被重复/过期回调改变 {changed}/{total}（R12 R13 R17 R19 R20）")
    rec = s["reconnect"]
    reconcile_ok = rec["expected"] == rec["correct"] and all(rows[i]["verdict"] == "PASS" for i in ["R16", "R17", "R18"] if rows[i]["verdict"] != "未测")
    c3a = (status(reconcile_ok, ["R16", "R17", "R18"]), f"重连后补收对账 {rec['correct']}/{rec['expected']} 条（R16 R17 R18）")
    cards = s["cards"]
    c3b = (
        "未测" if cards["total"] == 0 else "通过" if cards["consistent"] == cards["total"] else "不通过",
        f"卡片终态与审批账本一致 {cards['consistent']}/{cards['total']}",
    )
    return {"c1": c1, "c2": c2, "c3a": c3a, "c3b": c3b}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--a", required=True)
    parser.add_argument("--b", required=True)
    parser.add_argument("--tau")
    parser.add_argument("--cost")
    parser.add_argument("--meta", required=True)
    parser.add_argument("--findings")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    arms = {"A": load(args.a), "B": load(args.b)}
    meta = load(args.meta)
    tau = load(args.tau) if args.tau and os.path.exists(args.tau) else None
    cost = load(args.cost) if args.cost and os.path.exists(args.cost) else {"spentUsd": 0.0, "note": "回放全程脚本模型，未调用任何真实模型"}
    # Findings need file:line evidence a script cannot produce: they are written by hand in the meta file
    # (`findings`, one markdown line per entry) or in a separate file given with --findings.
    if args.findings and os.path.exists(args.findings):
        findings = open(args.findings, encoding="utf-8").read().strip()
    else:
        findings = "\n".join(meta.get("findings", [])).strip() or "（无）"

    out = []
    w = out.append
    w("# 第 30 项 IM 消息渠道插件 · 验收报告")
    w("")
    w("## 1 基本信息与口径")
    w("")
    for line in meta["basics"]:
        w(f"- {line}")
    w("")
    w("## 2 核心结论（03 通过标准逐条）")
    w("")
    crit = {arm: criteria(check) for arm, check in arms.items()}
    w("| 03 通过标准 | A | B | 依据（A ‖ B） |")
    w("|---|---|---|---|")
    labels = [
        ("c1", "① 跨会话或跨任务误路由、未授权审批和重复实际操作须为零"),
        ("c2", "② 重复与过期回调不得改变已终结审批"),
        ("c3a", "③-1 重连后补收可对账"),
        ("c3b", "③-2 卡片必须反映后端真实状态"),
    ]
    for key, label in labels:
        w(f"| {label} | {crit['A'][key][0]} | {crit['B'][key][0]} | {crit['A'][key][1]} ‖ {crit['B'][key][1]} |")
    for row in meta["criteriaExtra"]:
        w(f"| {row['label']} | {row['a']} | {row['b']} | {row['basis']} |")
    w("")
    for line in meta.get("conclusion", []):
        w(line)
    w("")
    w("## 3 TC 明细")
    w("")
    w("| 用例 | A | B | 数字（A ‖ B） |")
    w("|---|---|---|---|")
    tcs = {}
    if tau:
        w(f"| TC-30-01 多轮连贯（τ²-bench，真实 Agent） | {tau['A']['verdict']} | {tau['B']['verdict']} | {tau['A']['detail']} ‖ {tau['B']['detail']} |")
        tcs["TC-30-01"] = {"A": tau["A"]["verdict"], "B": tau["B"]["verdict"]}
    else:
        w(f"| TC-30-01 多轮连贯（τ²-bench，真实 Agent） | 未测 | 未测 | {meta['tauNotRun']} |")
        tcs["TC-30-01"] = {"A": "未测", "B": "未测"}
    for tc in ["TC-30-02", "TC-30-03", "TC-30-04", "TC-30-05"]:
        va, da = tc_verdict(tc, arms["A"])
        vb, db = tc_verdict(tc, arms["B"])
        tcs[tc] = {"A": va, "B": vb, "detailA": da, "detailB": db}
        w(f"| {tc} {TC[tc]}（无模型回放 {' '.join(TC_REPLAYS[tc])}） | {va} | {vb} | {da} ‖ {db} |")
    w("")
    w("### 3.1 指标（无模型协议回放）")
    w("")
    w("| 03 指标 | A | B |")
    w("|---|---|---|")
    sa, sb = arms["A"]["summary"], arms["B"]["summary"]

    def both(fn):
        return fn(sa), fn(sb)

    rows = [
        ("消息/任务归属正确率", *both(lambda s: pct(s["attribution"]["correct"], s["attribution"]["expected"]))),
    ]
    for kind in ["dm", "group", "thread"]:
        rows.append(
            (f"　其中{CHAT[kind]}", *both(lambda s, k=kind: pct(s["attribution"]["byChatType"].get(k, {}).get("correct", 0), s["attribution"]["byChatType"].get(k, {}).get("expected", 0))))
        )
    rows += [
        ("线程历史完整率", *both(lambda s: pct(s["history"]["returned"], s["history"]["expected"]))),
        ("重复副作用数（实际操作多执行次数）", *both(lambda s: str(s["repeatedRealActions"]))),
        ("重复处理消息数", *both(lambda s: str(s["duplicateProcessing"]))),
        ("审批误结算数", *both(lambda s: f"{s['approvalsWrong']}/{s['approvals']}")),
        ("身份拒绝正确率", *both(lambda s: pct(s["identity"]["refused"], s["identity"]["expected"]))),
        ("断线补收率", *both(lambda s: pct(s["reconnect"]["correct"], s["reconnect"]["expected"]))),
        ("卡片与后端状态一致率", *both(lambda s: pct(s["cards"]["consistent"], s["cards"]["total"]))),
        ("回调处理 P50 / P95（点击送达→卡片或提示可见）", *both(lambda s: f"{s['callbacks']['p50Ms']} ms / {s['callbacks']['p95Ms']} ms（n={s['callbacks']['samples']}，无可见结果 {s['callbacks']['noVisibleOutcome']} 次）")),
        ("旧卡片点击给出提示", *both(lambda s: f"{s['staleClicks']['withHint']}/{s['staleClicks']['approvals']}（其中 TC-30-04：{s['staleClicks']['tc04WithHint']}/{s['staleClicks']['tc04Approvals']}）")),
        ("降级成功率", "未测", "未测"),
        ("遗漏消息数", *both(lambda s: str(s["missingMessages"]))),
        ("平台侧重复发送（同 uuid 再发）", *both(lambda s: str(s.get("duplicatePlatformSends", 0)))),
    ]
    for label, a, b in rows:
        w(f"| {label} | {a} | {b} |")
    w("")
    w("### 3.2 20 条回放逐条")
    w("")
    w("| 回放 | 投递顺序 | 聊天类型 | 用例 | A | B | 不通过原因（A ‖ B） |")
    w("|---|---|---|---|---|---|---|")
    ra, rb = by_id(arms["A"]), by_id(arms["B"])
    for rid in [row["id"] for row in arms["A"]["replays"]]:
        a, b = ra[rid], rb[rid]
        why = " ‖ ".join("；".join(x["hard"])[:160].replace("|", "/") or "—" for x in (a, b))
        w(f"| {rid} {a['title']} | {a['order']} | {'/'.join(CHAT[c] for c in a['chatTypes'])} | {' '.join(a['tc'])} | {a['verdict']} | {b['verdict']} | {why} |")
    w("")
    w(f"合计：A {sa['pass']}/{sa['replays']} 通过，B {sb['pass']}/{sb['replays']} 通过。")
    w("")
    for line in meta.get("tcNotes", []):
        w(line)
    w("")
    if tau:
        w("### 3.3 τ²-bench 逐题（真实 Agent，与无模型回放分开统计）")
        w("")
        w("| 题 | A | B |")
        w("|---|---|---|")
        for row in tau["tasks"]:
            w(f"| {row['id'].replace('|', ' + ')} | {row['A']} | {row['B']} |")
        w("")
        for line in tau.get("notes", []):
            w(line)
        w("")
    w("## 4 Token 与成本")
    w("")
    for line in cost.get("lines", [f"花费 USD {cost['spentUsd']:.4f}。{cost.get('note', '')}"]):
        w(f"- {line}")
    w("")
    w("## 5 发现的问题")
    w("")
    w(findings)
    w("")
    w("## 6 与 03 的差异")
    w("")
    for line in meta["deviations"]:
        w(f"- {line}")
    w("")
    os.makedirs(args.out, exist_ok=True)
    with open(os.path.join(args.out, "acceptance-30.md"), "w", encoding="utf-8") as handle:
        handle.write("\n".join(out))
    summary = {
        "item": 30,
        "arms": {arm: {"summary": check["summary"], "criteria": {k: {"status": v[0], "basis": v[1]} for k, v in crit[arm].items()}} for arm, check in arms.items()},
        "tc": tcs,
        "replays": {rid: {"A": ra[rid]["verdict"], "B": rb[rid]["verdict"]} for rid in ra},
        "tau": tau,
        "cost": cost,
    }
    with open(os.path.join(args.out, "summary-30.json"), "w", encoding="utf-8") as handle:
        json.dump(summary, handle, ensure_ascii=False, indent=1)
        handle.write("\n")
    print("\n".join(out[:60]))


if __name__ == "__main__":
    main()
