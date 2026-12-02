"""Run the wrapper CLIs against deterministic scorer doubles in an external cache."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

MODULE = Path(__file__).resolve().parents[1]


def file(root, name, content):
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


def run(root, bench, manifest, items, mode):
    manifest_path = file(root, "manifest", "\n".join(json.dumps(m) for m in manifest))
    raw = file(root, "raw", json.dumps({"items": items}))
    output = root / "result"
    subprocess.run([sys.executable, str(MODULE / "scorers" / f"score-{bench}.py"),
                    "--manifest", str(manifest_path), "--input", str(raw), "--output", str(output),
                    "--rescore", mode], check=True, stdout=subprocess.PIPE,
                   env={**os.environ, "AGH_EVAL_CACHE_DIR": str(root), "PYTHONDONTWRITEBYTECODE": "1"})
    return json.loads(output.read_text())


with tempfile.TemporaryDirectory() as scratch:
    root = Path(scratch)
    prefix = "repos/instruction_following_eval/"
    file(root, prefix + "langdetect.py", "class DetectorFactory:\n    seed = None\n")
    file(root, prefix + "instruction_following_eval/evaluation_lib.py", """
from types import SimpleNamespace
from langdetect import DetectorFactory
assert DetectorFactory.seed == 0
InputExample = SimpleNamespace
def test_instruction_following_strict(item, responses):
    passed = bool(responses[item.prompt])
    return SimpleNamespace(follow_all_instructions=passed, follow_instruction_list=[passed])
test_instruction_following_loose = test_instruction_following_strict
""")
    manifest = [dict(key=k, prompt=str(k), kwargs=[{}], instruction_id_list=["language"], split="shared_20")
                for k in (202, 279, 374)]
    rows = [dict(key=k["key"], response="etchings") for k in manifest]
    rows[1].update(infraFailed={"reason": "TIMEOUT"}, toolCalls=[{"name": "shell"}])
    rows[2].update(outcome="UPSTREAM_TRANSPORT", infraFailed={"reason": "UPSTREAM_TRANSPORT"})
    legacy = run(root, "ifeval", manifest, rows, "legacy")
    new = run(root, "ifeval", manifest, rows, "v2")
    assert new["scoringVersion"] == "v2" and legacy["scoringVersion"] == "legacy"
    assert legacy["overall_40"]["scored"] == 1
    assert new["overall_40"]["excludedKeys"] == [374]
    assert not new["overall_40"]["infraFailedKeys"] and new["overall_40"]["infraFailedCount"] == 0
    assert new["items"][2]["infraFailed"]["reason"] == "UPSTREAM_TRANSPORT"
    assert new["overall_40"]["scored"] == 2
    assert new["without_short_lowercase_202"]["scored"] == 1
    assert new["items"][1]["outcome"] == "TIMEOUT_TOOL_LOOP"
    assert not new["items"][1]["strict"]["follow_all_instructions"]

    file(root, "repos/LongBench/LongBench/metrics.py", """
def qa_f1_score(pred, gold, **kwargs):
    return float(pred == gold)
qa_f1_zh_score = qa_f1_score
""")
    manifest = [dict(_id=id_, dataset="qasper", answers=["Skip-gram"]) for id_ in
                ["c2df5ec4_ambiguous"] + [str(i) for i in range(9)]]
    rows = [dict(_id=m["_id"], response="Skip–gram" if i % 2 else "Skip—gram")
            for i, m in enumerate(manifest)]
    legacy = run(root, "longbench", manifest, rows, "legacy")
    new = run(root, "longbench", manifest, rows, "v2")
    assert legacy["overallMeanScorePct"] == 0 and new["overallMeanScorePct"] == 100
    assert new["sensitivity"]["all"]["n"] == 10
    assert new["sensitivity"]["withoutAmbiguousQasper"] == {"n": 9, "label": "TREND_ONLY", "mean": 100}

    prefix = "repos/gorilla-bfcl/berkeley-function-call-leaderboard/bfcl_eval/"
    file(root, prefix + "constants/enums.py", "class Language: PYTHON = 'python'")
    file(root, prefix + "constants/type_mappings.py", "GORILLA_TO_OPENAPI = {}")
    file(root, prefix + "eval_checker/ast_eval/ast_checker.py",
         "def ast_checker(fns, calls, *args): return {'valid': calls == [{'f': {'x': 1}}]}")
    item = dict(id="simple_1", category="simple_python", split="dev_20",
                function=[dict(name="f", parameters={})], ground_truth=[])
    for arg, valid, lenient in [({"x": 1}, False, True), (json.dumps({"x": 1}), False, False)]:
        calls = [dict(name="f", args=arg)] * 2
        scored = run(root, "bfcl", [item], [dict(id=item["id"], category=item["category"], toolCalls=calls)], "v2")
        row = scored["items"][0]
        assert (row["valid"], row["lenient"]) == (valid, lenient)
    infra = run(root, "bfcl", [item], [dict(id=item["id"], category=item["category"],
                outcome="UPSTREAM_TRANSPORT", infraFailed={"reason": "UPSTREAM_TRANSPORT"})], "v2")
    assert infra["overall_40"]["scored"] == 0
    contract = run(root, "bfcl", [item], [dict(id=item["id"], category=item["category"],
                    outcome="REQUEST_CONTRACT_HTTP_422", toolCalls=[])], "v2")
    assert contract["overall_40"]["scored"] == 1 and not contract["items"][0]["valid"]

    irrelevant = {**item, "category": "irrelevance"}
    for outcome, text, expected in [("completed", "", False), ("completed", "No matching function", True),
                                    ("REQUEST_CONTRACT_RESPONSE", "partial", False), ("failed", "", False)]:
        raw = dict(id=item["id"], category="irrelevance", outcome=outcome, responseText=text, toolCalls=[])
        score = run(root, "bfcl", [irrelevant], [raw], "v2")
        assert score["scoringVersion"] == "v2.1"
        assert score["items"][0]["valid"] is expected and score["items"][0]["lenient"] is expected
    historical = run(root, "bfcl", [irrelevant], [dict(id=item["id"], category="irrelevance", toolCalls=[])], "previous-v2")
    assert historical["scoringVersion"] == "v2" and historical["items"][0]["valid"]

    file(root, "ranx.py", """
Qrels = Run = dict
def evaluate(qrels, run, metrics, **kwargs):
    assert qrels == {'q': {'verified': 1}}
    return dict.fromkeys(metrics, 1)
""")
    arm = dict(status="ok", rankings={"q": ["verified"]})
    raw = file(root, "retrieval", json.dumps(dict(corpusSize=1, queryCount=1, a1_memoryFilePrefix=arm, a2_sqliteFts5=arm)))
    subprocess.run([sys.executable, str(MODULE / "scorers/score-scifact.py"), "--input", str(raw),
                    "--qrels", "-", "--output", str(root / "metric")],
                   input=b"query-id\tcorpus-id\tscore\nq\tverified\t1\n", check=True, stdout=subprocess.PIPE,
                   env={**os.environ, "PYTHONPATH": str(root), "PYTHONDONTWRITEBYTECODE": "1"})
    assert json.loads((root / "metric").read_text())["a2_sqliteFts5"]["metrics"]["ndcg10"] == 1

print("scorer contracts passed (IFEval, LongBench, BFCL, SciFact)")
