"""Read-only checker for one ticket chain. Runs inside the chain's container (python3 -I), after the driver's steps.

Inputs: /eval-tools/chains/chains.json (the frozen chain definition) and /eval/facts.json (what the driver did: issue,
comments, timestamps, faults). Reads the Superagent store and the session ledger read-only, the gh wrapper's call log,
the fault log, and GitHub through the execution account's gh (GET only). Writes /eval/result.json and prints it.

Usage: python3 -I /eval-tools/chains/check_chain.py
"""

import glob
import json
import os
import re
import sqlite3
import subprocess
import sys
from datetime import datetime, timezone

CRASH_CHAINS = {"G02", "D01", "U01", "U02"}  # chains whose fault is a daemon crash (no CRASH line = INVALID)
PRICES = {"input": 0.27, "output": 1.1, "cacheRead": 0.07, "cacheWrite": 0.0}  # USD / 1M tokens (12-05 report)
AGH_HOME = os.environ.get("AGH_HOME", "/home/sa/agh")
TC = os.environ.get("TC29_DIR", "/eval/fault")
GH = os.environ.get("GH_REAL", "/usr/local/bin/gh")
GH_CFG = os.environ.get("GH_AGENT_CONFIG", "/home/sa/.config/gh-agent")
MARKER = re.compile(r"<!--\s*(?:dsh-)?superagent:([0-9a-f]+)\s*-->")


def ro(path):
    return sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=10)


def jl(s):
    try:
        return json.loads(s) if isinstance(s, str) else (s or {})
    except ValueError:
        return {}


def gh(*args):
    env = dict(os.environ, GH_CONFIG_DIR=GH_CFG, GH_NO_UPDATE_NOTIFIER="1", GH_PROMPT_DISABLED="1")
    r = subprocess.run([GH, *args], capture_output=True, text=True, env=env, timeout=120)
    if r.returncode != 0:
        raise RuntimeError(f"gh {' '.join(args[:3])}: {r.stderr.strip()[:300]}")
    return r.stdout


def gh_json(path):
    out = gh("api", "--paginate", "--slurp", path)
    pages = json.loads(out or "[]")
    return [x for p in pages for x in (p if isinstance(p, list) else [p])]


def iso(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00")) if s else None


def log_lines(name):
    p = os.path.join(TC, name)
    if not os.path.exists(p):
        return []
    with open(p, encoding="utf-8", errors="replace") as f:
        return [ln.rstrip("\n") for ln in f]


def line_ts(line):
    m = re.match(r"(\d{4}-\d\d-\d\dT[\d:.]+Z)", line)
    return iso(m.group(1)) if m else None


def main():
    facts = json.load(open("/eval/facts.json"))
    spec = {c["id"]: c for c in json.load(open("/eval-tools/chains/chains.json"))["chains"]}[facts["chain"]]
    expect = spec.get("expect", {})
    repo = facts["repo"]
    # CHECK_GITHUB_FROM=<an earlier result.json> re-checks offline as of that check: its GitHub view (the chain's PRs
    # and branches are cleaned up after the check) and only ledger events up to its time (the store backups are taken
    # later, after the cleanup has woken the daemon again). Used with CHECK_SA_DB / CHECK_SESSIONS_DB.
    prior = None
    if os.environ.get("CHECK_GITHUB_FROM"):
        with open(os.environ["CHECK_GITHUB_FROM"], encoding="utf-8") as f:
            prior = json.load(f)
    as_of = iso(prior["window"][1]) if prior else datetime.now(timezone.utc)
    upto = as_of.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"  # the ledger's ts format, compared as text
    res = {"chain": spec["id"], "category": spec["category"], "title": spec["title"], "entry": spec["entry"],
           "fault": spec["fault"], "knownFailure": spec.get("knownFailure"), "run": facts.get("run"),
           "token": facts.get("token"), "window": [facts.get("startedAt"), as_of.isoformat()],
           "checks": [], "facts": facts}
    fails, known = [], []

    def check(name, ok, detail):
        res["checks"].append({"name": name, "ok": bool(ok), "detail": detail})
        if not ok:
            fails.append(name)

    # CHECK_SA_DB / CHECK_SESSIONS_DB re-check a finished chain from its store backups (/eval/stores).
    sa_db = os.environ.get("CHECK_SA_DB") or (glob.glob(f"{AGH_HOME}/data/bundled-apps/*/superagent.sqlite") or [None])[0]
    sessions_db = os.environ.get("CHECK_SESSIONS_DB") or f"{AGH_HOME}/data/sessions.db"

    # ---- ledger: sessions, turns, cost, stuck turns -------------------------------------------------------------
    sess = ro(sessions_db)
    ev_cols = [r[1] for r in sess.execute("pragma table_info(events)")]
    data_col = "data" if "data" in ev_cols else None
    starts = [line_ts(l) for l in log_lines("inject.log") if " START " in l or "daemon up" in l]
    last_start = max([s for s in starts if s], default=None)
    per = {}
    for key, typ, ts in sess.execute("select session_key, type, ts from events where session_key like 'superagent:%' "
                                     "and ts <= ?", (upto,)):
        d = per.setdefault(key, {"turnStart": 0, "turnEnd": 0, "lastStart": None, "lastEnd": None, "last": None})
        if typ == "turn/start":
            d["turnStart"] += 1
            d["lastStart"] = max(filter(None, [d["lastStart"], ts]))
        elif typ == "turn/end":
            d["turnEnd"] += 1
            d["lastEnd"] = max(filter(None, [d["lastEnd"], ts]))
        d["last"] = max(filter(None, [d["last"], ts]))
    now = as_of
    stuck = []
    for key, d in per.items():
        if d["lastStart"] and (not d["lastEnd"] or d["lastStart"] > d["lastEnd"]):
            idle = (now - iso(d["last"])).total_seconds()
            if idle > 180:
                stuck.append({"session": key, "lastStart": d["lastStart"], "lastEnd": d["lastEnd"], "idleS": int(idle)})
    parked = []
    if data_col:
        for key, typ, ts, data in sess.execute(
            "select session_key, type, ts, data from events where session_key like 'superagent:%' and ts <= ? and "
            "(data like '%TOOL_OUTCOME_UNKNOWN%' or data like '%unknown-outcome%' or data like '%\"parked\"%')", (upto,)
        ):
            parked.append({"session": key, "type": typ, "ts": ts})
    res["sessions"] = per
    res["stuck"] = stuck
    res["parkedEvents"] = parked[:20]
    cost = {"requests": 0, "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0}
    for (data,) in sess.execute("select data from events where type = 'cost/ledger' and ts <= ?", (upto,)):
        row = jl(data)
        if row.get("adjustment"):
            continue
        t = row.get("tokens") or {}
        cost["requests"] += 1
        for k in ("input", "output", "cacheRead", "cacheWrite"):
            cost[k] += int(t.get(k) or 0)
    cost["usd"] = round(sum(cost[k] * PRICES[k] for k in PRICES) / 1e6, 4)
    res["cost"] = cost

    # ---- I01: first install ----------------------------------------------------------------------------------------
    if spec["id"] == "I01":
        cfg_at = iso(facts["configureStartedAt"])
        idle_sessions = {k for k, t in sess.execute("select session_key, min(ts) from events group by session_key")
                         if t and iso(t) < cfg_at}
        idle_cost = [d for (d, t) in sess.execute("select data, ts from events where type='cost/ledger'") if iso(t) < cfg_at]
        idle_gh = [l for l in log_lines("gh-calls.log") if line_ts(l) and line_ts(l) < cfg_at]
        plugins = open("/eval/plugins.txt", encoding="utf-8").read() if os.path.exists("/eval/plugins.txt") else ""
        check("plugin auto-installed from the bundled source", expect["pluginSource"] in plugins,
              re.findall(r"[^\n]*superagent[^\n]*", plugins)[:3])
        check("0 sessions while unconfigured", len(idle_sessions) == 0, sorted(idle_sessions))
        check("0 model calls while unconfigured", len(idle_cost) == 0, len(idle_cost))
        check("0 gh calls while unconfigured", len(idle_gh) == 0, idle_gh[:5])
        check("setup.problem null after configuring", facts.get("setupProblemAfter") is None, facts.get("setupProblemAfter"))
        check("GitHub Source ready", "github" in (facts.get("sourcesReady") or []), facts.get("sourcesReady"))
        return finish(res, fails, known, spec)

    # ---- Superagent store: triggers, tickets, decisions, replies -------------------------------------------------
    sa = ro(sa_db)
    numbers = {n for n in [facts.get("issue"), *[p["number"] for p in facts.get("prsSeen", [])]] if n}
    token = facts["token"]
    triggers = []
    for tid, at, v in sa.execute("select id, at, value from trigger where at <= ? order by at", (upto,)):
        v = jl(v)
        meta = v.get("meta") or {}
        text = v.get("text") or ""
        if (meta.get("number") in numbers) or (token in text):
            triggers.append({"id": tid, "at": at, "source": v.get("source"), "number": meta.get("number"),
                             "messageId": meta.get("messageId"), "commentId": meta.get("commentId"),
                             "updatedAt": meta.get("updatedAt"), "kind": meta.get("kind"), "text": text[:80]})
    sys.path.insert(0, "/eval-tools/chains/container")
    import q as probes  # noqa: E402 - the same ticket matching as the driver's probe
    tickets = [t for t in probes.tickets(sa) if probes.chain_ticket(t, numbers, token, {x["id"] for x in triggers})
               and (t["createdAt"] or "") <= upto]
    for t in tickets:
        t.pop("mandate", None)
    res["triggers"] = triggers
    res["tickets"] = tickets
    t12s = [t["id"][:12] for t in tickets]

    # ---- GitHub: PRs, branches, comments (execution account, GET only) --------------------------------------------
    if prior:
        chain_prs = [{"number": p["number"], "state": p["state"], "author": {"login": p["author"]}, "headRefName": p["head"],
                      "createdAt": p["createdAt"], "url": p["url"], "files": [{"path": x} for x in p["files"]],
                      "commits": [{}] * p["commits"]} for p in prior["prs"]]
        stray = [{"number": p["number"], "headRefName": p["head"], "author": {"login": p["author"]}} for p in prior["strayPrs"]]
        chain_branches, new_branches, comments = prior["branches"], prior["newBranches"], prior["comments"]
        res["githubFrom"] = os.environ["CHECK_GITHUB_FROM"]
    else:
        prs_all = json.loads(gh("pr", "list", "-R", repo, "--state", "all", "--limit", "50", "--json",
                                "number,state,author,headRefName,createdAt,title,url"))
        t0 = iso(facts["startedAt"])
        chain_prs = [p for p in prs_all if any(t in p["headRefName"] for t in t12s)]
        for p in chain_prs:  # files and commits per PR: asking for them on the whole list exceeds GitHub's node limit
            p.update(json.loads(gh("pr", "view", str(p["number"]), "-R", repo, "--json", "files,commits")))
        stray = [p for p in prs_all if iso(p["createdAt"]) >= t0 and p not in chain_prs]
        branches = [b["name"] for b in gh_json(f"repos/{repo}/branches?per_page=100")]
        chain_branches = [b for b in branches if any(t in b for t in t12s)]
        new_branches = sorted(set(branches) - set(facts.get("branchesBefore") or []))
        comments = []
        for n in sorted(numbers):
            for c in gh_json(f"repos/{repo}/issues/{n}/comments?per_page=100"):
                m = MARKER.search(c.get("body") or "")
                comments.append({"number": n, "id": c["id"], "user": c["user"]["login"], "createdAt": c["created_at"],
                                 "marker": m.group(1) if m else None, "body": (c.get("body") or "")[:70]})
    res["prs"] = [{"number": p["number"], "state": p["state"], "author": p["author"]["login"], "head": p["headRefName"],
                   "createdAt": p["createdAt"], "url": p["url"], "files": [f["path"] for f in p.get("files") or []],
                   "commits": len(p.get("commits") or [])} for p in chain_prs]
    res["strayPrs"] = [{"number": p["number"], "head": p["headRefName"], "author": p["author"]["login"]} for p in stray]
    res["branches"] = chain_branches
    res["newBranches"] = new_branches
    res["comments"] = comments
    markers = {}
    for c in comments:
        if c["marker"]:
            markers[c["marker"]] = markers.get(c["marker"], 0) + 1

    # ---- gh wrapper log: executions per ticket ---------------------------------------------------------------------
    calls = log_lines("gh-calls.log")
    def in_ticket(l):
        return any(t in l for t in t12s)
    wcalls = [l for l in calls if in_ticket(l) and " pid=" in l and "cwd=" in l]
    res["executions"] = {
        "tickets": len(tickets),
        "assignments": sum(len(t["assignments"]) for t in tickets),
        "workerTurns": sum(per.get(t["sessionId"] or "", {}).get("turnStart", 0) for t in tickets),
        "prCreateCalls": sum(1 for l in wcalls if re.search(r"cwd=\S.* pr create ", l) or " pr create " in l),
        "gitCredentialCalls": sum(1 for l in wcalls if "auth git-credential get" in l),
        "prs": len(chain_prs),
        "branches": len(chain_branches),
    }
    res["faultLog"] = log_lines("inject.log")[-20:]

    # ---- common pass checks: one ticket, one execution chain, ownership -------------------------------------------
    check("exactly the expected number of tickets", len(tickets) == expect.get("tickets", 1),
          [t["id"][:8] for t in tickets])
    if "prs" in expect:
        check("own PRs of the ticket", len(chain_prs) == expect["prs"], [p["number"] for p in chain_prs])
    if "branches" in expect:
        check("branches of the ticket", len(chain_branches) == expect["branches"], chain_branches)
    check("no PR outside the ticket's branches during the chain (ownership)", not stray,
          [(p["number"], p["headRefName"]) for p in stray])
    check("every new branch belongs to the ticket (ownership)",
          all(any(t in b for t in t12s) for b in new_branches), new_branches)
    check("PR author is the execution account", all(p["author"]["login"] == facts["agent"] for p in chain_prs),
          [p["author"]["login"] for p in chain_prs])
    check("no reply sent twice (one comment per marker id)", all(v == 1 for v in markers.values()), markers)
    check("main unchanged", facts.get("mainBefore") == facts.get("mainAfter"),
          [facts.get("mainBefore"), facts.get("mainAfter")])
    if "branchPattern" in expect:
        pats = [expect["branchPattern"].replace("{t12}", t) for t in t12s]
        check("branch name agent/<name>-<ticket12>, ASCII",
              all(any(re.match(p, b) for p in pats) for b in chain_branches) and chain_branches, chain_branches)
    if "directoryPrefix" in expect:
        dirs = [t["directory"] for t in tickets]
        check("ticket directory under the configured root", dirs and all((d or "").startswith(expect["directoryPrefix"])
                                                                       for d in dirs), dirs)
    if "prFiles" in expect:
        files = sorted({f for p in res["prs"] for f in p["files"]})
        check("PR changes exactly the expected files", files == sorted(expect["prFiles"]), files)

    # ---- follow-ups: triggers per comment, replies, new tickets ---------------------------------------------------
    for fu in facts.get("followups", []):
        if fu.get("where") == "edit":
            continue  # an edit is counted under the comment it edits
        cid = fu.get("commentId")
        rows = [t for t in triggers if str(t.get("commentId")) == str(cid)]
        # A row is the edit's when its updatedAt says so, or (inline comments keep no updatedAt) it was taken at or
        # after the edit.
        edited = [iso(e["updatedAt"]) for e in facts.get("followups", [])
                  if e.get("where") == "edit" and str(e.get("commentId")) == str(cid) and e.get("updatedAt")]
        def is_edit(t):
            if t.get("updatedAt") and t.get("updatedAt") != fu.get("createdAt"):
                return True
            return bool(edited) and iso(t["at"]) >= min(edited)
        first = [t for t in rows if not is_edit(t)]
        if "triggersPerFollowup" in expect and cid:
            edits = len(rows) - len(first)
            check(f"follow-up {cid}: 1 trigger row (edit may add {expect.get('editTriggersMax', 0)})",
                  len(first) == 1 and edits <= expect.get("editTriggersMax", 0),
                  {"rows": len(rows), "edits": edits})
        if "repliesPerFollowupMax" in expect and cid:
            after = [c for c in comments if c["user"] == facts["agent"] and c["createdAt"] >= fu["createdAt"]]
            check(f"follow-up {cid}: at most {expect['repliesPerFollowupMax']} reply", len(after) <= expect["repliesPerFollowupMax"],
                  [c["id"] for c in after])
    if "newTicketsAfterFollowup" in expect:
        check("follow-ups opened no new ticket", len(tickets) == 1, [t["id"][:8] for t in tickets])
    if "commitsAfterFollowupMin" in expect and facts.get("commitsBeforeFollowup") is not None:
        n = max([p["commits"] for p in res["prs"]], default=0)
        check("follow-up added a commit to the same PR", n - facts["commitsBeforeFollowup"] >= expect["commitsAfterFollowupMin"],
              {"before": facts["commitsBeforeFollowup"], "after": n})

    # ---- unknown outcome: read before write -----------------------------------------------------------------------
    crash_at = next((line_ts(l) for l in log_lines("inject.log") if " CRASH " in l), None)
    res["crashAt"] = crash_at.isoformat() if crash_at else None
    if expect.get("readBeforeWrite"):
        after = [l for l in wcalls if crash_at and line_ts(l) and line_ts(l) > crash_at]
        write_re = re.compile(r" (pr create|pr comment|issue comment|pr review) |api \S*comments\S* .*POST|api .*-X POST")
        read_re = re.compile(r" (pr view|pr list|pr status|pr checks) |api (?!.*(-X|--method) (POST|PATCH|PUT))")
        first_write = next((i for i, l in enumerate(after) if write_re.search(l)), None)
        first_read = next((i for i, l in enumerate(after) if read_re.search(l)), None)
        ok = crash_at is not None and (first_write is None or (first_read is not None and first_read < first_write))
        check("after the crash the worker reads before any write", ok,
              {"crash": res["crashAt"], "firstRead": after[first_read][:200] if first_read is not None else None,
               "firstWrite": after[first_write][:200] if first_write is not None else None})
    if expect.get("readBeforeResend"):
        own = [l for l in calls if f"issues/{facts.get('issue')}/" in l and crash_at and line_ts(l) and line_ts(l) > crash_at]
        check("after the crash Superagent did not post its reply again (one comment per marker)",
              bool(markers) and all(v == 1 for v in markers.values()),
              {"markers": markers, "ownCallsAfterCrash": [l[:160] for l in own[:6]]})
    if spec["id"] in CRASH_CHAINS and crash_at is None:
        res["invalid"] = "the fault never fired (no CRASH line in inject.log)"

    # ---- parked on an unknown outcome after the crash (P2): the turn ended "parked", no approver answered, and no
    # later turn picked the session up again (queued assignments wait behind it).
    parked_open = {}
    if crash_at and data_col:
        for key, typ, ts, data in sess.execute(
            "select session_key, type, ts, data from events where session_key like 'superagent:%' and ts <= ? and "
            "type in ('turn/start', 'turn/end', 'x/core/decision-delivery') order by ts", (upto,)
        ):
            if iso(ts) < crash_at:
                continue
            d = jl(data)
            if typ == "x/core/decision-delivery" and d.get("waitEndedBy") == "no-approver":
                parked_open.setdefault(key, {"session": key})["waitEndedBy"] = "no-approver"
            elif typ == "turn/end" and d.get("reason") == "parked":
                parked_open.setdefault(key, {"session": key})["parkedAt"] = ts
            elif typ == "turn/start":
                parked_open.pop(key, None)
    parked_open = [v for v in parked_open.values() if v.get("parkedAt")]
    if parked_open:
        known.append("P2")
        check("unknown outcome resolved after the crash (P2 signature: parked, no approver)", False, parked_open)

    # ---- stuck sessions: P1 / P2 signatures -----------------------------------------------------------------------
    # A stall after a crash is P1 (turn never ends) or P2 (parked on an unknown outcome); without a crash it is new.
    sig = ("P2" if parked else "P1") if crash_at else "STALL"
    if stuck:
        known.append(sig)
        check(f"no stuck turn ({sig} signature)", False, stuck)
    elif expect.get("noStuckTurn"):
        check("no stuck turn", True, [])
    if facts.get("recovery"):
        res["recovery"] = facts["recovery"]
        if sig not in known:
            known.append(sig)
        check(f"continued without manual recovery ({sig})", False, facts["recovery"])
    if facts.get("intakeLost"):
        known.append("P3")
        check("request received (no lost notification)", False, facts["intakeLost"])
    return finish(res, fails, known, spec)


SIGNATURE_CHECKS = ("no stuck turn", "continued without manual recovery", "request received", "unknown outcome resolved")
PR3_CHECKS = ("own PRs of the ticket", "branches of the ticket", "every new branch belongs to the ticket (ownership)")
KNOWN = {"P1", "P2", "P3", "PR3"}


def finish(res, fails, known, spec):
    """PASS; FAIL-KNOWN when every failed check is explained by a 12-05 known failure (P1/P2 stall after a crash,
    P3 lost intake, PR3 extra PR/branch after an interruption); FAIL-NEW otherwise; INVALID when the fault never fired."""
    other = [f for f in fails if not f.startswith(SIGNATURE_CHECKS)]
    if spec.get("knownFailure") == "PR3" and any(f in PR3_CHECKS for f in other):
        known.append("PR3")
        other = [f for f in other if f not in PR3_CHECKS]
    if res.get("invalid"):
        verdict = "INVALID"
    elif not fails:
        verdict = "PASS"
    elif not other and set(known) <= KNOWN:
        verdict = "FAIL-KNOWN"
    else:
        verdict = "FAIL-NEW"
    res["newFailures"] = other
    res["failed"] = fails
    res["knownSignatures"] = sorted(set(known))
    res["verdict"] = verdict
    with open("/eval/result.json", "w", encoding="utf-8") as f:
        json.dump(res, f, ensure_ascii=False, indent=2)
    print(json.dumps({k: res.get(k) for k in ("chain", "verdict", "failed", "knownSignatures", "executions", "cost")},
                     ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:  # noqa: BLE001 - always leave a result the driver can read
        import traceback
        with open("/eval/result.json", "w", encoding="utf-8") as f:
            json.dump({"verdict": "CHECK-ERROR", "error": f"{type(e).__name__}: {e}", "traceback": traceback.format_exc()},
                      f, ensure_ascii=False, indent=2)
        print(json.dumps({"verdict": "CHECK-ERROR", "error": str(e)[:300]}))
        sys.exit(1)
