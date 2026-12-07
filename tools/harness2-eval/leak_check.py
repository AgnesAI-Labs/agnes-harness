"""Audit the frozen #26 harness and improver material using local files only."""

from __future__ import annotations

import argparse
import codecs
import hashlib
import json
import re
import statistics
import tomllib
from collections import defaultdict
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass
from html import escape
from pathlib import Path, PurePosixPath
from typing import Any

MAX_TEXT_BYTES = 5 * 1024 * 1024
COMMON_IDENTIFIERS = {
    "__init__.py", "__main__.py", "setup.py", "setup.cfg", "pyproject.toml",
    "readme.md", "test.sh", "conftest.py", "tests", "solution", "solve.sh",
    "instruction.md", "task.toml", "verifier.toml", "gold.patch", "license",
    "makefile", "dockerfile", "package.json", "requirements.txt", "synthetic",
}
KIND_LABELS = {"task_id": "任务 ID", "repo": "仓库", "gold_path": "补丁路径", "injected_basename": "注入测试文件名"}
DIFF_PATHS = re.compile(r'("a/(?:\\.|[^"\\])*"|a/.+?) ("b/(?:\\.|[^"\\])*"|b/.+)')
SAME_DIFF_PATH = re.compile(r"a/(.+) b/\1")


def raise_walk_error(error: OSError) -> None:
    raise error


def files(root: Path) -> Iterator[Path]:
    for directory, subdirs, names in root.walk(on_error=raise_walk_error):
        subdirs.sort()
        for name in sorted(names):
            path = directory / name
            if path.is_file():
                yield path


def gold_paths(patch: Path) -> set[str]:
    paths = set()
    if not patch.is_file():
        return paths
    prefix = "diff --git "
    for line in patch.read_text(encoding="utf-8", errors="replace").splitlines():
        if not line.startswith(prefix):
            continue
        header = line[len(prefix):]
        # An unquoted path can itself contain the separator " b/".
        if same := SAME_DIFF_PATH.fullmatch(header):
            sides = ("a/" + same[1],)
        elif match := DIFF_PATHS.fullmatch(header):
            sides = match.groups()
        else:
            continue
        for raw in sides:
            if raw.startswith('"'):
                raw = codecs.escape_decode(raw[1:-1].encode("utf-8"))[0].decode("utf-8", errors="replace")
            path = PurePosixPath(raw[2:])
            if path.parts and not path.is_absolute() and ".." not in path.parts:
                paths.add(path.as_posix())
    return paths


@dataclass
class Task:
    grams: set[str]
    artifacts: set[str]
    changed_paths: set[str]

    @classmethod
    def read(cls, root: Path, ngram: int) -> Task:
        statement = " ".join((root / "instruction.md").read_text(encoding="utf-8").lower().split())
        grams = {statement[i:i + ngram] for i in range(len(statement) - ngram + 1)}
        artifacts = {
            path.relative_to(root).as_posix()
            for subtree in (root / "tests", root / "solution") if subtree.is_dir()
            for path in files(subtree)
        }
        return cls(grams, artifacts, gold_paths(root / "tests" / "gold.patch"))


def repo_names(root: Path) -> dict[str, str]:
    repos = {}
    for path in sorted(root.glob("*/task.toml")):
        with path.open("rb") as stream:
            repos[path.parent.name] = tomllib.load(stream)["metadata"]["repo"]
    return repos


# The least Jaccard a pair needs to count as a near duplicate, whatever the outlier rule gives.
THRESHOLD_FLOOR = 0.2
# Identifier kinds whose hits only need a reading: a repository name can be an ordinary word or a module that
# another repository ships too (django.contrib.humanize), so a hit is listed for review, not counted as a leak.
REVIEW_KINDS = {"repo"}


def similarity(
    tasks: dict[str, Task], acceptance: list[str], dev_used: set[str], train: set[str], top: int,
) -> tuple[float | None, dict[str, list[dict[str, Any]]]]:
    pairs = []
    peers = sorted(dev_used | train)
    for accept_id in acceptance:
        left = tasks[accept_id].grams
        for peer in peers:
            right = tasks[peer].grams
            union_size = len(left | right)
            pairs.append({
                "acceptance": accept_id, "peer": peer, "dev_used": peer in dev_used,
                "train": peer in train,
                "jaccard": len(left & right) / union_size if union_size else 0.0,
            })
    pairs.sort(key=lambda p: (-p["jaccard"], p["acceptance"], p["peer"]))
    scores = [p["jaccard"] for p in pairs if p["train"]]
    threshold = None
    if len(scores) == 1:
        threshold = scores[0]
    elif scores:
        q1, _, q3 = statistics.quantiles(scores, n=4, method="inclusive")
        threshold = q3 + 3 * (q3 - q1)
    # Most statement pairs share almost no 5-grams, so Q1 = Q3 = 0 and the outlier rule alone flags every pair.
    if threshold is not None:
        threshold = max(threshold, THRESHOLD_FLOOR)
    above = [p for p in pairs if threshold is not None and p["jaccard"] > threshold]
    return threshold, {"pairs_above": above, "top": pairs[:top]}


def same_repo_rows(
    repos: dict[str, str], acceptance: list[str], dev_used: set[str], train: set[str],
    test: set[str], outliers: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    train_repos = {repos[task_id] for task_id in train}
    test_repos = {repos[task_id] for task_id in test}
    rows = []
    for task_id in acceptance:
        repo = repos[task_id]
        synthetic = repo.startswith("synthetic")
        if synthetic:
            peers = {p["peer"] for p in outliers if p["acceptance"] == task_id}
        else:
            peers = {peer for peer in dev_used | train if repos[peer] == repo}
        rows.append({
            "acceptance": task_id, "repo": repo, "match_basis": "similarity" if synthetic else "repo",
            "dev_used": sorted(peers & dev_used), "train": sorted(peers & train),
            "test_only_repo": repo in test_repos and repo not in train_repos,
        })
    return rows


def file_digests(root: Path, paths: set[str]) -> dict[str, list[str]]:
    digests = defaultdict(list)
    for path in sorted(paths):
        with (root / path).open("rb") as stream:
            digests[hashlib.file_digest(stream, "sha256").hexdigest()].append(path)
    return dict(digests)


def overlap_rows(
    root: Path, tasks: dict[str, Task], acceptance: list[str], dev_used: set[str],
) -> list[dict[str, Any]]:
    digests = {task_id: file_digests(root / task_id, tasks[task_id].artifacts) for task_id in set(acceptance) | dev_used}
    rows = []
    for accept_id in acceptance:
        for peer in sorted(dev_used):
            left, right = digests[accept_id], digests[peer]
            rows.append({
                "acceptance": accept_id, "dev_used": peer,
                "shared_paths": sorted(tasks[accept_id].artifacts & tasks[peer].artifacts),
                "identical_contents": [
                    {"sha256": digest, "acceptance_paths": left[digest], "dev_paths": right[digest]}
                    for digest in sorted(left.keys() & right.keys())
                ],
                "shared_gold_paths": sorted(tasks[accept_id].changed_paths & tasks[peer].changed_paths),
            })
    return rows


def id_variants(ids: Iterable[str]) -> set[str]:
    return {variant for name in ids for variant in (name, name.replace("-", "_"), name.replace("_", "-"))}


def acceptance_identifiers(
    tasks: dict[str, Task], repos: dict[str, str], acceptance: list[str], seen: set[str],
) -> dict[str, set[str]]:
    unseen_repos = {repos[task_id] for task_id in acceptance} - {
        repo for task_id, repo in repos.items() if task_id not in acceptance or task_id in seen
    }
    seen_ids = {value.casefold() for value in id_variants(seen)}
    seen_gold = {path for task_id in seen for path in tasks[task_id].changed_paths}
    seen_basenames = {path.rsplit("/", 1)[-1] for task_id in seen for path in tasks[task_id].artifacts}
    candidates = {
        "task_id": {value for value in id_variants(acceptance) if value.casefold() not in seen_ids},
        "repo": unseen_repos,
        "gold_path": {path for task_id in acceptance for path in tasks[task_id].changed_paths} - seen_gold,
        "injected_basename": {
            path.rsplit("/", 1)[-1] for task_id in acceptance for path in tasks[task_id].artifacts
            if path.startswith("tests/injected/")
        } - seen_basenames,
    }
    return {
        kind: {value for value in values if len(value) >= 6 and value.casefold() not in COMMON_IDENTIFIERS}
        for kind, values in candidates.items()
    }


def scan(roots: list[tuple[str, Path]], identifiers: dict[str, set[str]]) -> list[dict[str, Any]]:
    hits = []
    exact = [(kind, value) for kind, values in identifiers.items() if kind != "task_id" for value in sorted(values)]
    task_ids = [(value, value.casefold()) for value in sorted(identifiers["task_id"])]
    for label, root in roots:
        for path in files(root):
            if path.stat().st_size > MAX_TEXT_BYTES:
                continue
            with path.open("rb") as stream:
                head = stream.read(8192)
                if b"\0" in head:
                    continue
                data = head + stream.read(MAX_TEXT_BYTES - len(head) + 1)
            if len(data) > MAX_TEXT_BYTES:
                continue
            content = data.decode("utf-8", errors="replace")
            folded = content.casefold() if task_ids else ""
            matching = [(kind, value, value) for kind, value in exact if value in content]
            matching.extend(("task_id", value, needle) for value, needle in task_ids if needle in folded)
            if not matching:
                continue
            relative = path.relative_to(root).as_posix()
            for number, line in enumerate(content.split("\n"), 1):
                folded_line = line.casefold() if task_ids else ""
                for kind, value, needle in matching:
                    if needle in (folded_line if kind == "task_id" else line):
                        hits.append({"identifier": value, "kind": kind, "root": label, "path": relative, "line": number})
    return hits


def markdown_table(headers: Sequence[str], rows: Iterable[Sequence[object]]) -> str:
    def cell(value: object) -> str:
        if isinstance(value, bool):
            return "是" if value else "否"
        if isinstance(value, list):
            return "、".join(cell(item) for item in value) or "—"
        return escape(str(value)).replace("\\", "\\\\").replace("|", "\\|").replace("\r", "\\r").replace("\n", "\\n")

    lines = ["| " + " | ".join(headers) + " |", "| " + " | ".join("---" for _ in headers) + " |"]
    lines.extend("| " + " | ".join(map(cell, row)) + " |" for row in rows)
    if len(lines) == 2:
        lines.append("| " + " | ".join(["无"] + ["—"] * (len(headers) - 1)) + " |")
    return "\n".join(lines)


def markdown(report: dict[str, Any]) -> str:
    params, threshold = report["params"], report["threshold"]
    verdict = "通过" if report["verdict"]["pass"] else "未通过"
    summary = "；".join(report["verdict"]["reasons"])
    cutoff = "无训练配对，未计算阈值" if threshold is None else f"阈值为 {threshold}"
    sections = [
        "# TC-26-04 泄漏检查",
        f"**判定：{verdict}。** {summary}",
        f"验收题 {len(params['acceptance'])} 道，实际 dev 题 {len(params['dev_used'])} 道，"
        f"训练题 {len(params['train'])} 道，改进库 {params['library_count']} 个。",
        "## 同仓库与合成题",
        "合成题按说明文本相似度筛选。仅测试集仓库按切分中的仓库名统计。",
        markdown_table(("验收题", "仓库", "配对依据", "实际 dev", "训练集", "仅测试集仓库"), (
            (r["acceptance"], r["repo"], "相似度" if r["match_basis"] == "similarity" else "仓库名",
             r["dev_used"], r["train"], r["test_only_repo"]) for r in report["same_repo"]
        )),
        "## 说明文本相似度",
        f"统一小写并合并空白后，计算字符 {params['ngram']}-gram Jaccard。{cutoff}。"
        "以所有验收 × 训练配对的分数计算 Q3 + 3 × IQR，四分位数采用包含端点的线性插值。"
        "分数严格高于阈值的配对列为离群。",
    ]
    for title, key in (("高于阈值", "pairs_above"), (f"前 {params['top']} 对", "top")):
        sections.extend((f"### {title}", markdown_table(("验收题", "配对题", "实际 dev", "训练集", "Jaccard"), (
            (p["acceptance"], p["peer"], p["dev_used"], p["train"], f"{p['jaccard']:.8g}")
            for p in report["similarity"][key]
        ))))
    sections.extend((
        "## 测试与解法重叠",
        markdown_table(("验收题", "实际 dev", "共同路径", "相同内容（SHA-256、验收路径 ⇄ dev 路径）", "共同补丁路径"), (
            (r["acceptance"], r["dev_used"], r["shared_paths"], [
                f"{d['sha256']}：{', '.join(d['acceptance_paths'])} ⇄ {', '.join(d['dev_paths'])}"
                for d in r["identical_contents"]
            ], r["shared_gold_paths"]) for r in report["overlap"]
        )),
        "## 验收专属标识与命中",
        f"共 {report['identifiers']['count']} 个标识。`frozen_tree` 表示冻结树，"
        "`library[1]` 起按命令行中改进库的顺序编号。",
        markdown_table(("类别", "数量"), (
            (KIND_LABELS[kind], count) for kind, count in report["identifiers"]["by_kind"].items()
        )),
        markdown_table(("标识", "类别", "扫描根", "相对路径", "行号"), (
            (h["identifier"], KIND_LABELS[h["kind"]], h["root"], h["path"], h["line"]) for h in report["hits"]
        )),
        "仓库名命中（仓库名可能是普通词或别的仓库也带的模块名，逐条人工判读，不计入判定）：",
        markdown_table(("标识", "扫描根", "相对路径", "行号"), (
            (h["identifier"], h["root"], h["path"], h["line"]) for h in report["review_hits"]
        )),
        "## 近重复验收题",
        markdown_table(("验收题",), ((task_id,) for task_id in report["near_duplicates"])),
    ))
    return "\n\n".join(sections) + "\n"


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("tasks-dir", "lists", "split", "frozen-tree", "out"):
        parser.add_argument(f"--{name}", type=Path, required=True)
    parser.add_argument("--library", type=Path, action="append", default=[])
    parser.add_argument("--dev-used", help="Comma-separated task IDs (defaults to the dev list)")
    parser.add_argument("--ngram", type=int, default=5)
    parser.add_argument("--top", type=int, default=20)
    args = parser.parse_args(argv)
    if args.ngram < 1 or args.top < 0:
        parser.error("--ngram must be positive and --top must be nonnegative")

    lists = json.loads(args.lists.read_text(encoding="utf-8"))
    split = json.loads(args.split.read_text(encoding="utf-8"))
    acceptance = list(dict.fromkeys(lists["acceptance"]))
    dev_used = set(lists["dev"]) if args.dev_used is None else {v.strip() for v in args.dev_used.split(",") if v.strip()}
    train, test = set(split["train"]), set(split["test"])
    repos = repo_names(args.tasks_dir)
    required_ids = set(acceptance) | dev_used | train | test
    unknown = required_ids - repos.keys()
    if unknown:
        parser.error("missing task metadata for: " + ", ".join(sorted(unknown)))
    seen = dev_used | train
    tasks = {task_id: Task.read(args.tasks_dir / task_id, args.ngram) for task_id in set(acceptance) | seen}
    threshold, scores = similarity(tasks, acceptance, dev_used, train, args.top)
    repo_rows = same_repo_rows(repos, acceptance, dev_used, train, test, scores["pairs_above"])
    identifiers = acceptance_identifiers(tasks, repos, acceptance, seen)
    roots = [("frozen_tree", args.frozen_tree)] + [(f"library[{i}]", root) for i, root in enumerate(args.library, 1)]
    found = scan(roots, identifiers)
    hits = [h for h in found if h["kind"] not in REVIEW_KINDS]
    review = [h for h in found if h["kind"] in REVIEW_KINDS]
    near_duplicates = {r["acceptance"] for r in repo_rows if r["dev_used"]}
    near_duplicates.update(p["acceptance"] for p in scores["pairs_above"] if p["dev_used"])
    reasons = [f"发现 {len(hits)} 处验收专属标识命中。" if hits else "未发现验收专属标识命中。"]
    if review:
        reasons.append(f"仓库名命中 {len(review)} 处，需人工判读（不计入判定）。")
    report = {
        "params": {"ngram": args.ngram, "top": args.top, "acceptance": acceptance,
                   "dev_used": sorted(dev_used), "train": sorted(train), "test": sorted(test),
                   "library_count": len(args.library)},
        "threshold": threshold, "same_repo": repo_rows, "similarity": scores,
        "overlap": overlap_rows(args.tasks_dir, tasks, acceptance, dev_used),
        "identifiers": {"count": len(set().union(*identifiers.values())),
                        "by_kind": {kind: len(values) for kind, values in identifiers.items()}},
        "hits": hits, "review_hits": review, "near_duplicates": sorted(near_duplicates),
        "verdict": {"pass": not hits, "reasons": reasons},
    }
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / "leak-check.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (args.out / "leak-check.md").write_text(markdown(report), encoding="utf-8")
    print(f"TC-26-04 {'FAIL' if hits else 'PASS'} ({len(hits)} hits, {len(review)} for review, {len(near_duplicates)} near duplicates)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
