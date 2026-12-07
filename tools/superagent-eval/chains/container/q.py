"""Read-only probes the driver polls during a chain (runs in the container: python3 -I q.py <probe> [args]).

  tickets <issue|-> <token>   tickets whose thread is github:<issue> or whose title/mandate holds <token>
  triggers <issue|-> <token>  trigger rows of the issue (meta.number) or holding <token>
  polls                       times of the GitHub Source's notification polls (from the gh wrapper log)
  turns <session key>         turn/start and turn/end counts and the last event time of one session
  busy                        Superagent sessions with a turn open (start after the last end)
  cost                        model requests, tokens and USD from the ledger's cost/ledger rows
  crashes                     CRASH / START lines of the fault log
Prints one JSON value.
"""

import glob
import json
import os
import sqlite3
import sys

AGH_HOME = os.environ.get("AGH_HOME", "/home/sa/agh")
TC = os.environ.get("TC29_DIR", "/eval/fault")
PRICES = {"input": 0.27, "output": 1.1, "cacheRead": 0.07, "cacheWrite": 0.0}


def ro(path):
    return sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=10)


def sa():
    p = (glob.glob(f"{AGH_HOME}/data/bundled-apps/*/superagent.sqlite") or [None])[0]
    return ro(p) if p else None


def jl(s):
    try:
        return json.loads(s)
    except (TypeError, ValueError):
        return {}


def lines(name):
    p = os.path.join(TC, name)
    return open(p, encoding="utf-8", errors="replace").read().splitlines() if os.path.exists(p) else []


def tickets(db):
    """Stored tickets with the fields the driver and the checker use (the store keeps threads in channels/follows)."""
    out = []
    for tid, opened, v in db.execute("select id, open, value from ticket"):
        v = jl(v)
        threads = [c.get("thread") for c in v.get("channels") or []] + [f.get("thread") for f in v.get("follows") or []]
        out.append({"id": tid, "open": opened, "title": v.get("title") or "", "threads": [t for t in threads if t],
                    "triggerIds": (v.get("origin") or {}).get("triggerIds") or [],
                    "mandate": json.dumps(v.get("mandate") or {}, ensure_ascii=False),
                    "sessionId": f"superagent:worker:{tid}", "directory": (v.get("execution") or {}).get("directory"),
                    "branchName": (v.get("execution") or {}).get("name"), "createdAt": v.get("createdAt"),
                    "assignments": [{"id": a.get("id"), "state": a.get("state"), "report": (a.get("report") or {}).get("state"),
                                     "createdAt": a.get("createdAt"), "startedAt": a.get("startedAt"),
                                     "idleAt": a.get("idleAt")} for a in v.get("assignments") or []]})
    return out


def chain_ticket(t, numbers, token, trigger_ids):
    return (any(th in {f"github:{n}" for n in numbers} for th in t["threads"]) or bool(set(t["triggerIds"]) & trigger_ids)
            or token in t["title"] or token in t["mandate"])


def main(argv):
    probe = argv[0]
    if probe in ("tickets", "triggers"):
        numbers = set() if argv[1] == "-" else {int(n) for n in argv[1].split(",") if n}
        token = argv[2]
        db = sa()
        if db is None:
            return []
        trig = []
        for tid, at, v in db.execute("select id, at, value from trigger order by at"):
            v = jl(v)
            meta = v.get("meta") or {}
            if meta.get("number") in numbers or token in (v.get("text") or ""):
                trig.append({"id": tid, "at": at, "commentId": meta.get("commentId"), "number": meta.get("number"),
                             "updatedAt": meta.get("updatedAt"), "text": (v.get("text") or "")[:60]})
        if probe == "triggers":
            return trig
        return [t for t in tickets(db) if chain_ticket(t, numbers, token, {x["id"] for x in trig})]
    if probe == "polls":
        return [l.split(" ")[0] for l in lines("gh-calls.log") if "notifications?all=true" in l]
    if probe == "turns":
        db = ro(f"{AGH_HOME}/data/sessions.db")
        r = db.execute("select sum(type='turn/start'), sum(type='turn/end'), max(ts), "
                       "max(case when type='turn/start' then ts end), max(case when type='turn/end' then ts end) "
                       "from events where session_key = ?", (argv[1],)).fetchone()
        return {"starts": r[0] or 0, "ends": r[1] or 0, "last": r[2], "lastStart": r[3], "lastEnd": r[4]}
    if probe == "busy":
        db = ro(f"{AGH_HOME}/data/sessions.db")
        out = []
        for key, ls, le, last in db.execute(
                "select session_key, max(case when type='turn/start' then ts end), "
                "max(case when type='turn/end' then ts end), max(ts) from events "
                "where session_key like 'superagent:%' group by session_key"):
            if ls and (not le or ls > le):
                out.append({"session": key, "lastStart": ls, "last": last})
        return out
    if probe == "cost":
        db = ro(f"{AGH_HOME}/data/sessions.db")
        c = {"requests": 0, "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0}
        for (d,) in db.execute("select data from events where type = 'cost/ledger'"):
            row = jl(d)
            if row.get("adjustment"):
                continue
            c["requests"] += 1
            for k in PRICES:
                c[k] += int((row.get("tokens") or {}).get(k) or 0)
        c["usd"] = round(sum(c[k] * PRICES[k] for k in PRICES) / 1e6, 4)
        return c
    if probe == "crashes":
        return [l for l in lines("inject.log") if " CRASH " in l or " START " in l or "daemon up" in l]
    raise SystemExit(f"unknown probe {probe}")


if __name__ == "__main__":
    print(json.dumps(main(sys.argv[1:]), ensure_ascii=False))
