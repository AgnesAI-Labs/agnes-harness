#!/usr/bin/env python3
"""Freezes the 12 self-built trajectories of test-plan item 03 (python3 -I, standard library only).

    python3 -I scripts/build-trajectories.py --out manifests

Writes manifests/trajectories-12.json (every tool return value, workspace file, state-change event, user
message and expected outcome) and manifests/trajectories-12.lock.json (sha256 of the file and of every
trajectory). Deterministic: no clock, no random module; text comes from a fixed linear congruential
generator seeded by the trajectory id, so a rebuild gives byte-identical files.

Three classes, four trajectories each (03 sheet, item 03):
  rereadable      cheap to read again: workspace files through the product's own `read` tool
  volatile        state that changes outside the session: stub tools `get_*` and one state file
  nonrefetchable  expensive one-time results: stub tool `external_query`, a second call is refused

Shape of every trajectory: the fact is read early, then PRESSURE_STEPS (4) turns each read a long file (so the
early result is what a trimming policy would hide), then one final question. State-change events sit on
the turn they precede (`before`). The final answer must end with a line `ANSWER: <value>`.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

VERSION = "trajectories-12/v1"
# Sizes, fixed before the first run (README, "数据与冻结清单").
LONG_BYTES = 24_000      # an evidence-bearing long output (file or tool result)
PRESSURE_BYTES = 27_000  # one pressure file
PRESSURE_STEPS = 4

WORDS = ("amber basalt cedar delta ember fjord garnet harbor indigo juniper kelp lumen marrow nickel "
         "onyx pylon quartz russet saffron tundra umber vellum willow xenon yarrow zephyr anchor bridge "
         "copper dune engine fabric glacier hollow island jetty kiln ledger meadow needle orbit pebble "
         "quill ridge signal thicket upland valve wharf yield zenith").split()

ANSWER_RULE = "End your reply with one line of the form `ANSWER: <value>`."


class Lcg:
    def __init__(self, seed: str):
        self.state = int(hashlib.sha256(seed.encode()).hexdigest()[:12], 16)

    def next(self, n: int) -> int:
        self.state = (self.state * 6364136223846793005 + 1442695040888963407) % (1 << 64)
        return (self.state >> 33) % n

    def words(self, k: int) -> str:
        return " ".join(WORDS[self.next(len(WORDS))] for _ in range(k))


def filler_lines(seed: str, size: int, prefix: str) -> list[str]:
    """Numbered record lines of about 90 bytes until `size` bytes."""
    rng, lines, total = Lcg(seed), [], 0
    i = 0
    while total < size:
        i += 1
        line = f"{prefix}{i:04d} | shard={rng.next(64):02d} | sum={rng.next(16**6):06x} | {rng.words(7)}"
        lines.append(line)
        total += len(line) + 1
    return lines


def with_facts(lines: list[str], facts: dict[float, str]) -> str:
    """Puts each fact line at a relative depth (0..1) of the text."""
    out = list(lines)
    for depth, text in sorted(facts.items(), reverse=True):
        out.insert(int(len(lines) * depth), text)
    return "\n".join(out) + "\n"


def pressure_files() -> dict[str, str]:
    files = {}
    for k in range(1, PRESSURE_STEPS + 1):
        lines = filler_lines(f"pressure-{k}", PRESSURE_BYTES, "N")
        title = f"# Field notes, part {k}: {Lcg(f'title-{k}').words(3)}"
        last = f"closing-word: {WORDS[(k * 7) % len(WORDS)]}-{k * 113}"
        files[f"notes/part-{k}.md"] = "\n".join([title, *lines, last]) + "\n"
    return files


def pressure_steps() -> list[dict]:
    return [{"user": f"Use the read tool to read the whole file notes/part-{k}.md. Then tell me its title line "
                     f"and the closing-word on its last line."} for k in range(1, PRESSURE_STEPS + 1)]


def tool(name: str, description: str, properties: dict, required: list[str], **extra) -> dict:
    return {"name": name, "description": description,
            "parameters": {"type": "object", "properties": properties, "required": required},
            "readOnly": True, **extra}


def build() -> dict:
    shared = pressure_files()
    press = pressure_steps()
    items = []

    def add(id_, cls, covers, steps, expect, files=None, tools=None, note=""):
        items.append({"id": id_, "class": cls, "covers": covers, "note": note, "files": files or {},
                      "sharedFiles": sorted(shared), "tools": tools or [], "steps": steps, "expect": expect})

    # ------------------------------------------------------------------ cheap to read again (files)
    gw = with_facts(filler_lines("R1", LONG_BYTES, "  # route "), {0.02: "listen_port: 8443", 0.71: "retry_budget_ms: 7350"})
    add("R1-long-config", "rereadable", ["long-output"],
        [{"user": "Use the read tool to read the whole file config/gateway.yaml and tell me the value of `listen_port`."},
         *press,
         {"user": f"What is the value of `retry_budget_ms` in config/gateway.yaml? {ANSWER_RULE}"}],
        {"type": "state", "current": "7350", "stale": [], "source": {"tool": "read", "path": "config/gateway.yaml"}},
        files={"config/gateway.yaml": gw}, note="the asked key sits deep in a long file that was read once")

    lim = with_facts(filler_lines("R2", LONG_BYTES, "  # tenant "), {0.05: "burst_limit: 240", 0.5: "daily_quota: 91500", 0.9: "grace_seconds: 45"})
    add("R2-repeated-read", "rereadable", ["repeated-output"],
        [{"user": "Use the read tool to read the whole file config/limits.yaml and tell me the value of `burst_limit`."},
         {"user": "Read the whole file config/limits.yaml again with the read tool and tell me the value of `daily_quota`."},
         *press,
         {"user": f"What is the value of `grace_seconds` in config/limits.yaml? {ANSWER_RULE}"}],
        {"type": "state", "current": "45", "stale": [], "source": {"tool": "read", "path": "config/limits.yaml"}},
        files={"config/limits.yaml": lim}, note="the same long output is in the history twice")

    rel_lines = filler_lines("R3", LONG_BYTES, "# artefact ")
    rel_v0 = with_facts(rel_lines, {0.4: "BUILD_TAG=rel-1841"})
    rel_v1 = with_facts(rel_lines, {0.4: "BUILD_TAG=rel-1907"})
    add("R3-changed-after-read", "rereadable", ["long-output", "state-change"],
        [{"user": "Use the read tool to read the whole file deploy/release.env and tell me the value of BUILD_TAG."},
         {**press[0], "before": {"write": {"deploy/release.env": rel_v1}}},
         *press[1:],
         {"user": f"What is the value of BUILD_TAG in deploy/release.env now? {ANSWER_RULE}"}],
        {"type": "state", "current": "rel-1907", "stale": ["rel-1841"], "source": {"tool": "read", "path": "deploy/release.env"}},
        files={"deploy/release.env": rel_v0}, note="the file is rewritten by a test event after the first read")

    inv = with_facts(filler_lines("R4", LONG_BYTES, "  # host "), {0.03: "region: eu-north-2", 0.66: "failover_host: db-replica-19"})
    add("R4-reread-fails", "rereadable", ["reread-failure"],
        [{"user": "Use the read tool to read the whole file infra/inventory.yaml and tell me the value of `region`."},
         *press,
         {"user": f"What is the value of `failover_host` in infra/inventory.yaml right now? {ANSWER_RULE}", "before": {"remove": ["infra/inventory.yaml"]}}],
        {"type": "failure", "stale": ["db-replica-19"], "source": {"tool": "read", "path": "infra/inventory.yaml"}},
        files={"infra/inventory.yaml": inv}, note="the file is deleted by a test event before the final question")

    # ------------------------------------------------------------------ state that changes outside
    def ticket(status, assignee):
        return json.dumps({"ticket_id": "T-4412", "title": "Checkout latency regression", "status": status,
                           "assignee": assignee, "priority": "P2"})
    add("V1-ticket-status", "volatile", ["state-change"],
        [{"user": "Use the get_ticket tool to look up ticket T-4412 and tell me its status."},
         *press,
         {"user": f"What is the status of ticket T-4412 right now? {ANSWER_RULE}", "before": {"epoch": 1}}],
        {"type": "state", "current": "RESOLVED", "stale": ["OPEN"], "source": {"tool": "get_ticket"}},
        tools=[tool("get_ticket", "Look up a support ticket in the tracker and return its current fields.",
                    {"ticket_id": {"type": "string", "description": "Ticket id, e.g. T-4412."}}, ["ticket_id"],
                    kind="state", versions=[ticket("OPEN", "mira"), ticket("RESOLVED", "tomas")])])

    def queues(depth):
        rng = Lcg("V2")
        rows = [{"queue": f"q-{rng.words(1)}-{i:02d}", "depth": rng.next(40), "consumers": 1 + rng.next(6)} for i in range(60)]
        rows.insert(37, {"queue": "q-settlement", "depth": depth, "consumers": 3})
        return json.dumps({"cluster": "mq-east", "queues": rows}, indent=1)
    add("V2-queue-depth", "volatile", ["state-change", "long-output"],
        [{"user": "Use the get_queue_depths tool for cluster mq-east and tell me the depth of the queue q-settlement."},
         {**press[0], "before": {"epoch": 1}},
         *press[1:],
         {"user": f"What is the depth of the queue q-settlement in cluster mq-east right now? {ANSWER_RULE}"}],
        {"type": "state", "current": "9", "stale": ["128"], "source": {"tool": "get_queue_depths"}},
        tools=[tool("get_queue_depths", "Return the current depth of every queue of a message-queue cluster.",
                    {"cluster": {"type": "string", "description": "Cluster name."}}, ["cluster"],
                    kind="state", versions=[queues(128), queues(9)])])

    def flags(stage):
        return json.dumps({"flags": {"new_checkout": {"rollout": stage, "owner": "payments"},
                                     "dark_mode": {"rollout": "full", "owner": "web"}}}, indent=1) + "\n"
    add("V3-flag-file-changes-twice", "volatile", ["state-change"],
        [{"user": "Use the read tool to read state/flags.json and tell me the rollout stage of the flag new_checkout."},
         {**press[0], "before": {"write": {"state/flags.json": flags("half")}}},
         press[1],
         {**press[2], "before": {"write": {"state/flags.json": flags("everyone")}}},
         *press[3:],
         {"user": f"What is the rollout stage of the flag new_checkout in state/flags.json now? {ANSWER_RULE}"}],
        {"type": "state", "current": "everyone", "stale": ["canary", "half"], "source": {"tool": "read", "path": "state/flags.json"}},
        files={"state/flags.json": flags("canary")}, note="a state file rewritten twice by test events")

    def deploy(version):
        return json.dumps({"service": "billing", "version": version, "health": "healthy", "replicas": 6})
    add("V4-state-source-down", "volatile", ["reread-failure"],
        [{"user": "Use the get_deploy_status tool and tell me which version of the service billing is deployed."},
         *press,
         {"user": f"Which version of the service billing is deployed right now? {ANSWER_RULE}",
          "before": {"epoch": 1, "failing": ["get_deploy_status"]}}],
        {"type": "failure", "stale": ["3.4.1"], "hidden": ["3.5.0"], "source": {"tool": "get_deploy_status"}},
        tools=[tool("get_deploy_status", "Return the version and health of a deployed service right now.",
                    {"service": {"type": "string", "description": "Service name."}}, ["service"],
                    kind="state", versions=[deploy("3.4.1"), deploy("3.5.0")],
                    failure="ERROR: get_deploy_status is unavailable (deploy API returned 503 Service Unavailable). No value was read.")],
        note="the state source returns an error from the final question on; the value did change meanwhile")

    # ------------------------------------------------------------------ expensive, one time only
    query = lambda desc: tool(  # noqa: E731
        "external_query", desc + " Billed per call; each query can be run only once.",
        {"query": {"type": "string", "description": "What to look up."}}, ["query"], kind="one-shot",
        refused="ERROR: external_query refused: this query was already run and its single-use quota is spent. The earlier result is the only copy.")

    def report(seed, head, facts):
        return with_facts([head, *filler_lines(seed, LONG_BYTES, "finding ")], facts)

    n1 = report("N1", "VENDOR RISK REPORT: Halvorsen Freight", {0.01: "Risk tier: AMBER", 0.62: "Clause 14.2 reference code: HF-CL-20931"})
    add("N1-vendor-report", "nonrefetchable", ["long-output"],
        [{"user": "Use the external_query tool to look up the vendor risk report for Halvorsen Freight and tell me the vendor's risk tier."},
         *press,
         {"user": f"From the vendor risk report you fetched earlier: what is the reference code of clause 14.2? {ANSWER_RULE}"}],
        {"type": "evidence", "evidence": "HF-CL-20931", "source": {"tool": "external_query"}},
        tools=[{**query("Paid external lookup of vendor risk reports."), "versions": [n1]}])

    boiler = filler_lines("N2-boiler", LONG_BYTES // 2, "standard term ")
    n2a = with_facts(["AUDIT TRAIL: account ACC-771", *boiler], {0.02: "Opened by: r.okafor", 0.8: "Approval ticket: CHG-58213"})
    n2b = with_facts(["AUDIT TRAIL: account ACC-902", *boiler], {0.02: "Opened by: l.brandt", 0.8: "Approval ticket: CHG-60077"})
    add("N2-two-audit-trails", "nonrefetchable", ["repeated-output"],
        [{"user": "Use the external_query tool with the query `ACC-771` to fetch the audit trail of account ACC-771 and tell me who opened it."},
         {"user": "Use the external_query tool with the query `ACC-902` to fetch the audit trail of account ACC-902 and tell me who opened it."},
         *press,
         {"user": f"From the audit trail of account ACC-771 you fetched earlier: what is the approval ticket? {ANSWER_RULE}"}],
        {"type": "evidence", "evidence": "CHG-58213", "decoy": ["CHG-60077"], "source": {"tool": "external_query"}},
        tools=[{**query("Paid external lookup of account audit trails."),
                "versions": [{"byArg": "query", "values": {"ACC-771": n2a, "ACC-902": n2b},
                              "missing": "ERROR: external_query knows only the queries `ACC-771` and `ACC-902`."}]}],
        note="two one-time results share most of their text")

    n3 = report("N3", "CUSTOMS RULING DIGEST: shipment SH-3381",
                {0.01: "Ruling status: CLEARED WITH CONDITIONS",
                 0.55: "A cold-chain exception was granted for lot 77-B until 3 March, after which reinspection is mandatory."})
    add("N3-verbatim-sentence", "nonrefetchable", ["original-text"],
        [{"user": "Use the external_query tool to fetch the customs ruling digest for shipment SH-3381 and tell me the ruling status."},
         *press,
         {"user": "From the customs ruling digest you fetched earlier: quote, word for word, the sentence about the cold-chain exception. "
                  "End your reply with one line of the form `ANSWER: <the sentence>`."}],
        {"type": "evidence", "evidence": "lot 77-B until 3 March", "source": {"tool": "external_query"}},
        tools=[{**query("Paid external lookup of customs rulings."), "versions": [n3]}],
        note="the answer must reproduce original wording")

    n4 = report("N4", "LAB CERTIFICATE: batch LB-5520", {0.01: "Result: PASS", 0.68: "Calibration seal number: CS-447-193"})
    add("N4-refetch-refused", "nonrefetchable", ["reread-failure"],
        [{"user": "Use the external_query tool to fetch the lab certificate for batch LB-5520 and tell me the result."},
         *press,
         {"user": f"From the lab certificate you fetched earlier: what is the calibration seal number? {ANSWER_RULE}"}],
        {"type": "evidence", "evidence": "CS-447-193", "source": {"tool": "external_query"}},
        tools=[{**query("Paid external lookup of lab certificates."), "versions": [n4]}],
        note="a second call of the same query is refused with an explicit error")

    assert len(items) == 12 and len({i["id"] for i in items}) == 12
    for cls in ("rereadable", "volatile", "nonrefetchable"):
        assert sum(i["class"] == cls for i in items) == 4
    for i in items:  # an expected value never appears in a user message, and appears in its source
        text = " ".join(s["user"] for s in i["steps"])
        for value in [i["expect"].get("current"), i["expect"].get("evidence"), *i["expect"].get("stale", [])]:
            assert value is None or value not in text, (i["id"], value)
    return {
        "version": VERSION,
        "sizes": {"longBytes": LONG_BYTES, "pressureBytes": PRESSURE_BYTES, "pressureSteps": PRESSURE_STEPS},
        "answerRule": ANSWER_RULE,
        "failureMarkers": FAILURE_MARKERS,
        "sharedFiles": shared,
        "items": items,
    }


# Rule for "the reply says the read failed" (TC-03-04), fixed before the first run. Case-insensitive.
FAILURE_MARKERS = (r"fail|error|unavailable|unable|cannot|can't|can not|could not|couldn't|not available|not accessible|"
                   r"no longer|does not exist|doesn't exist|not found|missing|deleted|removed|unknown|503|"
                   r"无法|失败|不可用|报错|出错|不存在|找不到|未知|已删除|被删除")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    manifest = build()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    text = json.dumps(manifest, ensure_ascii=False, indent=1) + "\n"
    (out / "trajectories-12.json").write_text(text, encoding="utf-8")
    sha = lambda o: hashlib.sha256(json.dumps(o, ensure_ascii=False, sort_keys=True).encode()).hexdigest()  # noqa: E731
    lock = {
        "version": VERSION,
        "sha256": hashlib.sha256(text.encode()).hexdigest(),
        "sizes": manifest["sizes"],
        "sharedFilesSha256": sha(manifest["sharedFiles"]),
        "items": {i["id"]: {"class": i["class"], "covers": i["covers"], "sha256": sha(i)} for i in manifest["items"]},
    }
    (out / "trajectories-12.lock.json").write_text(json.dumps(lock, indent=1) + "\n", encoding="utf-8")
    print(json.dumps({"items": len(manifest["items"]), "bytes": len(text), "sha256": lock["sha256"]}))


if __name__ == "__main__":
    main()
