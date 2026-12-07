"""Offline fixture for TC-26-04."""

import io
import json
import runpy
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

main = runpy.run_path(str(Path(__file__).with_name("leak_check.py")))["main"]


class LeakCheckTest(unittest.TestCase):
    def test_leak_then_clean(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def write(path: str, content: str) -> None:
                target = root / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(content, encoding="utf-8")

            acceptance = ["accept-main", "accept_synthetic"]
            dev = ["dev-main", "dev-synthetic"]
            train = dev + ["train-only"]
            for task, repo, statement in (
                ("accept-main", "org/shared", "aaaaaaaaaaaaaaaa"),
                ("accept_synthetic", "synthetic/example", "Same  statement\nwith details"),
                ("dev-main", "org/shared", "bbbbbbbbbbbbbbbb"),
                ("dev-synthetic", "org/peer", "same statement with DETAILS"),
                ("train-only", "org/shared", "cccccccccccccccc"),
            ):
                write(f"tasks/{task}/task.toml", f'[metadata]\nrepo = "{repo}"\nrole = "developer"\n')
                write(f"tasks/{task}/instruction.md", statement)
            shared_diff = "diff --git a/src/shared module.py b/src/shared module.py\n"
            write("tasks/accept-main/tests/gold.patch", shared_diff +
                  'diff --git "a/src/caf\\303\\251.py" "b/src/caf\\303\\251.py"\n')
            write("tasks/dev-main/tests/gold.patch", shared_diff)
            write("tasks/accept-main/tests/injected/unique_test.py", "same bytes")
            write("tasks/dev-main/solution/solve.sh", "same bytes")
            write("tasks/accept-main/tests/injected/README.md", "common filename")
            write("tasks/accept-main/tests/injected/train_case.py", "acceptance bytes")
            write("tasks/train-only/tests/train_case.py", "train bytes")
            write("lists.json", json.dumps({"acceptance": acceptance, "dev": dev, "dev_reserve": {}}))
            write("split.json", json.dumps({"train": train, "test": acceptance}))
            write("frozen/developer/systemprompt.md", "Clean line\nCached: ACCEPT_MAIN\n")
            write("frozen/binary", "\0accept-main")
            write("frozen/large", "accept-main" + "x" * (5 * 1024 * 1024))
            write("library/audit.log", "train-only src/shared module.py train_case.py README.md\n")
            write("other-library/audit.log", "SRC/CAFÉ.PY\n")
            argv = [part for option, path in (
                ("tasks-dir", "tasks"), ("lists", "lists.json"), ("split", "split.json"),
                ("frozen-tree", "frozen"), ("library", "library"), ("library", "other-library"), ("out", "out"),
            ) for part in (f"--{option}", str(root / path))]

            def audit(*extra: str) -> dict:
                with redirect_stdout(io.StringIO()) as stdout:
                    self.assertEqual(main([*argv, *extra]), 0)
                self.assertEqual(len(stdout.getvalue().splitlines()), 1)
                raw = (root / "out/leak-check.json").read_text(encoding="utf-8")
                markdown = (root / "out/leak-check.md").read_text(encoding="utf-8")
                self.assertNotIn(str(root), raw + markdown)
                self.assertIn("Q3 + 3 × IQR", markdown)
                return json.loads(raw)

            report = audit()
            self.assertEqual(report["same_repo"][0]["dev_used"], ["dev-main"])
            self.assertEqual(report["same_repo"][0]["train"], ["dev-main", "train-only"])
            self.assertFalse(report["same_repo"][0]["test_only_repo"])
            self.assertTrue(report["same_repo"][1]["test_only_repo"])
            self.assertEqual(report["same_repo"][1]["dev_used"], ["dev-synthetic"])
            self.assertEqual(report["threshold"], 0.2)  # the outlier rule gives 0 here; the floor applies
            self.assertEqual(report["similarity"]["pairs_above"][0]["jaccard"], 1.0)
            self.assertEqual(report["overlap"][0]["shared_paths"], ["tests/gold.patch"])
            self.assertEqual(report["overlap"][0]["shared_gold_paths"], ["src/shared module.py"])
            self.assertEqual(report["overlap"][0]["identical_contents"][0]["dev_paths"], ["solution/solve.sh"])
            self.assertEqual(report["near_duplicates"], acceptance)
            self.assertEqual(report["hits"], [{"identifier": "accept_main", "kind": "task_id", "root": "frozen_tree",
                                               "path": "developer/systemprompt.md", "line": 2}])
            self.assertFalse(report["verdict"]["pass"])

            write("frozen/developer/systemprompt.md", "Clean line\n")
            self.assertTrue(audit()["verdict"]["pass"])
            override = audit("--dev-used", "dev-synthetic", "--top", "1")
            self.assertEqual(override["near_duplicates"], ["accept_synthetic"])
            self.assertEqual(override["threshold"], report["threshold"])
            self.assertEqual(len(override["similarity"]["top"]), 1)
            write("other-library/audit.log", "src/café.py\nunique_test.py\n")
            report = audit()
            self.assertFalse(report["verdict"]["pass"])
            self.assertEqual([(hit["root"], hit["kind"]) for hit in report["hits"]],
                             [("library[2]", "gold_path"), ("library[2]", "injected_basename")])


if __name__ == "__main__":
    unittest.main()
