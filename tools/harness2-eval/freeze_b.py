"""#26 freeze B (D6): each role's LAST adopted harness of the dev stream, copied read-only, with a manifest.

Run with the Harness² venv, from the harness2 checkout:

    .venv/bin/python -I ../agh-src/tools/harness2-eval/freeze_b.py \
        --library <runs>/wb/code/library/wb-code/k1-ag [--library <reserve runs>/…] --order <dev order JSON> --out <E26>/frozen/B

`--order` is a JSON object role -> task ids in the order the dev stream ran them (the dev task, then any reserve).
The last of them that the library holds an adopted harness for is B for that role; a role with none has B = A
(no tree, fingerprint "base"). Every frozen file gets its sha256; the tree gets Harness²'s fingerprint
(`runmark.fingerprint`, what the acceptance driver checks before every task) and AGH's limits are checked:
systemprompt.md (c1) at most 8192 bytes, the always-on files (c1..c4) at most 24000 bytes together.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import stat
import sys
from pathlib import Path

from harness2.core.runmark import fingerprint
from harness2.substrate import agh as AG

ROLES = ("algo", "developer", "ops", "pm", "qa")


def adopted(libraries: list[Path], role: str, task: str) -> Path | None:
    """The adopted tree of `task` in the role's library, wherever the mode / run-tag level puts it. A reserve round
    runs in its own runs dir, so there can be several library roots."""
    hits = sorted(h for lib in libraries for h in lib.glob(f"**/{role}/harnesses/{task}/harness"))
    if len(hits) > 1:
        raise SystemExit(f"{role}/{task}: more than one adopted tree: {hits}")
    return hits[0] if hits else None


def files_of(tree: Path) -> dict[str, Path]:
    return {
        str(p.relative_to(tree)): p
        for p in sorted(tree.rglob("*"))
        if p.is_file() and "__pycache__" not in p.parts and p.suffix != ".pyc" and p.name != ".DS_Store"
    }


def limits(tree: Path) -> dict:
    texts = {rel: p.read_text(encoding="utf-8", errors="replace") for rel, p in files_of(tree).items()}
    AG.check_tree(texts)
    c1 = len(texts.get(AG.SYSTEM_PROMPT_FILE, "").encode())
    always_on = sum(len(texts.get(rel, "").encode()) for rel in AG.AGH_SURFACE.always_on)
    ok = c1 <= AG.SYSTEM_PROMPT_MAX and always_on <= AG.AGH_SURFACE.always_on_max
    if not ok:
        raise SystemExit(f"{tree}: c1 {c1} B / always-on {always_on} B over the limits")
    return {"c1_bytes": c1, "always_on_bytes": always_on, "c1_max": AG.SYSTEM_PROMPT_MAX,
            "always_on_max": AG.AGH_SURFACE.always_on_max}


def read_only(root: Path) -> None:
    """Files read-only; directories stay writable: Harness²'s materialise copies the tree with its modes into a
    staging dir it then writes into and removes, which a read-only directory breaks. The manifest's sha256 and the
    fingerprint the acceptance driver checks before every task are what pin the tree."""
    for p in sorted(root.rglob("*"), reverse=True):
        if p.is_file():
            p.chmod(p.stat().st_mode & ~(stat.S_IWUSR | stat.S_IWGRP | stat.S_IWOTH))


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--library", type=Path, action="append", required=True)
    p.add_argument("--order", type=Path, required=True)
    p.add_argument("--out", type=Path, required=True)
    args = p.parse_args(argv)
    if args.out.exists():
        raise SystemExit(f"{args.out} exists; a frozen B is never overwritten (move it aside first)")
    order = json.loads(args.order.read_text())
    manifest: dict = {"rule": "D6: the last adopted harness of each role's dev stream; none -> B = A",
                      "order": order, "order_sha256": hashlib.sha256(args.order.read_bytes()).hexdigest(),
                      "roles": {}}
    args.out.mkdir(parents=True)
    for role in ROLES:
        chosen = next((t for t in reversed(order.get(role, [])) if adopted(args.library, role, t)), None)
        if chosen is None:
            manifest["roles"][role] = {"b_equals_a": True, "fingerprint": "base", "files": {}}
            print(f"{role:<10} B = A (nothing adopted in {order.get(role, [])})")
            continue
        src = adopted(args.library, role, chosen)
        assert src is not None
        dst = args.out / role
        shutil.copytree(src, dst)
        entry = {
            "b_equals_a": False,
            "from_task": chosen,
            "source": next(f"{lib.name}/{src.relative_to(lib)}" for lib in args.library if src.is_relative_to(lib)),
            "fingerprint": fingerprint(dst),
            "source_fingerprint": fingerprint(src),
            "limits": limits(dst),
            "files": {rel: hashlib.sha256(f.read_bytes()).hexdigest() for rel, f in files_of(dst).items()},
        }
        if entry["fingerprint"] != entry["source_fingerprint"]:
            raise SystemExit(f"{role}: the copy's fingerprint differs from the library's")
        manifest["roles"][role] = entry
        print(f"{role:<10} B from {chosen}: {len(entry['files'])} files, fingerprint {entry['fingerprint']}, "
              f"c1 {entry['limits']['c1_bytes']} B, always-on {entry['limits']['always_on_bytes']} B")
    (args.out / "frozen-manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    read_only(args.out)
    print(f"manifest: {args.out / 'frozen-manifest.json'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
