"""TC-29-01: the run's harness summary from the per-instance reports.

swebench 4.1.0's make_run_report lists every container of the Docker daemon; on mbp a pre-existing dead
container (not this eval's) makes that call fail with 404, so the final report is not written. This reads
logs/run_evaluation/<run_id>/<model>/<instance>/report.json instead and writes the same counts.

  python -I summarize.py --harness <dir run_evaluation ran in> --run-id <id> --predictions <predictions.jsonl> --out <json>
"""

import argparse
import glob
import json
import os


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--harness", required=True)
    ap.add_argument("--run-id", required=True)
    ap.add_argument("--predictions", required=True)
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    if a.predictions == "gold":
        ids = sorted({os.path.basename(os.path.dirname(p)) for p in glob.glob(os.path.join(a.harness, "logs/run_evaluation", a.run_id, "*", "*", "run_instance.log"))})
        preds = {i: {"model_patch": "gold"} for i in ids}
    else:
        preds = {}
        for line in open(a.predictions):
            if line.strip():
                p = json.loads(line)
                preds[p["instance_id"]] = p
    out = {"run_id": a.run_id, "total": len(preds), "resolved_ids": [], "unresolved_ids": [], "empty_patch_ids": [],
           "error_ids": [], "per_instance": {}}
    for iid in sorted(preds):
        if not (preds[iid].get("model_patch") or "").strip():
            out["empty_patch_ids"].append(iid)
            continue
        reports = glob.glob(os.path.join(a.harness, "logs/run_evaluation", a.run_id, "*", iid, "report.json"))
        if not reports:
            out["error_ids"].append(iid)
            continue
        r = json.load(open(reports[0]))[iid]
        ts = r.get("tests_status", {})
        out["per_instance"][iid] = {
            "patch_applied": r.get("patch_successfully_applied"),
            "resolved": r.get("resolved"),
            "f2p_fail": ts.get("FAIL_TO_PASS", {}).get("failure", []),
            "p2p_fail": ts.get("PASS_TO_PASS", {}).get("failure", []),
        }
        (out["resolved_ids"] if r.get("resolved") else out["unresolved_ids"]).append(iid)
    for k in ("resolved", "unresolved", "empty_patch", "error"):
        out[f"{k}_instances"] = len(out[f"{k}_ids"])
    with open(a.out, "w") as f:
        json.dump(out, f, indent=2)
        f.write("\n")
    print(json.dumps({k: out[k] for k in out if k.endswith("_instances")}))


if __name__ == "__main__":
    main()
