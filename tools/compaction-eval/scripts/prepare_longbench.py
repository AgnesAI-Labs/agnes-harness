#!/usr/bin/env python3
"""LongBench v1 fixed-60 preparation for the compaction acceptance kit (test-plan item 04).

Standard library only. Run with `python3 -I`:

  python3 -I scripts/prepare_longbench.py select      --src <dir> --manifest manifests/longbench-60.json
  python3 -I scripts/prepare_longbench.py materialize --src <dir> --manifest manifests/longbench-60.json --out <dir>
  python3 -I scripts/prepare_longbench.py prompts     --src-file <dataset2prompt.json> [--maxlen-file <dataset2maxlen.json>]
                                                      --out manifests/longbench-prompts.json

`<dir>` for --src holds the three upstream files multifieldqa_zh.jsonl, qasper.jsonl and hotpotqa.jsonl,
extracted unchanged from `data/` inside data.zip of the Hugging Face dataset THUDM/LongBench at the
pinned revision below. Nothing here uses the network: files are fetched by hand (curl) and checked by
sha256 before use.

Selection rule (also written into the manifest):
  for each dataset, sort the items by est_tokens(context) ascending (ties by _id ascending), split the
  sorted list into three terciles short / medium / long (equal counts; a remainder goes to the earlier
  tiers, so 200 items give 67 / 67 / 66), and inside each tercile take the items with the smallest
  sha256(_id) hex digests: 7 short, 7 medium, 6 long = 20 per dataset, 60 in total.
"""

import argparse
import hashlib
import json
import math
import os
import sys

SCHEMA_MANIFEST = "compaction-eval/longbench-60/v1"
SCHEMA_PROMPTS = "compaction-eval/longbench-prompts/v1"

# --- upstream pins ---------------------------------------------------------------------------------
UPSTREAM_REPO = "https://github.com/THUDM/LongBench"
UPSTREAM_REPO_SUBDIR = "LongBench/"
UPSTREAM_REPO_COMMIT = "2e00731f8d0bff23dc4325161044d0ed8af94c1e"
HF_DATASET = "THUDM/LongBench"
HF_DATASET_RESOLVED = "zai-org/LongBench"  # huggingface.co redirects THUDM/LongBench here (2026-12-11)
HF_REVISION = "5e628be450b7e67fb7ae6e201bd6d8f7056f7672"
DATA_ZIP_URL = "https://huggingface.co/datasets/%s/resolve/%s/data.zip" % (HF_DATASET, HF_REVISION)
DATA_ZIP_SHA256 = "cb45b11a4133c6bc1d6a44b0f8e701335ff1e543195db1103472e575857f7f64"
DATA_ZIP_BYTES = 113932529
SOURCE_SHA256 = {
    "multifieldqa_zh": "e5b4fd1a437c53c1c9e4e31eda7a259110b06d14be79c3ec455008c11fb9fab5",
    "qasper": "29aa07d2a63f36f4fb8e8cd200a3428ee3126d750bde6af1c8f9bc41c2366854",
    "hotpotqa": "a0005ab2a1bc2ac3a70352dccbf96cccc4e0aac6bb677f6a55180fa51b92ef6f",
}
PROMPT_FILE = "LongBench/config/dataset2prompt.json"
PROMPT_FILE_SHA256 = "56d22ad4f382169c2b8a11ff4c982a4a1bea096c8152b0f0b85b64686b157c30"
MAXLEN_FILE = "LongBench/config/dataset2maxlen.json"
MAXLEN_FILE_SHA256 = "72966b3c0933e214591637fb085798c5e687ebff4ddaab5d99bbc31120532022"

# --- selection constants ---------------------------------------------------------------------------
DATASETS = ("multifieldqa_zh", "qasper", "hotpotqa")
TIERS = ("short", "medium", "long")
QUOTA = {"short": 7, "medium": 7, "long": 6}
SOURCE_FIELDS = ("input", "context", "answers", "length", "dataset", "language", "all_classes", "_id")
MATERIAL_FILE = "longbench-60.jsonl"
MATERIAL_KEYS = ("id", "dataset", "_id", "tier", "input", "context", "answers", "all_classes", "length",
                 "contextChars", "estTokens")

SELECTION_RULE = (
    "For each dataset (multifieldqa_zh, qasper, hotpotqa; all 200 upstream items each): sort the items by "
    "estTokens(context) ascending, ties broken by _id ascending; split the sorted list into three terciles "
    "named short, medium, long with equal counts (a remainder goes to the earlier tiers: 200 items -> 67 / 67 / 66); "
    "inside each tercile take the items with the smallest sha256(_id as UTF-8) hex digests, in ascending digest "
    "order: 7 short, 7 medium, 6 long = 20 per dataset, 60 in total. Manifest order = dataset order above, then "
    "short, medium, long, then ascending sha256(_id)."
)
ESTIMATOR_RULE = (
    "estTokens(s) = ceil(0.3 * A + 0.6 * N), A = number of ASCII characters (Unicode code point < 128), "
    "N = number of all other characters; characters are Unicode code points (not UTF-16 units, not bytes). "
    "Same definition as estTokens() in lib/common.ts."
)
HASH_RULE = (
    "contextSha256 / inputSha256 = sha256 of the field's UTF-8 bytes; answersSha256 = sha256 of the UTF-8 bytes of "
    "json.dumps(answers, ensure_ascii=False, separators=(',', ':')); contextChars = number of Unicode code points "
    "of context; length = the upstream `length` field, unchanged."
)
MATERIAL_RULE = (
    "longbench-60.jsonl: one JSON object per item in manifest order, each written as "
    "json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(',', ':')) + '\\n', UTF-8. "
    "materialSha256 is the sha256 of that file's bytes."
)


class PrepError(Exception):
    pass


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha256_text(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def est_tokens(text):
    """Kit token estimator: ceil(0.3 * ASCII characters + 0.6 * non-ASCII characters)."""
    ascii_count = len(text.encode("ascii", "ignore"))
    other_count = len(text) - ascii_count
    estimate = math.ceil(0.3 * ascii_count + 0.6 * other_count)
    # The float form above is what the other kit code uses; it always equals the exact integer form.
    if estimate != (3 * ascii_count + 6 * other_count + 9) // 10:
        raise PrepError("est_tokens: float and integer forms disagree for A=%d N=%d" % (ascii_count, other_count))
    return estimate


def answers_sha256(answers):
    return sha256_text(json.dumps(answers, ensure_ascii=False, separators=(",", ":")))


def median(values):
    ordered = sorted(values)
    count = len(ordered)
    middle = count // 2
    if count % 2:
        return ordered[middle]
    total = ordered[middle - 1] + ordered[middle]
    return total // 2 if total % 2 == 0 else total / 2.0


def load_sources(src_dir, expected_sha256):
    """Read and verify the three source files; return ({dataset: [row, ...]}, {dataset: sha256})."""
    rows_by_dataset = {}
    for dataset in DATASETS:
        path = os.path.join(src_dir, dataset + ".jsonl")
        if not os.path.isfile(path):
            raise PrepError("missing source file: %s" % path)
        with open(path, "rb") as handle:
            data = handle.read()
        digest = sha256_bytes(data)
        if digest != expected_sha256[dataset]:
            raise PrepError("sha256 mismatch for %s: got %s, expected %s" % (path, digest, expected_sha256[dataset]))
        rows = []
        seen = set()
        for line_number, raw in enumerate(data.split(b"\n"), 1):
            if not raw.strip():
                continue
            row = json.loads(raw.decode("utf-8"))
            for field in SOURCE_FIELDS:
                if field not in row:
                    raise PrepError("%s line %d: field %r is missing" % (path, line_number, field))
            if row["dataset"] != dataset:
                raise PrepError("%s line %d: dataset field is %r" % (path, line_number, row["dataset"]))
            if not isinstance(row["_id"], str) or not row["_id"] or row["_id"] in seen:
                raise PrepError("%s line %d: _id is empty, not a string, or repeated" % (path, line_number))
            if not isinstance(row["context"], str) or not isinstance(row["input"], str):
                raise PrepError("%s line %d: context / input is not a string" % (path, line_number))
            if not isinstance(row["answers"], list) or not row["answers"]:
                raise PrepError("%s line %d: answers is not a non-empty list" % (path, line_number))
            seen.add(row["_id"])
            rows.append(row)
        rows_by_dataset[dataset] = rows
    return rows_by_dataset


def run_selection(rows_by_dataset):
    """Apply the selection rule. Returns (selected, tier_stats); selected = [(manifest item, source row), ...]."""
    selected = []
    tier_stats = {}
    for dataset in DATASETS:
        rows = rows_by_dataset[dataset]
        estimates = {row["_id"]: est_tokens(row["context"]) for row in rows}
        ranked = sorted(rows, key=lambda row: (estimates[row["_id"]], row["_id"]))
        base, remainder = divmod(len(ranked), len(TIERS))
        start = 0
        tier_stats[dataset] = {}
        for index, tier in enumerate(TIERS):
            size = base + (1 if index < remainder else 0)
            pool = ranked[start:start + size]
            start += size
            if len(pool) < QUOTA[tier]:
                raise PrepError("%s/%s: tercile has %d items, quota is %d" % (dataset, tier, len(pool), QUOTA[tier]))
            picked = sorted(pool, key=lambda row: sha256_text(row["_id"]))[:QUOTA[tier]]
            pool_estimates = [estimates[row["_id"]] for row in pool]
            picked_estimates = [estimates[row["_id"]] for row in picked]
            tier_stats[dataset][tier] = {
                "poolCount": len(pool),
                "poolEstTokens": {"min": min(pool_estimates), "median": median(pool_estimates),
                                  "max": max(pool_estimates)},
                "selectedCount": len(picked),
                "selectedEstTokens": {"min": min(picked_estimates), "median": median(picked_estimates),
                                      "max": max(picked_estimates)},
            }
            for row in picked:
                item = {
                    "id": "%s:%s" % (dataset, row["_id"]),
                    "dataset": dataset,
                    "_id": row["_id"],
                    "tier": tier,
                    "length": row["length"],
                    "contextChars": len(row["context"]),
                    "estTokens": estimates[row["_id"]],
                    "contextSha256": sha256_text(row["context"]),
                    "inputSha256": sha256_text(row["input"]),
                    "answersSha256": answers_sha256(row["answers"]),
                }
                selected.append((item, row))
    return selected, tier_stats


def render_material(selected):
    """Bytes of longbench-60.jsonl for the selected items, in order."""
    lines = []
    for item, row in selected:
        record = {
            "id": item["id"],
            "dataset": item["dataset"],
            "_id": item["_id"],
            "tier": item["tier"],
            "input": row["input"],
            "context": row["context"],
            "answers": row["answers"],
            "all_classes": row["all_classes"],
            "length": row["length"],
            "contextChars": item["contextChars"],
            "estTokens": item["estTokens"],
        }
        if tuple(record.keys()) != MATERIAL_KEYS:
            raise PrepError("internal error: material keys changed")
        lines.append(json.dumps(record, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n")
    return "".join(lines).encode("utf-8")


def write_bytes_atomic(path, data):
    directory = os.path.dirname(os.path.abspath(path))
    os.makedirs(directory, exist_ok=True)
    temporary = path + ".tmp-%d" % os.getpid()
    with open(temporary, "wb") as handle:
        handle.write(data)
    os.replace(temporary, path)


def write_json(path, value):
    write_bytes_atomic(path, (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))


def build_manifest(selected, tier_stats, rows_by_dataset):
    material = render_material(selected)
    items = [item for item, _ in selected]
    return {
        "schema": SCHEMA_MANIFEST,
        "name": "longbench-60",
        "description": "Fixed 60-item subset of LongBench v1 (multifieldqa_zh, qasper, hotpotqa; 20 each) for the "
                       "context auto-compaction acceptance kit. Holds hashes only; the texts are rebuilt from the "
                       "upstream files with `prepare_longbench.py materialize`.",
        "upstream": {
            "repo": UPSTREAM_REPO,
            "repoSubdir": UPSTREAM_REPO_SUBDIR,
            "repoCommit": UPSTREAM_REPO_COMMIT,
            "hfDataset": HF_DATASET,
            "hfDatasetResolved": HF_DATASET_RESOLVED,
            "hfRevision": HF_REVISION,
            "dataZipUrl": DATA_ZIP_URL,
            "dataZipSha256": DATA_ZIP_SHA256,
            "dataZipBytes": DATA_ZIP_BYTES,
            "sources": {
                dataset: {
                    "file": "data/%s.jsonl" % dataset,
                    "sha256": SOURCE_SHA256[dataset],
                    "items": len(rows_by_dataset[dataset]),
                }
                for dataset in DATASETS
            },
        },
        "estimator": {"name": "estTokens", "rule": ESTIMATOR_RULE},
        "selection": {
            "rule": SELECTION_RULE,
            "datasets": list(DATASETS),
            "tiers": list(TIERS),
            "quotaPerDataset": dict(QUOTA),
            "tierStats": tier_stats,
        },
        "hashes": HASH_RULE,
        "material": {"file": MATERIAL_FILE, "rule": MATERIAL_RULE, "keys": sorted(MATERIAL_KEYS),
                     "bytes": len(material)},
        "materialSha256": sha256_bytes(material),
        "count": len(items),
        "maxEstTokens": max(item["estTokens"] for item in items),
        "items": items,
    }


def command_select(args):
    rows_by_dataset = load_sources(args.src, SOURCE_SHA256)
    selected, tier_stats = run_selection(rows_by_dataset)
    manifest = build_manifest(selected, tier_stats, rows_by_dataset)
    if manifest["count"] != 60:
        raise PrepError("selected %d items, expected 60" % manifest["count"])
    write_json(args.manifest, manifest)
    print("manifest: %s" % args.manifest)
    print("items: %d  maxEstTokens: %d" % (manifest["count"], manifest["maxEstTokens"]))
    for dataset in DATASETS:
        for tier in TIERS:
            stats = tier_stats[dataset][tier]
            print("%-16s %-6s pool n=%d est %s  selected n=%d est %s" % (
                dataset, tier, stats["poolCount"], json.dumps(stats["poolEstTokens"], sort_keys=True),
                stats["selectedCount"], json.dumps(stats["selectedEstTokens"], sort_keys=True)))
    print("materialSha256: %s" % manifest["materialSha256"])
    return 0


def command_materialize(args):
    with open(args.manifest, "rb") as handle:
        manifest = json.loads(handle.read().decode("utf-8"))
    if manifest.get("schema") != SCHEMA_MANIFEST:
        raise PrepError("manifest schema is %r, expected %r" % (manifest.get("schema"), SCHEMA_MANIFEST))
    upstream = manifest["upstream"]
    for key, pinned in (("repoCommit", UPSTREAM_REPO_COMMIT), ("hfRevision", HF_REVISION),
                        ("dataZipSha256", DATA_ZIP_SHA256)):
        if upstream.get(key) != pinned:
            raise PrepError("manifest upstream.%s is %r, this script pins %r" % (key, upstream.get(key), pinned))
    manifest_sha256 = {dataset: upstream["sources"][dataset]["sha256"] for dataset in DATASETS}
    if manifest_sha256 != SOURCE_SHA256:
        raise PrepError("manifest source sha256 values differ from the values pinned in this script")

    rows_by_dataset = load_sources(args.src, manifest_sha256)
    selected, tier_stats = run_selection(rows_by_dataset)
    items = [item for item, _ in selected]
    wanted = manifest["items"]
    if len(items) != len(wanted) or len(wanted) != manifest.get("count"):
        raise PrepError("item count: rebuilt %d, manifest lists %d, manifest count %r"
                        % (len(items), len(wanted), manifest.get("count")))
    for position, (rebuilt, listed) in enumerate(zip(items, wanted)):
        if rebuilt != listed:
            raise PrepError("item %d differs from the manifest:\n  rebuilt: %s\n  manifest: %s" % (
                position, json.dumps(rebuilt, ensure_ascii=False, sort_keys=True),
                json.dumps(listed, ensure_ascii=False, sort_keys=True)))
    if manifest["selection"].get("tierStats") != tier_stats:
        raise PrepError("tier statistics differ from the manifest")

    material = render_material(selected)
    digest = sha256_bytes(material)
    if digest != manifest["materialSha256"]:
        raise PrepError("material sha256 mismatch: built %s, manifest %s (nothing written)"
                        % (digest, manifest["materialSha256"]))
    out_path = os.path.join(args.out, MATERIAL_FILE)
    write_bytes_atomic(out_path, material)
    with open(out_path, "rb") as handle:
        on_disk = sha256_bytes(handle.read())
    if on_disk != manifest["materialSha256"]:
        raise PrepError("written file %s has sha256 %s, manifest %s" % (out_path, on_disk, manifest["materialSha256"]))
    print("wrote: %s (%d items, %d bytes)" % (out_path, len(items), len(material)))
    print("sha256: %s" % on_disk)
    print("matches manifest materialSha256: yes")
    return 0


def split_template(dataset, template):
    if not isinstance(template, str):
        raise PrepError("%s: template is not a string" % dataset)
    if template.count("{context}") != 1 or template.count("{input}") != 1:
        raise PrepError("%s: template must hold exactly one {context} and one {input}" % dataset)
    leftover = template.replace("{context}", "").replace("{input}", "")
    if "{" in leftover or "}" in leftover:
        raise PrepError("%s: template has braces other than {context} and {input}" % dataset)
    cut = template.index("{context}") + len("{context}")
    doc_turn, question_turn = template[:cut], template[cut:]
    if "{input}" not in question_turn or doc_turn + question_turn != template:
        raise PrepError("%s: {input} is not after {context}" % dataset)
    return doc_turn, question_turn


def read_pinned_json(path, expected_sha256, label):
    with open(path, "rb") as handle:
        data = handle.read()
    digest = sha256_bytes(data)
    if digest != expected_sha256:
        raise PrepError("sha256 mismatch for %s (%s): got %s, expected %s" % (label, path, digest, expected_sha256))
    return json.loads(data.decode("utf-8"))


def command_prompts(args):
    templates = read_pinned_json(args.src_file, PROMPT_FILE_SHA256, PROMPT_FILE)
    max_new_tokens = read_pinned_json(args.maxlen_file, MAXLEN_FILE_SHA256, MAXLEN_FILE) if args.maxlen_file else None
    raw_base = "https://raw.githubusercontent.com/THUDM/LongBench/%s/" % UPSTREAM_REPO_COMMIT
    prompts = {}
    for dataset in DATASETS:
        template = templates[dataset]
        doc_turn, question_turn = split_template(dataset, template)
        entry = {"template": template, "docTurn": doc_turn, "questionTurn": question_turn}
        if max_new_tokens is not None:
            entry["upstreamMaxNewTokens"] = max_new_tokens[dataset]
        prompts[dataset] = entry
    upstream = {
        "repo": UPSTREAM_REPO,
        "repoCommit": UPSTREAM_REPO_COMMIT,
        "promptFile": PROMPT_FILE,
        "promptFileUrl": raw_base + PROMPT_FILE,
        "promptFileSha256": PROMPT_FILE_SHA256,
    }
    if max_new_tokens is not None:
        upstream.update({"maxlenFile": MAXLEN_FILE, "maxlenFileUrl": raw_base + MAXLEN_FILE,
                         "maxlenFileSha256": MAXLEN_FILE_SHA256})
    write_json(args.out, {
        "schema": SCHEMA_PROMPTS,
        "upstream": upstream,
        "rule": "template = the upstream prompt, verbatim. docTurn = the template up to and including {context}; "
                "questionTurn = the rest (holds {input}); docTurn + questionTurn == template. Each template has "
                "exactly one {context}, one {input} and no other braces, so a literal replace of the two "
                "placeholders gives the same text as upstream pred.py (prompt_format.format(**json_obj)). "
                "upstreamMaxNewTokens = upstream generation cap (max_new_tokens) for the dataset, for reference.",
        "prompts": prompts,
    })
    print("prompts: %s" % args.out)
    for dataset in DATASETS:
        print("%-16s docTurn %d chars, questionTurn %d chars" % (
            dataset, len(prompts[dataset]["docTurn"]), len(prompts[dataset]["questionTurn"])))
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description="LongBench v1 fixed-60 preparation (compaction eval kit).")
    commands = parser.add_subparsers(dest="command")
    commands.required = True

    select = commands.add_parser("select", help="verify the sources, pick the 60 items, write the manifest")
    select.add_argument("--src", required=True, help="directory with the three upstream .jsonl files")
    select.add_argument("--manifest", required=True, help="manifest file to write")
    select.set_defaults(handler=command_select)

    materialize = commands.add_parser("materialize", help="re-verify against the manifest, write longbench-60.jsonl")
    materialize.add_argument("--src", required=True, help="directory with the three upstream .jsonl files")
    materialize.add_argument("--manifest", required=True, help="manifest written by select")
    materialize.add_argument("--out", required=True, help="output directory")
    materialize.set_defaults(handler=command_materialize)

    prompts = commands.add_parser("prompts", help="write the prompt manifest from the pinned upstream config file")
    prompts.add_argument("--src-file", required=True, help="local copy of %s at the pinned commit" % PROMPT_FILE)
    prompts.add_argument("--maxlen-file", help="local copy of %s at the pinned commit (optional)" % MAXLEN_FILE)
    prompts.add_argument("--out", required=True, help="prompt manifest file to write")
    prompts.set_defaults(handler=command_prompts)

    args = parser.parse_args(argv)
    try:
        return args.handler(args)
    except PrepError as error:
        sys.stderr.write("error: %s\n" % error)
        return 1


if __name__ == "__main__":
    sys.exit(main())
