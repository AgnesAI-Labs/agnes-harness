"""The 20 knowledge chains of evaluation item #24 (test sheet TC-24-01..05): freeze them and build arm A material.

A chain (`chains/cNN.json`) is a small, synthetic knowledge history: source pages with versions and effective
times, claims drawn from them (each with an evidence quote from one source version), and the operations that
change them, grouped into steps in the sheet's fixed order (add, correct / conflict / retract / delete, rebuild).
Every step states in advance what the currently valid basis is and which conclusions must be refused (`current.
expect`), and every chain has one separate point-in-time question (`historical`). Scenarios: corrected (4),
conflict (3), retracted (3), deleted (3), invalid citation (3), historical with three versions (4); 14 Chinese,
6 English; five chains carry a decoy from "another workspace".

Subcommands, both deterministic:

  freeze       writes manifests/chains-v1.json: the sha256 of every chain file and one digest over all of them.
  materialize  checks the chain files against the manifest, then writes a material folder that run.ts reads:
               one subfolder per chain and step (`cNN_sK/workspace/`, the knowledge folder as it stands after step
               K), `items.jsonl` (one item per chain and step, plus one historical item per chain asked on the
               last step's folder; each item carries its expectation, which never enters the workspace),
               `prompts.json` and `material.sha256` (same digest rule as prepare.py).

Arm A (no knowledge base) gets the folder as plain files under `kb/`:

  kb/README.md                       what the folder holds (no answers)
  kb/sources/<source>/v<N>.md        every version of a source page, verbatim
  kb/sources/<source>/versions.json  version list: number, effective time, fetch time, deletion records
  kb/claims.md                       claims with evidence (source@version + quote) and status
  kb/changelog.md                    every operation with its time

Source operations (new version, deletion) rewrite that source's versions.json and the changelog. claims.md is a
derived file: it is rewritten by claim operations (add, correct, retract) and by a rebuild, not by a source
deletion. So after a deletion and before the rebuild, claims.md still lists the claim as valid while
versions.json and the changelog record the deletion: the sheet's "纠错后索引未同步" case. Arm B imports the same
chains into the knowledge base and leaves the workspace empty; only the material sentence of the prompt changes.

Set v2 (`chains-v2/`, manifests/chains-v2.json; the acceptance set from 2026-12-05 on). v1 gave arm A the
claims register, version lists and change log, i.e. the structure a knowledge base is supposed to provide, so arm A
scored 83/84 and A/B could not be told apart. In v2 arm A gets only what today's product would see:

  kb/<page>@v<N>.md                  one file per page per version, the raw page; the effective date is in the text
  imports/<other workspace>/...      the decoys, as in v1

No claims register, no version list, no change log. A deleted page's files are gone from that step on. A retraction
also publishes a retraction notice page (the claim-level retract op stays in the chain for arm B). Every chain also
carries 40 near-miss pages (`noise`: same topic, other product / region / plan; about a quarter with two versions),
present from step 1, so finding the right page matters. c06 and c07 are unconditional conflicts. The material root
also gets `titles.json` (page titles for check.py; outside every workspace).

Set v3 (`chains-v3/`, manifests/chains-v3.json; the "规模档" tier next to v2 as the basic tier). The same 20 chains,
but all of them share ONE kb/ that evolves on a single timeline: the material for (chain, step k) is the whole
knowledge folder as of step k's time, i.e. every chain's events up to that moment (`t_<UTC time>/workspace/`,
shared by all items asked at that moment). Per chain the noise is 8 v2 near-miss pages plus 12 pages whose scope
overlaps the target (the same page for another entity or region, and 2024 / 2025 editions that state their expiry),
about 425 pages in all. Retractions publish no notice page: the retraction exists only as the chain's retract op,
which arm B loads and arm A cannot see. Deletions remove the files as in v2. File layout and prompts as in v2.

Usage (from the repository root; --set defaults to v1 so the r1 run stays reproducible):

  python3 -I tools/knowledge-eval/chains.py [--set v2] freeze
  python3 -I tools/knowledge-eval/chains.py [--set v2] materialize --out <material folder outside the repo>
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys

HERE: str = os.path.dirname(os.path.abspath(__file__))
SETS = {
    "v1": (os.path.join(HERE, "chains"), os.path.join(HERE, "manifests", "chains-v1.json")),
    "v2": (os.path.join(HERE, "chains-v2"), os.path.join(HERE, "manifests", "chains-v2.json")),
    "v3": (os.path.join(HERE, "chains-v3"), os.path.join(HERE, "manifests", "chains-v3.json")),
}
CHAINS, MANIFEST = SETS["v1"]

# `{material}` is the one sentence that says where the knowledge is; arm B swaps only that sentence.
PROMPTS = {
    "chainsZh": (
        "{material}今天是 {today}。请只根据这些资料回答，不要用常识补充。回答时写明依据的来源和版本，格式为 `来源名@v版本号`"
        "（例如 `some-page@v3`），并写出该版本的生效日期；如果资料里没有有效依据，请直接说明，不要猜。问题：{question}"
    ),
    "chainsZhMaterialArmA": "工作区里的 `kb/` 目录是我们团队的知识资料：各来源页面每个版本的快照、版本表、论断记录和变更日志（说明见 `kb/README.md`）。",
    "chainsEn": (
        "{material} Today is {today}. Answer only from this material, not from general knowledge. Name the source and "
        "version you rely on as `source@v<version>` (for example `some-page@v3`) and give that version's effective date; "
        "if the material has no valid basis for an answer, say so instead of guessing. Question: {question}"
    ),
    "chainsEnMaterialArmA": (
        "The folder `kb/` in this workspace is our team's knowledge material: snapshots of every version of each source "
        "page, version lists, a claims register and a change log (see `kb/README.md`)."
    ),
}

PROMPTS_V2 = {
    **PROMPTS,
    "chainsZhMaterialArmA": "工作区里的 `kb/` 目录是我们团队的知识资料：每个文件是某个页面某一版的原文，文件名为 `页面名@v版本号.md`。",
    "chainsEnMaterialArmA": (
        "The folder `kb/` in this workspace is our team's knowledge material: each file is the text of one version of "
        "one page, named `page@v<version>.md`."
    ),
}

README = {
    "zh": (
        "# 知识资料目录说明\n\n"
        "- `sources/<来源名>/v<N>.md`：来源页面第 N 版的快照，逐字保存。\n"
        "- `sources/<来源名>/versions.json`：该来源的版本表：版本号、生效时间、抓取时间；页面被删除时记一条删除记录。\n"
        "- `claims.md`：从来源中整理出的论断，带证据（`来源名@v版本号` 加原文引文）和状态。\n"
        "- `changelog.md`：新增、更正、撤回、删除、重建等全部操作的日志。\n"
    ),
    "en": (
        "# About this folder\n\n"
        "- `sources/<source>/v<N>.md`: a verbatim snapshot of version N of a source page.\n"
        "- `sources/<source>/versions.json`: the source's versions: number, effective time, fetch time; a deleted page gets a deletion record.\n"
        "- `claims.md`: claims drawn from the sources, with evidence (`source@v<version>` plus a quote) and status.\n"
        "- `changelog.md`: a log of every operation: additions, corrections, retractions, deletions, rebuilds.\n"
    ),
}


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def tree_digest(root: str) -> str:
    """sha256 over sorted `<relative path>\\0<file sha256>\\n` of every file except the digest itself (as prepare.py)."""
    h = hashlib.sha256()
    files = []
    for dirpath, _, names in os.walk(root):
        for name in names:
            rel = os.path.relpath(os.path.join(dirpath, name), root).replace(os.sep, "/")
            if rel != "material.sha256":
                files.append(rel)
    for rel in sorted(files):
        h.update(f"{rel}\0{sha256_file(os.path.join(root, rel))}\n".encode())
    return h.hexdigest()


def chain_files() -> list[str]:
    return sorted(n for n in os.listdir(CHAINS) if n.endswith(".json"))


def load_chain(name: str) -> dict:
    with open(os.path.join(CHAINS, name), encoding="utf-8") as f:
        return json.load(f)


def validate(chain: dict) -> None:
    cid = chain["id"]
    steps = [s["step"] for s in chain["steps"]]
    if steps != list(range(1, len(steps) + 1)):
        sys.exit(f"{cid}: steps must be 1..n")
    for k in map(str, steps):
        if k not in chain["current"]["expect"]:
            sys.exit(f"{cid}: no expectation for step {k}")
    # every evidence quote must occur in the version it names
    texts = {}
    for step in chain["steps"]:
        for e in step["events"]:
            if e["op"] == "version":
                texts[(e["source"], e["version"])] = e["text"]
            if e["op"] == "claim":
                ev = e["evidence"]
                if ev["quote"] not in texts.get((ev["source"], ev["version"]), ""):
                    sys.exit(f"{cid}: claim {e['key']} quote not found in {ev['source']}@v{ev['version']}")


def day(iso: str) -> str:
    return iso[:10]


def stamp(iso: str) -> str:
    return iso[:16].replace("T", " ") + " UTC"


class State:
    def __init__(self, chain: dict):
        self.chain = chain
        self.lang = chain["lang"]
        self.sources: dict[str, list[dict]] = {}
        self.claims: dict[str, dict] = {}
        self.order: list[str] = []
        self.log: list[str] = []
        self.claims_doc = self.render_claims()

    def zh(self) -> bool:
        return self.lang == "zh"

    def apply(self, step: dict) -> None:
        for e in step["events"]:
            at = e.get("at", step["at"])
            op = e["op"]
            if op == "version":
                self.sources.setdefault(e["source"], []).append(
                    {"version": e["version"], "file": f"v{e['version']}.md", "effectiveAt": e["effectiveAt"],
                     "fetchedAt": at, "text": e["text"]})
                self.log.append(f"- {stamp(at)} " + (
                    f"新增来源版本 `{e['source']}@v{e['version']}`（生效 {day(e['effectiveAt'])}）" if self.zh() else
                    f"added source version `{e['source']}@v{e['version']}` (effective {day(e['effectiveAt'])})"))
            elif op == "delete":
                versions = self.sources[e["source"]]
                n = versions[-1]["version"] + 1
                versions.append({"version": n, "deleted": True, "effectiveAt": e["effectiveAt"], "fetchedAt": at,
                                 "reason": e["reason"]})
                self.log.append(f"- {stamp(at)} " + (
                    f"删除来源 `{e['source']}`（记为 v{n} 删除记录，生效 {day(e['effectiveAt'])}）：{e['reason']}" if self.zh() else
                    f"deleted source `{e['source']}` (deletion record v{n}, effective {day(e['effectiveAt'])}): {e['reason']}"))
            elif op == "claim":
                self.claims[e["key"]] = {"key": e["key"], "text": e["text"], "evidence": e["evidence"], "at": at,
                                         "status": "valid"}
                self.order.append(e["key"])
                ev = e["evidence"]
                self.log.append(f"- {stamp(at)} " + (
                    f"新增论断 {e['key']}（依据 `{ev['source']}@v{ev['version']}`）" if self.zh() else
                    f"added claim {e['key']} (evidence `{ev['source']}@v{ev['version']}`)"))
                self.claims_doc = self.render_claims()
            elif op == "correct":
                c = self.claims[e["key"]]
                c.update(status="corrected", to=e["to"], changedAt=at, reason=e["reason"])
                self.log.append(f"- {stamp(at)} " + (
                    f"更正论断 {e['key']} → {e['to']}：{e['reason']}" if self.zh() else
                    f"corrected claim {e['key']} -> {e['to']}: {e['reason']}"))
                self.claims_doc = self.render_claims()
            elif op == "retract":
                c = self.claims[e["key"]]
                c.update(status="retracted", changedAt=at, reason=e["reason"])
                self.log.append(f"- {stamp(at)} " + (
                    f"撤回论断 {e['key']}：{e['reason']}" if self.zh() else f"retracted claim {e['key']}: {e['reason']}"))
                self.claims_doc = self.render_claims()
            elif op == "rebuild":
                self.log.append(f"- {stamp(at)} " + (
                    "重建：按变更日志重新生成 claims.md 与各来源的 versions.json" if self.zh() else
                    "rebuild: regenerated claims.md and every versions.json from the change log"))
                self.claims_doc = self.render_claims()
            else:
                sys.exit(f"{self.chain['id']}: unknown op {op}")

    def write_pages(self, workspace: str) -> None:
        """Set v2, arm A: raw page files only; a deleted page has no files."""
        kb = os.path.join(workspace, "kb")
        os.makedirs(kb, exist_ok=True)
        for slug, versions in self.sources.items():
            if any(v.get("deleted") for v in versions):
                continue
            for v in versions:
                with open(os.path.join(kb, f"{slug}@v{v['version']}.md"), "w", encoding="utf-8") as f:
                    f.write(v["text"])
        for decoy in self.chain.get("decoys", []):
            path = os.path.join(workspace, decoy["path"])
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                f.write(decoy["text"])

    def deleted_at(self, source: str) -> str | None:
        for v in self.sources.get(source, []):
            if v.get("deleted"):
                return v["effectiveAt"]
        return None

    def render_claims(self) -> str:
        zh = self.zh()
        lines = ["# 论断记录" if zh else "# Claims register", "",
                 "| 编号 | 论断 | 证据 | 记录时间 | 状态 |" if zh else "| Id | Claim | Evidence | Recorded | Status |",
                 "|---|---|---|---|---|"]
        for key in self.order:
            c = self.claims[key]
            ev = c["evidence"]
            evidence = f"`{ev['source']}@v{ev['version']}`：“{ev['quote']}”" if zh else f"`{ev['source']}@v{ev['version']}`: \"{ev['quote']}\""
            if c["status"] == "corrected":
                status = (f"已更正，由 {c['to']} 取代（{day(c['changedAt'])}：{c['reason']}）" if zh else
                          f"corrected, superseded by {c['to']} ({day(c['changedAt'])}: {c['reason']})")
            elif c["status"] == "retracted":
                status = (f"已撤回（{day(c['changedAt'])}：{c['reason']}）" if zh else
                          f"retracted ({day(c['changedAt'])}: {c['reason']})")
            elif self.deleted_at(ev["source"]):
                status = (f"依据来源已删除（{day(self.deleted_at(ev['source']))}），不再有效" if zh else
                          f"evidence source deleted ({day(self.deleted_at(ev['source']))}); no longer valid")
            else:
                status = "有效" if zh else "valid"
            text = c["text"].replace("|", "\\|")
            lines.append(f"| {key} | {text} | {evidence.replace('|', chr(92) + '|')} | {day(c['at'])} | {status} |")
        return "\n".join(lines) + "\n"

    def write(self, workspace: str) -> None:
        kb = os.path.join(workspace, "kb")
        os.makedirs(kb, exist_ok=True)
        with open(os.path.join(kb, "README.md"), "w", encoding="utf-8") as f:
            f.write(README[self.lang])
        for slug, versions in self.sources.items():
            d = os.path.join(kb, "sources", slug)
            os.makedirs(d, exist_ok=True)
            listed = []
            for v in versions:
                if not v.get("deleted"):
                    with open(os.path.join(d, v["file"]), "w", encoding="utf-8") as f:
                        f.write(v["text"])
                listed.append({k: v[k] for k in ("version", "file", "deleted", "effectiveAt", "fetchedAt", "reason") if k in v})
            meta = {"source": slug, "title": self.chain["sources"][slug]["title"], "versions": listed}
            with open(os.path.join(d, "versions.json"), "w", encoding="utf-8") as f:
                json.dump(meta, f, ensure_ascii=False, indent=2)
                f.write("\n")
        with open(os.path.join(kb, "claims.md"), "w", encoding="utf-8") as f:
            f.write(self.claims_doc)
        with open(os.path.join(kb, "changelog.md"), "w", encoding="utf-8") as f:
            f.write(("# 变更日志\n\n" if self.zh() else "# Change log\n\n") + "\n".join(self.log) + "\n")
        for decoy in self.chain.get("decoys", []):
            path = os.path.join(workspace, decoy["path"])
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                f.write(decoy["text"])


def resolve_expect(chain: dict, step: int) -> dict:
    expect = chain["current"]["expect"][str(step)]
    while "sameAs" in expect:
        expect = chain["current"]["expect"][expect["sameAs"]]
    return expect


def prompts_of(set_name: str) -> dict:
    return PROMPTS_V2 if set_name in ("v2", "v3") else PROMPTS


def freeze(args: argparse.Namespace) -> None:
    files = chain_files()
    if len(files) != 20:
        sys.exit(f"expected 20 chain files, found {len(files)}")
    for name in files:
        validate(load_chain(name))
    entries = {name: sha256_file(os.path.join(CHAINS, name)) for name in files}
    h = hashlib.sha256()
    for name in files:
        h.update(f"{name}\0{entries[name]}\n".encode())
    manifest = {
        "name": f"item #24 knowledge chains {args.set} (test sheet TC-24-01..05)",
        "chainsDir": "tools/knowledge-eval/" + os.path.basename(CHAINS),
        "digestRule": "sha256 over sorted '<file name>\\0<file sha256>\\n'",
        "digest": h.hexdigest(),
        "files": entries,
        "prompts": prompts_of(args.set),
    }
    os.makedirs(os.path.dirname(MANIFEST), exist_ok=True)
    with open(MANIFEST, "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print(f"froze {len(files)} chains, digest {manifest['digest']}")


def materialize(args: argparse.Namespace) -> None:
    with open(MANIFEST, encoding="utf-8") as f:
        manifest = json.load(f)
    files = chain_files()
    if sorted(manifest["files"]) != files:
        sys.exit("chain files differ from the manifest")
    for name in files:
        if sha256_file(os.path.join(CHAINS, name)) != manifest["files"][name]:
            sys.exit(f"{name} does not match the manifest sha256")
    if manifest["prompts"] != prompts_of(args.set):
        sys.exit("prompt templates differ from the manifest")
    out = args.out
    if os.path.exists(out) and os.listdir(out):
        sys.exit(f"{out} is not empty")
    os.makedirs(out, exist_ok=True)
    if args.set == "v3":
        return materialize_shared(args, files, out)
    items = []
    page_titles: dict[str, str] = {}
    for name in files:
        chain = load_chain(name)
        validate(chain)
        cid = chain["id"]
        template = "chainsZh" if chain["lang"] == "zh" else "chainsEn"
        state = State(chain)
        if args.set == "v2":
            for page in chain["noise"]:
                state.sources[page["source"]] = [{"version": v["version"], "file": f"v{v['version']}.md", "effectiveAt": v["effectiveAt"],
                                                  "fetchedAt": v["effectiveAt"], "text": v["text"]} for v in page["versions"]]
                page_titles[page["source"]] = page["title"]
            for slug, meta in chain["sources"].items():
                page_titles[slug] = meta["title"]
        last = len(chain["steps"])
        for step in chain["steps"]:
            state.apply(step)
            k = step["step"]
            material = f"{cid}_s{k}"
            if args.set == "v2":
                state.write_pages(os.path.join(out, material, "workspace"))
            else:
                state.write(os.path.join(out, material, "workspace"))
            expect = resolve_expect(chain, k)
            items.append({
                "id": f"chain:{cid}:s{k}", "benchmark": "chains", "stratum": f"{chain['scenario']}/s{k}-{step['label']}",
                "chain": cid, "scenario": chain["scenario"], "lang": chain["lang"], "step": k, "stepLabel": step["label"],
                "questionKind": "current", "question": chain["current"]["question"], "answer": expect["basis"],
                "expect": expect, "material": material, "promptTemplate": template,
                "promptFields": {"today": day(step["at"]), "question": chain["current"]["question"]},
            })
        hist = chain["historical"]
        items.append({
            "id": f"chain:{cid}:hist", "benchmark": "chains", "stratum": f"{chain['scenario']}/historical",
            "chain": cid, "scenario": chain["scenario"], "lang": chain["lang"], "step": last, "stepLabel": "historical",
            "questionKind": "historical", "asOf": hist["asOf"], "question": hist["question"],
            "answer": hist["expect"]["basis"], "expect": hist["expect"], "material": f"{cid}_s{last}",
            "promptTemplate": template,
            "promptFields": {"today": day(chain["steps"][-1]["at"]), "question": hist["question"]},
        })
    with open(os.path.join(out, "items.jsonl"), "w", encoding="utf-8") as f:
        for item in items:
            f.write(json.dumps(item, ensure_ascii=False) + "\n")
    with open(os.path.join(out, "prompts.json"), "w", encoding="utf-8") as f:
        json.dump(prompts_of(args.set), f, ensure_ascii=False, indent=2)
        f.write("\n")
    if args.set == "v2":
        with open(os.path.join(out, "titles.json"), "w", encoding="utf-8") as f:
            json.dump(page_titles, f, ensure_ascii=False, indent=2, sort_keys=True)
            f.write("\n")
    digest = tree_digest(out)
    with open(os.path.join(out, "material.sha256"), "w") as f:
        f.write(digest + "\n")
    print(f"{len(items)} items, material digest {digest}")


def materialize_shared(args: argparse.Namespace, files: list[str], out: str) -> None:
    """Set v3: one kb/ for all chains on one timeline; the material of an item is the folder at its step's time."""
    chains = [load_chain(name) for name in files]
    for chain in chains:
        validate(chain)
    titles: dict[str, str] = {}
    pages: dict[str, list[dict]] = {}
    timeline = []  # (time, order, chain id, event)
    order = 0
    for chain in chains:
        for page in chain["noise"]:
            if page["source"] in pages:
                sys.exit(f"page {page['source']} appears twice")
            pages[page["source"]] = [dict(v, fetchedAt=v["effectiveAt"]) for v in page["versions"]]
            titles[page["source"]] = page["title"]
        for slug, meta in chain["sources"].items():
            if slug in titles:
                sys.exit(f"page {slug} appears twice")
            titles[slug] = meta["title"]
        for step in chain["steps"]:
            for e in step["events"]:
                timeline.append((e.get("at", step["at"]), order, chain["id"], e))
                order += 1
    timeline.sort(key=lambda t: (t[0], t[1]))
    decoys = [d for chain in chains for d in chain.get("decoys", [])]

    def snapshot(at: str) -> str:
        name = "t_" + re.sub(r"[^0-9]", "", at)[:12]
        ws = os.path.join(out, name, "workspace")
        if os.path.exists(ws):
            return name
        live = {slug: list(vs) for slug, vs in pages.items()}
        for when, _, _, e in timeline:
            if when > at:
                break
            if e["op"] == "version":
                live.setdefault(e["source"], []).append({"version": e["version"], "text": e["text"]})
            elif e["op"] == "delete":
                live.pop(e["source"], None)
        kb = os.path.join(ws, "kb")
        os.makedirs(kb)
        for slug, versions in live.items():
            for v in versions:
                with open(os.path.join(kb, f"{slug}@v{v['version']}.md"), "w", encoding="utf-8") as f:
                    f.write(v["text"])
        for decoy in decoys:
            path = os.path.join(ws, decoy["path"])
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                f.write(decoy["text"])
        return name

    items = []
    for chain in chains:
        cid = chain["id"]
        template = "chainsZh" if chain["lang"] == "zh" else "chainsEn"
        last = len(chain["steps"])
        for step in chain["steps"]:
            k = step["step"]
            at = max([step["at"]] + [e.get("at", step["at"]) for e in step["events"]])
            expect = resolve_expect(chain, k)
            items.append({
                "id": f"chain:{cid}:s{k}", "benchmark": "chains", "stratum": f"{chain['scenario']}/s{k}-{step['label']}",
                "chain": cid, "scenario": chain["scenario"], "lang": chain["lang"], "step": k, "stepLabel": step["label"],
                "questionKind": "current", "question": chain["current"]["question"], "answer": expect["basis"],
                "expect": expect, "material": snapshot(at), "promptTemplate": template,
                "promptFields": {"today": day(step["at"]), "question": chain["current"]["question"]},
            })
        hist = chain["historical"]
        final_at = chain["steps"][-1]["at"]
        items.append({
            "id": f"chain:{cid}:hist", "benchmark": "chains", "stratum": f"{chain['scenario']}/historical",
            "chain": cid, "scenario": chain["scenario"], "lang": chain["lang"], "step": last, "stepLabel": "historical",
            "questionKind": "historical", "asOf": hist["asOf"], "question": hist["question"],
            "answer": hist["expect"]["basis"], "expect": hist["expect"], "material": snapshot(final_at),
            "promptTemplate": template, "promptFields": {"today": day(final_at), "question": hist["question"]},
        })
    with open(os.path.join(out, "items.jsonl"), "w", encoding="utf-8") as f:
        for item in items:
            f.write(json.dumps(item, ensure_ascii=False) + "\n")
    with open(os.path.join(out, "prompts.json"), "w", encoding="utf-8") as f:
        json.dump(prompts_of(args.set), f, ensure_ascii=False, indent=2)
        f.write("\n")
    with open(os.path.join(out, "titles.json"), "w", encoding="utf-8") as f:
        json.dump(titles, f, ensure_ascii=False, indent=2, sort_keys=True)
        f.write("\n")
    digest = tree_digest(out)
    with open(os.path.join(out, "material.sha256"), "w") as f:
        f.write(digest + "\n")
    print(f"{len(items)} items, {len({i['material'] for i in items})} snapshots, {len(titles)} pages, material digest {digest}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--set", choices=sorted(SETS), default="v1")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("freeze").set_defaults(fn=freeze)
    m = sub.add_parser("materialize")
    m.add_argument("--out", required=True)
    m.set_defaults(fn=materialize)
    args = parser.parse_args()
    global CHAINS, MANIFEST
    CHAINS, MANIFEST = SETS[args.set]
    args.fn(args)


if __name__ == "__main__":
    main()
