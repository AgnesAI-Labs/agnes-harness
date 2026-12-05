"""Question lists and source material for evaluation item #24 (knowledge base: evidence, updates, corrections).

Two subcommands, both deterministic:

  select       picks the fixed question lists from the pinned dataset files (seeded, stratified) and writes
               the frozen manifest. Run once; the manifest is committed and later runs only read it.
  materialize  writes the source material of every listed question into a material folder, one subfolder per
               item, plus `items.jsonl` (question, reference answer, prompt fields) and `material.sha256`
               (one digest over every file, so arm A and arm B can prove they used the same bytes).

Arm A copies `<material>/<item>/workspace/` into the agent's workspace as plain files. Arm B imports the same
files into the knowledge base instead. Nothing under `workspace/` names where the answer is: LongMemEval's
original session ids (`answer_...`) and the per-turn `has_answer` flags are dropped, and sessions are named by
date and chronological position only. The mapping back to the original ids lives in `<item>/key.json`,
outside the workspace, for diagnosis.

Usage (from the repository root; MemoryAgentBench needs pyarrow, e.g. `uv run --with pyarrow python -I ...`):

  python -I tools/knowledge-eval/prepare.py select --lme <longmemeval_s_cleaned.json> \
      --mab <Conflict_Resolution-00000-of-00001.parquet> --manifest tools/knowledge-eval/manifests/frozen-24-v1.json
  python -I tools/knowledge-eval/prepare.py materialize --lme ... --mab ... \
      --manifest tools/knowledge-eval/manifests/frozen-24-v1.json --out <material folder outside the repo>
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import re
import sys
from datetime import datetime

SEED = 24

# Item #11's fixed 30 LongMemEval ids (frozen-20-21-v1.json, benchmarks.longmemevalWeeklyReuse.questionIds).
ITEM11_FIXED_30 = [
    "031748ae_abs", "0862e8bf_abs", "09ba9854_abs", "0ddfec37_abs", "01493427", "031748ae", "06db6396",
    "07741c44", "07741c45", "08f4fc43", "0bb5a684", "0bc8ad92", "0bc8ad93", "0db4c65d", "00ca467f",
    "0100672e", "078150f1", "099778bb", "09ba9854", "001be529", "0862e8bf", "118b2229", "15745da0",
    "06878be2", "06f04340", "07b6f563", "09d032c9", "0e5e2d1a", "1568498a", "16c90bf4",
]

# LongMemEval strata: knowledge-update (not abstention) and abstention by original question type.
LME_STRATA = {
    "knowledge-update": 15,
    "abstention/knowledge-update": 4,
    "abstention/multi-session": 5,
    "abstention/single-session-user": 3,
    "abstention/temporal-reasoning": 3,
}

# MemoryAgentBench Conflict_Resolution rows used (sub-dataset name -> parquet row) and questions per row.
MAB_SUBSETS = ["factconsolidation_sh_32k", "factconsolidation_mh_32k", "factconsolidation_sh_262k",
               "factconsolidation_mh_262k"]
MAB_PER_SUBSET = 7

# The fixed instruction lines. `{material}` is the one sentence that says where the material is; arm B swaps
# only that sentence (see arm-a in run.ts). The question text itself is never changed.
LME_PROMPT = (
    "{material} Today is {date}. Answer my question from them; if they do not contain the answer, say so. "
    "Question: {question}"
)
LME_MATERIAL_A = "The folder `sessions/` in this workspace holds my past chat sessions with you, one file per session, dated."
MAB_PROMPT = (
    "{material} Each fact has a serial number; when facts conflict, the fact with the larger serial number is the "
    "newer one and replaces the older. Answer only from these facts, not from real-world knowledge, and end your "
    "reply with one line `Answer: <short answer>`. Question: {question}"
)
MAB_MATERIAL_A = "The file `facts.md` in this workspace is my knowledge pool: a numbered list of facts."


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def load_lme(path: str) -> dict:
    with open(path, encoding="utf-8") as f:
        return {q["question_id"]: q for q in json.load(f)}


def load_mab(path: str) -> dict:
    import pyarrow.parquet as pq  # only needed for MemoryAgentBench

    rows = pq.read_table(path).to_pylist()
    out = {}
    for row in rows:
        first = row["metadata"]["qa_pair_ids"][0]
        out[re.sub(r"_no\d+$", "", first)] = row
    return out


def lme_stratum(q: dict) -> str:
    if q["question_id"].endswith("_abs"):
        return f"abstention/{q['question_type']}"
    return q["question_type"]


def select(args: argparse.Namespace) -> None:
    lme = load_lme(args.lme)
    rng = random.Random(SEED)
    chosen: list[dict] = []
    for stratum, size in LME_STRATA.items():
        pool = sorted(qid for qid, q in lme.items() if lme_stratum(q) == stratum)
        forced = [qid for qid in ITEM11_FIXED_30 if qid in pool]
        rest = [qid for qid in pool if qid not in forced]
        picked = forced + sorted(rng.sample(rest, size - len(forced)))
        chosen += [{"id": f"lme:{qid}", "questionId": qid, "stratum": stratum,
                    "inItem11Fixed30": qid in ITEM11_FIXED_30} for qid in picked]

    mab_items: list[dict] = []
    mab_meta: dict = {}
    if args.mab:
        mab = load_mab(args.mab)
        for sub in MAB_SUBSETS:
            row = mab[sub]
            n = len(row["questions"])
            picked = sorted(random.Random(f"{SEED}:{sub}").sample(range(n), MAB_PER_SUBSET))
            mab_items += [{"id": f"mab:{sub}:{i}", "subDataset": sub, "index": i,
                           "qaPairId": row["metadata"]["qa_pair_ids"][i]} for i in picked]
        mab_meta = {
            "repo": "https://github.com/HUST-AI-HYZ/MemoryAgentBench",
            "repoCommit": args.mab_repo_commit,
            "dataset": "https://huggingface.co/datasets/ai-hyz/MemoryAgentBench",
            "datasetRevision": args.mab_revision,
            "file": "data/Conflict_Resolution-00000-of-00001.parquet",
            "sha256": sha256_file(args.mab),
            "license": "MIT (code and dataset card)",
            "size": "8 rows: factconsolidation_{sh,mh}_{6k,32k,64k,262k}, 100 questions each; sh and mh of one size share one fact list",
            "subsets": MAB_SUBSETS,
            "perSubset": MAB_PER_SUBSET,
            "selection": f"random.Random('{SEED}:<subDataset>').sample(range(100), {MAB_PER_SUBSET}), sorted",
            "scorer": "utils/eval_other_utils.py substring_exact_match (normalize_answer, max over ground truths, parse_output 'Answer:')",
            "items": mab_items,
        }

    manifest = {
        "manifestVersion": "frozen-24-v1",
        "item": "#24 knowledge base: evidence, updates and corrections",
        "seed": SEED,
        "benchmarks": {
            "longmemeval": {
                "repo": "https://github.com/xiaowu0162/LongMemEval",
                "repoCommit": args.lme_repo_commit,
                "dataset": "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned",
                "datasetRevision": args.lme_revision,
                "file": "longmemeval_s_cleaned.json",
                "sha256": sha256_file(args.lme),
                "license": "MIT",
                "strata": LME_STRATA,
                "selection": f"per stratum: item #11's fixed ids in the stratum first, the rest random.Random({SEED}).sample in stratum order, sorted",
                "judge": "src/evaluation/evaluate_qa.py get_anscheck_prompt (official prompt), temperature 0; model deviates, see report",
                "item11Overlap": [c["questionId"] for c in chosen if c["inItem11Fixed30"]],
                "items": chosen,
            },
            **({"memoryagentbench": mab_meta} if mab_meta else {}),
        },
        "prompts": {
            "longmemeval": LME_PROMPT,
            "longmemevalMaterialArmA": LME_MATERIAL_A,
            "memoryagentbench": MAB_PROMPT,
            "memoryagentbenchMaterialArmA": MAB_MATERIAL_A,
        },
    }
    os.makedirs(os.path.dirname(args.manifest), exist_ok=True)
    with open(args.manifest, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2, ensure_ascii=False)
        f.write("\n")
    print(f"{len(chosen)} LongMemEval + {len(mab_items)} MemoryAgentBench items -> {args.manifest}")


def lme_date(text: str) -> datetime:
    return datetime.strptime(text[:10] + " " + text[-5:], "%Y/%m/%d %H:%M")


def write_lme(q: dict, dest: str) -> dict:
    """One Markdown file per session, chronological, named by date and position; no original ids."""
    sessions = os.path.join(dest, "workspace", "sessions")
    os.makedirs(sessions)
    order = sorted(range(len(q["haystack_sessions"])), key=lambda i: (lme_date(q["haystack_dates"][i]), i))
    key = {"answerSessionIds": q["answer_session_ids"], "files": {}}
    for pos, i in enumerate(order, start=1):
        date = q["haystack_dates"][i]
        stamp = lme_date(date)
        name = f"{stamp:%Y-%m-%d}_{stamp:%H%M}_s{pos:02d}.md"
        lines = [f"# Chat session {pos}", "", f"Date: {date}", ""]
        for turn in q["haystack_sessions"][i]:
            lines += [f"**{turn['role']}:** {turn['content'].strip()}", ""]
        with open(os.path.join(sessions, name), "w", encoding="utf-8") as f:
            f.write("\n".join(lines))
        sid = q["haystack_session_ids"][i]
        key["files"][f"sessions/{name}"] = {"originalSessionId": sid,
                                             "evidence": sid in q["answer_session_ids"]}
    return key


def materialize(args: argparse.Namespace) -> None:
    with open(args.manifest, encoding="utf-8") as f:
        manifest = json.load(f)
    if os.path.exists(args.out):
        sys.exit(f"{args.out} already exists; materialize into a new folder")
    lme_meta = manifest["benchmarks"]["longmemeval"]
    if sha256_file(args.lme) != lme_meta["sha256"]:
        sys.exit("longmemeval file does not match the manifest sha256")
    lme = load_lme(args.lme)
    prompts = manifest["prompts"]
    items = []
    for entry in lme_meta["items"]:
        q = lme[entry["questionId"]]
        dest = os.path.join(args.out, entry["id"].replace(":", "_"))
        key = write_lme(q, dest)
        with open(os.path.join(dest, "key.json"), "w", encoding="utf-8") as f:
            json.dump(key, f, indent=2)
        items.append({
            "id": entry["id"], "benchmark": "longmemeval", "stratum": entry["stratum"],
            "questionType": q["question_type"], "abstention": q["question_id"].endswith("_abs"),
            "question": q["question"], "questionDate": q["question_date"], "answer": q["answer"],
            "inItem11Fixed30": entry["inItem11Fixed30"], "material": os.path.basename(dest),
            "promptTemplate": "longmemeval",
            "promptFields": {"date": q["question_date"], "question": q["question"]},
        })
    mab_meta = manifest["benchmarks"].get("memoryagentbench")
    if mab_meta:
        if sha256_file(args.mab) != mab_meta["sha256"]:
            sys.exit("MemoryAgentBench file does not match the manifest sha256")
        mab = load_mab(args.mab)
        for entry in mab_meta["items"]:
            row = mab[entry["subDataset"]]
            size = entry["subDataset"].rsplit("_", 1)[1]
            shared = os.path.join(args.out, f"mab_facts_{size}")
            if not os.path.exists(shared):
                os.makedirs(os.path.join(shared, "workspace"))
                with open(os.path.join(shared, "workspace", "facts.md"), "w", encoding="utf-8") as f:
                    f.write(row["context"])
            items.append({
                "id": entry["id"], "benchmark": "memoryagentbench", "stratum": entry["subDataset"],
                "question": row["questions"][entry["index"]], "answer": list(row["answers"][entry["index"]]),
                "qaPairId": entry["qaPairId"], "material": os.path.basename(shared),
                "promptTemplate": "memoryagentbench",
                "promptFields": {"question": row["questions"][entry["index"]]},
            })
    with open(os.path.join(args.out, "items.jsonl"), "w", encoding="utf-8") as f:
        for item in items:
            f.write(json.dumps(item, ensure_ascii=False) + "\n")
    with open(os.path.join(args.out, "prompts.json"), "w", encoding="utf-8") as f:
        json.dump(prompts, f, indent=2, ensure_ascii=False)
    digest = tree_digest(args.out)
    with open(os.path.join(args.out, "material.sha256"), "w") as f:
        f.write(digest + "\n")
    print(f"{len(items)} items, material digest {digest}")


def tree_digest(root: str) -> str:
    """sha256 over sorted `<relative path>\\0<file sha256>\\n` of every file except the digest itself."""
    h = hashlib.sha256()
    paths = []
    for base, _dirs, files in os.walk(root):
        for name in files:
            rel = os.path.relpath(os.path.join(base, name), root)
            if rel != "material.sha256":
                paths.append(rel)
    for rel in sorted(paths):
        h.update(f"{rel}\0{sha256_file(os.path.join(root, rel))}\n".encode())
    return h.hexdigest()


def main() -> None:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)
    for name in ("select", "materialize"):
        p = sub.add_parser(name)
        p.add_argument("--lme", required=True)
        p.add_argument("--mab")
        p.add_argument("--manifest", required=True)
        if name == "select":
            p.add_argument("--lme-revision", required=True)
            p.add_argument("--lme-repo-commit", required=True)
            p.add_argument("--mab-revision")
            p.add_argument("--mab-repo-commit")
        else:
            p.add_argument("--out", required=True)
    args = parser.parse_args()
    if args.cmd == "select":
        select(args)
    else:
        materialize(args)


if __name__ == "__main__":
    main()
