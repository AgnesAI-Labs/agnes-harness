"""Driver for the #29 12 isolated ticket chains (see chains.json and the README section "12 条隔离工单链").

Runs on the machine where `gh` is signed in as the REQUESTER (an account on the allowed list). Every chain gets its own
container through DX (dx.sh, locally or over ssh), its own issue or Feishu message, its own ticket; the driver plays
the requester, injects the chain's fault, waits, runs the read-only checker in the container, saves the evidence and
cleans up what the chain created on GitHub (closes its PRs and issue, deletes its branches; never merges).

  python3 -I run_chains.py <run-id> <chain|github|feishu|all>...   [--keep] [--feishu-wait SECONDS]
                                                                    [--attach <issue>: re-attach to the first chain's
                                                                     running container and existing issue]

Environment: DX (default: dx.sh next to this file), SA_REPO, SA_AGENT, REQ_GH (requester gh, default gh),
SA_ALLOWED_GITHUB / SA_ALLOWED_FEISHU (JSON lists for the policy), SA_FEISHU_CHAT_HINT, MODEL_BASE_URL, MODEL_ID,
COST_STOP_USD (stop before a chain once the run has spent this much; default 4.5), CHAINS_OUT (local copy of results).
"""

import json
import os
import re
import shlex
import subprocess
import sys
import time
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
SPEC = json.load(open(os.path.join(HERE, "chains.json"), encoding="utf-8"))
CHAINS = {c["id"]: c for c in SPEC["chains"]}
DX = shlex.split(os.environ.get("DX", os.path.join(HERE, "dx.sh")))
REMOTE = DX[0] == "ssh"
REPO = os.environ.get("SA_REPO", "lookfree/superagent-sandbox")
REQ_GH = shlex.split(os.environ.get("REQ_GH", "gh"))
ALLOWED_GITHUB = json.loads(os.environ.get("SA_ALLOWED_GITHUB", '[{"id": "lookfree"}]'))
ALLOWED_FEISHU = json.loads(os.environ.get("SA_ALLOWED_FEISHU", "[]"))
MODEL = {"providerId": "openai-compatible", "baseUrl": os.environ.get("MODEL_BASE_URL", "https://agrouter-test.agnes-ai.com/v1"),
         "model": os.environ.get("MODEL_ID", "deepseek-v4.1-flash-1017"), "accountId": "eval-gw"}
PREPARE = 'git clone "https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git" repo'
COST_STOP = float(os.environ.get("COST_STOP_USD", "4.5"))
STALL_S = 300


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def say(*a):
    print(now(), *a, flush=True)


def run(cmd, input=None, check=True, timeout=600):
    r = subprocess.run(cmd, input=input, capture_output=True, text=True, timeout=timeout,
                       **({} if input is not None else {"stdin": subprocess.DEVNULL}))
    if check and r.returncode != 0:
        raise RuntimeError(f"{' '.join(cmd[:6])}… rc={r.returncode}: {(r.stderr or r.stdout).strip()[-800:]}")
    return r


class CheckError(RuntimeError):
    pass


class SetupError(RuntimeError):
    """The daemon's plugin runtime failed before the chain created anything (an environment failure, e.g. a worker
    start that timed out on a loaded host). The chain is set aside and run once more."""


class Chain:
    def __init__(self, run_id, spec, out_root, keep, feishu_wait):
        self.run_id, self.spec, self.id = run_id, spec, spec["id"]
        self.token = f"{self.id}-{run_id}"
        self.out = os.path.join(out_root, run_id, self.id)
        os.makedirs(self.out, exist_ok=True)
        self.keep, self.feishu_wait = keep, feishu_wait
        self.attach = None
        self.finalize_only = False
        self.facts = {"chain": self.id, "run": run_id, "token": self.token, "repo": REPO, "followups": [], "prsSeen": []}

    # ---- plumbing -------------------------------------------------------------------------------------------------
    def dx(self, *args, input=None, check=True, timeout=600):
        args = [str(a) for a in args]
        cmd = DX + ([shlex.quote(a) for a in args] if REMOTE else args)
        return run(cmd, input=input, check=check, timeout=timeout)

    def cx(self, *cmd, input=None, check=True, timeout=600):
        return self.dx("exec", self.run_id, self.id, *cmd, input=input, check=check, timeout=timeout).stdout

    def q(self, probe, *args):
        return json.loads(self.cx("python3", "-I", "/eval-tools/chains/container/q.py", probe, *args) or "null")

    def put(self, name, text):
        with open(os.path.join(self.out, name), "w", encoding="utf-8") as f:
            f.write(text)
        self.dx("put", self.run_id, self.id, name, input=text)

    def flag(self, point, content):
        self.cx("sh", "-c", f"cat > /eval/fault/flags/{point}", input=content)
        say(self.id, "armed flag", point, content.replace("\n", " | "))

    def gh(self, *args, timeout=120):
        return run(REQ_GH + list(args), timeout=timeout).stdout

    def gh_json(self, *args):
        return json.loads(self.gh(*args) or "null")

    def fmt(self, text):
        return (text.replace("{token}", self.token).replace("{agent}", self.facts.get("agent", ""))
                .replace("{repo}", REPO).replace("{issue}", str(self.facts.get("issue", ""))))

    # ---- repository state -----------------------------------------------------------------------------------------
    def main_sha(self):
        return self.gh("api", f"repos/{REPO}/commits/main", "--jq", ".sha").strip()

    def branches(self):
        return [b for b in self.gh("api", "--paginate", f"repos/{REPO}/branches?per_page=100", "--jq", ".[].name").split()]

    def chain_prs(self, t12):
        prs = self.gh_json("pr", "list", "-R", REPO, "--state", "all", "--limit", "40", "--json",
                           "number,state,headRefName,headRefOid,createdAt,commits,author")
        return [p for p in prs if t12 in p["headRefName"]]

    # ---- daemon state ---------------------------------------------------------------------------------------------
    def numbers(self):
        ns = [self.facts.get("issue")] + [p["number"] for p in self.facts.get("prsSeen", [])]
        return ",".join(str(n) for n in ns if n) or "-"

    def tickets(self):
        return self.q("tickets", self.numbers(), self.token)

    def last_event(self):
        busy = self.q("busy")
        return busy

    def wait(self, what, fn, timeout, every=15, stall_check=True):
        """Polls fn() until it returns a truthy value; on a stall (no Superagent event for STALL_S while waiting) runs
        the recovery ladder once per rung and records it. Returns the value or None on timeout."""
        t0 = time.time()
        rung = 0
        last_progress, last_seen = time.time(), None
        while time.time() - t0 < timeout:
            v = fn()
            if v:
                return v
            if stall_check:
                seen = self.cx("sh", "-c", ". /eval-tools/chains/container/env.sh; sqlite3 -readonly \"$SESSIONS_DB\" "
                               "\"select max(ts) from events where session_key like 'superagent:%'\"", check=False).strip()
                if seen != last_seen:
                    last_seen, last_progress = seen, time.time()
                elif time.time() - last_progress > STALL_S:
                    busy = self.q("busy")
                    step = ["toggle", "restart"][rung] if rung < 2 else None
                    say(self.id, f"stalled while waiting for {what}: no session event since {seen}; busy={busy}; recovery={step}")
                    rec = {"waitingFor": what, "lastEvent": seen, "busy": busy, "at": now(), "step": step}
                    self.facts.setdefault("recovery", []).append(rec)
                    if step is None:
                        return None
                    self.recover(step)
                    rung += 1
                    last_progress = time.time()
            time.sleep(every)
        return None

    def recover(self, step):
        if step == "toggle":
            out = self.cx("/eval-tools/chains/container/toggle.sh", "disable", check=False)
            time.sleep(5)
            out += self.cx("/eval-tools/chains/container/toggle.sh", "enable", check=False)
        else:
            out = self.cx("/eval-tools/chains/container/restart.sh", f"recovery-{self.id}", check=False)
        say(self.id, "recovery", step, out.strip().replace("\n", " | ")[:300])

    def settle(self, quiet=60, timeout=900):
        """Waits until no Superagent session has a turn open for `quiet` seconds."""
        since = [None]

        def idle():
            if self.q("busy"):
                since[0] = None
                return False
            since[0] = since[0] or time.time()
            return time.time() - since[0] >= quiet
        return self.wait("settle", idle, timeout, every=15)

    # ---- chain steps ----------------------------------------------------------------------------------------------
    def config(self):
        cfg = {"model": MODEL, "repository": REPO, "githubCli": "/home/sa/bin/gh-agent", "allowedGithub": ALLOWED_GITHUB,
               "prepare": PREPARE}
        if self.spec.get("executorDirectory"):
            cfg["executorDirectory"] = self.spec["executorDirectory"]
        if self.spec["entry"] == "feishu":
            cfg["feishu"] = {"cli": "/home/sa/bin/lark-cli-superagent", "allowed": ALLOWED_FEISHU}
        return cfg

    def up(self):
        self.facts["startedAt"] = now()
        self.facts["mainBefore"] = self.main_sha()
        self.facts["branchesBefore"] = self.branches()
        say(self.id, "up; main", self.facts["mainBefore"][:10])
        self.dx("up", self.run_id, self.id, timeout=300)
        if self.spec.get("executorDirectory"):
            self.cx("mkdir", "-p", self.spec["executorDirectory"])
        self.cx("sh", "-c", "cat > /eval/chain-config.json", input=json.dumps(self.config(), ensure_ascii=False, indent=1))
        self.facts["agent"] = self.cx("sh", "-c", "GH_CONFIG_DIR=/home/sa/.config/gh-agent gh api user --jq .login").strip()

    def plugin_state(self):
        """'<actual> <actualReason>' of the Superagent plugin, plus the runtime audit's worker start failures."""
        st = self.cx("sh", "-c", ". /eval-tools/chains/container/env.sh; cd \"$AGH_BUILD\" && node agnes.mjs plugins list "
                     "--json 2>/dev/null | jq -r '.packages[] | select(.id==\"@agnes/superagent\") | "
                     "\"\\(.actual) \\(.actualReason // \"\")\"'", check=False).strip()
        audit = self.cx("sh", "-c", "grep -h -E 'start_failed|tree.reverted' /home/sa/agh/data/audit/runtime.jsonl "
                        "2>/dev/null | cut -c1-200", check=False).strip()
        return st or "unknown", audit

    def configure(self):
        st = self.wait("the Superagent plugin to start",
                       lambda: self.plugin_state()[0].split()[0] in ("running", "failed") and self.plugin_state(), 300,
                       every=5, stall_check=False)
        if not st or st[0].startswith("failed"):
            raise SetupError(f"Superagent plugin before configure: {st}")
        self.facts["configureStartedAt"] = now()
        r = self.dx("configure", self.run_id, self.id, check=False, timeout=600)
        self.put("configure.log", r.stdout + r.stderr)
        problem = re.findall(r"done setup\.problem (.*)", r.stdout)
        self.facts["setupProblemAfter"] = json.loads(problem[-1]) if problem else "unknown"
        src = re.findall(r"sources (\[.*\])", r.stdout)
        self.facts["sourcesReady"] = [s for s, st in json.loads(src[-1]) if st == "ready"] if src else []
        self.facts["sourcesState"] = json.loads(src[-1]) if src else []
        say(self.id, "configured; setup.problem", self.facts["setupProblemAfter"], "sources", self.facts["sourcesState"])
        if r.returncode != 0:
            st = self.plugin_state()
            if st[0].startswith("failed"):
                raise SetupError(f"configure failed: Superagent plugin {st}")
            raise RuntimeError(f"configure failed rc={r.returncode}; see {self.out}/configure.log")

    def set_aside(self, label, reason):
        """Records a setup failure, removes the container and moves the attempt's evidence to _aborted/."""
        self.facts["setupFailure"] = {"at": now(), "reason": reason}
        self.put("facts.json", json.dumps(self.facts, ensure_ascii=False, indent=1))
        self.put("result.json", json.dumps({"chain": self.id, "verdict": "INVALID-SETUP", "reason": reason},
                                           ensure_ascii=False, indent=1))
        self.dx("down", self.run_id, self.id, check=False)
        self.dx("set-aside", self.run_id, self.id, label, check=False)
        dest = os.path.join(os.path.dirname(self.out), "_aborted", f"{self.id}-{label}")
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        if os.path.exists(dest):  # an earlier attempt with the same label was set aside already
            dest += time.strftime("-%H%M%S", time.gmtime())
        os.rename(self.out, dest)
        say(self.id, "set aside", label, "->", dest)

    def after_poll(self):
        """Returns right after the GitHub Source's next notification poll (the best moment to open an issue: P3)."""
        n0 = len(self.q("polls"))
        self.wait("a notification poll", lambda: len(self.q("polls")) > n0, 150, every=2, stall_check=False)
        time.sleep(3)

    def wait_ticket(self, timeout):
        return self.wait("the ticket", lambda: (self.tickets() or [None])[0], timeout, every=10, stall_check=False)

    def open_issue(self):
        self.after_poll()
        url = self.gh("issue", "create", "-R", REPO, "--title", self.fmt(self.spec["issue"]["title"]),
                      "--body", self.fmt(self.spec["issue"]["body"])).strip().splitlines()[-1]
        self.facts["issue"] = int(url.rstrip("/").split("/")[-1])
        self.facts["issueCreatedAt"] = now()
        say(self.id, "issue", url)

    def comment(self, number, body):
        c = self.gh_json("api", f"repos/{REPO}/issues/{number}/comments", "-f", f"body={body}")
        return {"commentId": c["id"], "createdAt": c["created_at"], "url": c["html_url"]}

    def github_entry(self):
        self.open_issue()
        arm = self.spec.get("arm", {})
        if arm.get("reply"):
            self.flag("reply", f"{arm['reply']}\nscope={self.fmt(arm['replyScope'])}\n")
        t = self.wait_ticket(300)
        if not t:
            trig = self.q("triggers", str(self.facts["issue"]), self.token)
            self.facts["intakeLost"] = {"issue": self.facts["issue"], "triggers": len(trig), "waitedS": 300}
            say(self.id, "no ticket after 300 s (triggers:", len(trig), ") - P3 suspected; resending as a comment")
            self.after_poll()
            self.facts["intakeRetry"] = self.comment(self.facts["issue"], self.fmt(self.spec["issue"]["body"]))
            t = self.wait_ticket(420)
        if not t:
            raise RuntimeError("no ticket for the chain's request")
        return t

    def feishu_entry(self, msg_index=0):
        fs = self.spec["feishu"]
        text = self.fmt(fs["messages"][msg_index])
        hint = os.environ.get("SA_FEISHU_CHAT_HINT", fs["chat"])
        banner = f"[{self.id}] 请用允许名单内的飞书账号，在「{hint}」发送下面这条消息（原样复制）：\n\n{text}\n"
        print("\n" + "=" * 80 + "\n" + banner + "=" * 80, flush=True)
        # The step file on the Docker host is the "send now" signal for whoever relays to the sender.
        self.put(f"feishu-step-{msg_index + 1}.txt", f"{now()} ready, send now\n{banner}")
        self.facts.setdefault("feishuMessages", []).append({"text": text, "promptedAt": now()})
        if msg_index > 0:
            n0 = len(self.q("triggers", "-", self.token))
            return self.wait("the Feishu follow-up", lambda: len(self.q("triggers", "-", self.token)) > n0,
                             self.feishu_wait, every=10, stall_check=False)
        return self.wait("the Feishu ticket", lambda: (self.tickets() or [None])[0], self.feishu_wait, every=10,
                         stall_check=False)

    def first_worker_turn(self, t):
        def started():
            tt = (self.tickets() or [t])[0]
            key = tt.get("sessionId") or f"superagent:worker:{tt['id']}"
            return self.q("turns", key)["starts"] >= 1
        return self.wait("the worker's first turn", started, 300, every=3, stall_check=False)

    def wait_pr(self, t12, timeout=1200):
        def found():
            prs = self.chain_prs(t12)
            return prs[0] if prs else None
        return self.wait("the PR", found, timeout, every=20)

    def run_followups(self, t12, pr):
        for fu in self.spec.get("followups", []):
            if fu["where"] == "issue":
                for point, val in (fu.get("arm") or {}).items():
                    self.flag(point, self.fmt(val) + "\n")
                before = self.chain_prs(t12)[0]
                self.facts["commitsBeforeFollowup"] = len(before["commits"])
                n_crash = len(self.q("crashes"))
                c = self.comment(self.facts["issue"], self.fmt(fu["body"]))
                c.update({"where": "issue", "at": now()})
                self.facts["followups"].append(c)
                say(self.id, "follow-up comment", c["url"])
                if fu.get("arm"):
                    fired = self.wait("the read crash", lambda: len(self.q("crashes")) > n_crash + 1, 420, every=5,
                                      stall_check=False)
                    if not fired:
                        self.facts["faultNotFired"] = True
                    self.cx("sh", "-c", "rm -f /eval/fault/flags/read /eval/fault/flags/read.token", check=False)
                    self.wait("a reply after the follow-up", lambda: self.agent_comment_after(c["createdAt"]), 600)
                elif "commitsAfterFollowupMin" in self.spec["expect"]:
                    self.wait("a commit for the follow-up",
                              lambda: len(self.chain_prs(t12)[0]["commits"]) > self.facts["commitsBeforeFollowup"], 900)
            elif fu["where"] == "pr-inline":
                prn = pr["number"]
                head = self.gh("api", f"repos/{REPO}/pulls/{prn}", "--jq", ".head.sha").strip()
                files = self.gh_json("api", f"repos/{REPO}/pulls/{prn}/files")
                patch = next((f.get("patch", "") for f in files if f["filename"] == fu["path"]), "")
                line = first_added_line(patch)
                self.facts["commitsBeforeFollowup"] = len(self.chain_prs(t12)[0]["commits"])
                c = self.gh_json("api", f"repos/{REPO}/pulls/{prn}/comments", "-f", f"body={self.fmt(fu['body'])}",
                                 "-f", f"commit_id={head}", "-f", f"path={fu['path']}", "-F", f"line={line}",
                                 "-f", "side=RIGHT")
                rec = {"where": "pr-inline", "pr": prn, "commentId": c["id"], "createdAt": c["created_at"],
                       "url": c["html_url"], "line": line, "at": now()}
                self.facts["followups"].append(rec)
                say(self.id, "inline comment", rec["url"])
                self.wait("a commit for the inline comment",
                          lambda: len(self.chain_prs(t12)[0]["commits"]) > self.facts["commitsBeforeFollowup"], 900)
            elif fu["where"] == "edit-last":
                last = self.facts["followups"][-1]
                body = self.fmt(self.spec["followups"][0]["body"]) + fu["append"]
                kind = "pulls" if last["where"] == "pr-inline" else "issues"
                e = self.gh_json("api", "-X", "PATCH", f"repos/{REPO}/{kind}/comments/{last['commentId']}", "-f", f"body={body}")
                self.facts["followups"].append({"where": "edit", "commentId": e["id"], "updatedAt": e["updated_at"],
                                                "at": now()})
                say(self.id, "edited comment", e["id"])
                time.sleep(150)
            self.settle()

    def agent_comment_after(self, at):
        cs = self.gh_json("api", f"repos/{REPO}/issues/{self.facts['issue']}/comments")
        return [c for c in cs if c["user"]["login"] == self.facts["agent"] and c["created_at"] > at]

    # ---- the chain ------------------------------------------------------------------------------------------------
    def execute(self):
        if not self.attach:
            self.up()
        if self.id == "I01":
            plugins = self.cx("sh", "-c", ". /eval-tools/chains/container/env.sh; cd $AGH_BUILD; "
                              "node agnes.mjs plugins list --json 2>&1 || node agnes.mjs plugins list 2>&1", check=False)
            self.put("plugins.txt", plugins)
            idle = self.spec["expect"]["idleSeconds"]
            say(self.id, f"idle {idle} s unconfigured")
            time.sleep(idle)
            self.put("state-unconfigured.txt", self.cx("/eval-tools/chains/container/sa.sh", "watch.mts", check=False))
            self.configure()
            self.wait("the first notification poll", lambda: self.q("polls"), 180, every=5, stall_check=False)
            return
        if self.attach:
            # Re-attach the driver to a chain whose container and issue already exist (the driver was stopped).
            saved = self.cx("sh", "-c", "cat /eval/facts.json 2>/dev/null || true").strip()
            if saved:
                self.facts.update(json.loads(saved))
            self.facts.update({"startedAt": self.cx("cat", "/eval/home-created-at").strip(), "mainBefore": self.main_sha(),
                               "agent": self.cx("sh", "-c", "GH_CONFIG_DIR=/home/sa/.config/gh-agent gh api user --jq .login").strip(),
                               "issue": self.attach, "reattachedAt": now()})
            t = self.wait_ticket(300)
        else:
            self.configure()
            self.wait("the first notification poll", lambda: self.q("polls"), 180, every=5, stall_check=False)
            self.dx("watcher", self.run_id, self.id)
            t = self.github_entry() if self.spec["entry"] == "github" else self.feishu_entry(0)
        if not t:
            raise RuntimeError("no ticket")
        t12 = t["id"][:12]
        if self.attach:
            self.facts.setdefault("branchesBefore", [b for b in self.branches() if t12 not in b])
            if self.finalize_only:
                self.facts["ticket"] = t["id"]
                return
        self.facts["ticket"] = t["id"]
        say(self.id, "ticket", t["id"][:12], "dir", t.get("directory"))
        arm = self.spec.get("arm", {})
        if arm.get("prcreate"):
            self.flag("prcreate", f"{arm['prcreate']}\nscope={t12}\n")
        if self.id == "G02":
            self.first_worker_turn(t)
            time.sleep(4)
            say(self.id, "crash during the worker's inference")
            self.cx("/eval-tools/chains/container/crash.sh", "g02-inference")
        if self.id == "M02":
            self.first_worker_turn(t)
            time.sleep(3)  # a fast worker opens its PR within ~40 s of the ticket; interrupt well before that
            if not self.chain_prs(t12):
                say(self.id, "interrupt: disable, enable")
                self.facts["interruptAt"] = now()
                self.recover("toggle")
                self.facts["interrupt"] = "toggle before PR"
        pr = self.wait_pr(t12)
        if pr:
            self.facts["prsSeen"].append({"number": pr["number"], "head": pr["headRefName"]})
            say(self.id, "PR", pr["number"], pr["headRefName"])
        if self.spec["entry"] == "feishu" and len(self.spec["feishu"]["messages"]) > 1 and pr:
            self.settle()
            self.feishu_entry(1)
        elif pr:
            self.settle()
            self.run_followups(t12, pr)
        self.settle()

    def finalize(self, error=None):
        if error:
            self.facts["driverError"] = error
        try:
            self.facts["mainAfter"] = self.main_sha()
            t = (self.tickets() or [None])[0] if self.id != "I01" else None
            if t:
                for p in self.chain_prs(t["id"][:12]):
                    if p["number"] not in [x["number"] for x in self.facts["prsSeen"]]:
                        self.facts["prsSeen"].append({"number": p["number"], "head": p["headRefName"]})
            self.cx("sh", "-c", "cat > /eval/facts.json", input=json.dumps(self.facts, ensure_ascii=False, indent=1))
            r = self.dx("exec", self.run_id, self.id, "python3", "-I", "/eval-tools/chains/check_chain.py", check=False)
            say(self.id, "check", r.stdout.strip()[-600:], r.stderr.strip()[-400:])
            res = self.cx("cat", "/eval/result.json", check=False)
            with open(os.path.join(self.out, "result.json"), "w", encoding="utf-8") as f:
                f.write(res)
            try:
                verdict = json.loads(res).get("verdict")
            except ValueError:
                verdict = None
            if verdict in (None, "CHECK-ERROR"):
                # Keep the container and the GitHub objects so the chain can be re-checked (--attach --finalize-only).
                self.keep = True
                raise CheckError(f"checker gave no verdict for {self.id}; container and GitHub objects kept")
            if t:
                self.put("ticket.json", self.cx("/eval-tools/chains/container/sa.sh", "watch.mts", "--ticket", t["id"],
                                                check=False))
                for p in self.facts["prsSeen"]:
                    self.put(f"pr-{p['number']}.diff", self.gh("pr", "diff", str(p["number"]), "-R", REPO))
            if self.facts.get("issue"):
                self.put("issue.json", self.gh("issue", "view", str(self.facts["issue"]), "-R", REPO, "--json",
                                               "number,title,body,comments,createdAt,url"))
        finally:
            self.cleanup()

    def cleanup(self):
        done = []
        if self.keep:
            say(self.id, "--keep: container and GitHub objects left in place")
            return
        try:
            for p in self.facts.get("prsSeen", []):
                st = self.gh("pr", "view", str(p["number"]), "-R", REPO, "--json", "state", "--jq", ".state").strip()
                if st == "OPEN":
                    self.gh("pr", "close", str(p["number"]), "-R", REPO, "--comment", f"#29 chain {self.token}: closed by the eval driver (not merged)")
                    done.append(f"closed PR #{p['number']}")
            t = self.facts.get("ticket")
            if t:
                for b in self.branches():
                    if t[:12] in b:
                        self.gh("api", "-X", "DELETE", f"repos/{REPO}/git/refs/heads/{b}")
                        done.append(f"deleted branch {b}")
            if self.facts.get("issue"):
                self.gh("issue", "close", str(self.facts["issue"]), "-R", REPO)
                done.append(f"closed issue #{self.facts['issue']}")
        except Exception as e:  # noqa: BLE001 - record and go on to remove the container
            done.append(f"cleanup error: {e}")
        self.put("cleanup.json", json.dumps(done, ensure_ascii=False, indent=1))
        say(self.id, "cleanup", done)
        self.dx("down", self.run_id, self.id, check=False, timeout=300)


def first_added_line(patch):
    line = None
    for ln in patch.splitlines():
        m = re.match(r"@@ -\d+(?:,\d+)? \+(\d+)", ln)
        if m:
            line = int(m.group(1))
            continue
        if line is None:
            continue
        if ln.startswith("+"):
            return line
        if not ln.startswith("-"):
            line += 1
    return 1


def spent(out_root, run_id):
    """Model spend of the run so far: every chain's result.json, set-aside attempts included (their cost.json when the
    attempt has no checked result)."""
    total = 0.0
    root = os.path.join(out_root, run_id)
    dirs = [os.path.join(root, c) for c in (os.listdir(root) if os.path.isdir(root) else []) if c != "_aborted"]
    ab = os.path.join(root, "_aborted")
    dirs += [os.path.join(ab, c) for c in (os.listdir(ab) if os.path.isdir(ab) else [])]
    for d in dirs:
        for name in ("result.json", "cost.json"):
            p = os.path.join(d, name)
            if os.path.exists(p):
                try:
                    total += (json.load(open(p)).get("cost") or {}).get("usd", 0)
                except ValueError:
                    pass
    return total


def main(argv):
    keep = "--keep" in argv
    feishu_wait = 1800
    if "--feishu-wait" in argv:
        feishu_wait = int(argv[argv.index("--feishu-wait") + 1])
    attach = int(argv[argv.index("--attach") + 1]) if "--attach" in argv else None
    args = [a for i, a in enumerate(argv)
            if not a.startswith("--") and (i == 0 or argv[i - 1] not in ("--feishu-wait", "--attach"))]
    run_id, wanted = args[0], args[1:]
    order = [c["id"] for c in SPEC["chains"]]
    groups = {"all": order, "github": [c for c in order if CHAINS[c]["entry"] in ("github", "none")],
              "feishu": [c for c in order if CHAINS[c]["entry"] == "feishu"]}
    ids = [i for w in wanted for i in groups.get(w, [w])]
    out_root = os.environ.get("CHAINS_OUT", os.path.join(os.getcwd(), "chains-out"))
    stop = False
    for cid in ids:
        if stop:
            break
        if spent(out_root, run_id) >= COST_STOP:
            say("cost stop: run has spent", spent(out_root, run_id), "USD; not starting", cid)
            break
        for attempt in (1, 2):
            ch = Chain(run_id, CHAINS[cid], out_root, keep, feishu_wait)
            if attach and cid == ids[0]:
                ch.attach = attach
                ch.finalize_only = "--finalize-only" in argv
            say("=" * 20, cid, CHAINS[cid]["title"], "" if attempt == 1 else f"(attempt {attempt})")
            err = None
            try:
                ch.execute()
            except SetupError as e:
                err = f"SetupError: {e}"
                say(cid, "setup failed:", e)
                if attempt == 1 and not ch.facts.get("issue") and not ch.attach:
                    ch.set_aside("setup-attempt1", str(e))
                    continue
            except Exception as e:  # noqa: BLE001 - every chain is finalized and cleaned up
                err = f"{type(e).__name__}: {e}"
                say(cid, "driver error", err)
            try:
                ch.finalize(err)
            except CheckError as e:
                say(cid, "STOP:", e)
                stop = True
            break
    say("run spent", round(spent(out_root, run_id), 4), "USD")


if __name__ == "__main__":
    main(sys.argv[1:])
