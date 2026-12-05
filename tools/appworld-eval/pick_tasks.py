"""Fixed task selection for the #29 AppWorld eval (run once; the result is committed in selection/).

Rule: the task ids of AppWorld's `test_normal` split (data/datasets/test_normal.txt), sorted, shuffled with
Python's random.Random(SEED), first COUNT. Standard library only:

    python3 -I pick_tasks.py --appworld-root <APPWORLD_ROOT> --out tools/appworld-eval/selection
"""

import argparse
import hashlib
import json
import os
import random

SEED = 29
COUNT = 15
SPLIT = "test_normal"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--appworld-root", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    split_file = os.path.join(args.appworld_root, "data", "datasets", SPLIT + ".txt")
    raw = open(split_file, "rb").read()
    ids = sorted({line.strip() for line in raw.decode().splitlines() if line.strip()})
    shuffled = list(ids)
    random.Random(SEED).shuffle(shuffled)
    chosen = shuffled[:COUNT]
    os.makedirs(args.out, exist_ok=True)
    with open(os.path.join(args.out, "tasks.txt"), "w") as f:
        f.write("\n".join(chosen) + "\n")
    selection = {
        "rule": f"sorted task ids of {SPLIT}, random.Random({SEED}).shuffle, first {COUNT}",
        "split": SPLIT,
        "splitFileSha256": hashlib.sha256(raw).hexdigest(),
        "eligible": len(ids),
        "seed": SEED,
        "count": COUNT,
        "chosen": chosen,
    }
    with open(os.path.join(args.out, "selection.json"), "w") as f:
        json.dump(selection, f, indent=2)
        f.write("\n")
    print(json.dumps(selection, indent=2))


if __name__ == "__main__":
    main()
