import os
from pathlib import Path


def cache_dir():
    cache = Path(os.environ["AGH_EVAL_CACHE_DIR"]).resolve()
    if cache.is_relative_to(Path(__file__).resolve().parents[3]):
        raise ValueError("Benchmark cache must be external")
    return cache


def calibrate_outcome(row):
    failure = row.get("infraFailed") or {}
    reason = failure.get("reason", "")
    if reason.startswith("TIMEOUT") or row.get("stopReason") == "timeout":
        outcome = "TIMEOUT_TOOL_LOOP" if row.get("toolCalls") else "TIMEOUT_MODEL_LATENCY"
        return {**row, "outcome": outcome, "infraFailed": None, "blocked": False}
    return row
