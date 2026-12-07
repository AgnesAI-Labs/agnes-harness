"""Grades one HumanEval+ solution the way EvalPlus does (pass@1 over the base and the plus inputs).

Usage: python3 -I evalplus_grade.py <problem.json> <solution.py>

<problem.json> is one record of the official HumanEvalPlus release (task_id, prompt, entry_point,
canonical_solution, base_input, plus_input, atol), kept outside the agent's workspace. <solution.py> is
the agent's file. Prints "EVALPLUS PASS <n>/<n>" and exits 0 when every input passes; otherwise prints
"EVALPLUS FAIL" with the first failing input's index and exits 1.

The rules follow evalplus.evaluate (v0.1.10 data): the expected output of each input is what the
canonical solution returns for it; an output passes when it equals the expected one, or, for float
outputs (or a task with a non-zero atol), when it is the same type and close within atol (1e-6 when the
task gives 0) and rtol 1e-7; `find_zero` passes when the polynomial is within atol of 0 at the answer.
Each input has a time limit of max(1 s, 4 x the canonical solution's time on it) and the whole run at
most 60 s. The candidate runs in a child interpreter (-I) with its own working directory, its output
swallowed; it never sees the expected outputs' source. POSIX only: the per-input limit is an interval timer (SIGALRM).
"""

import copy
import json
import math
import os
import pickle
import signal
import subprocess
import sys
import tempfile
import time

MIN_TIME_LIMIT = 1.0
TIME_LIMIT_FACTOR = 4.0
TOTAL_TIMEOUT = 60.0


class Timeout(Exception):
    pass


def _alarm(_signum, _frame):
    raise Timeout()


def is_floats(x):
    if isinstance(x, float):
        return True
    if isinstance(x, (list, tuple)) and x:
        return all(isinstance(i, float) for i in x)
    return False


def _close(out, exp, atol, rtol=1e-7):
    if isinstance(exp, (list, tuple)):
        if not isinstance(out, (list, tuple)) or len(out) != len(exp):
            return False
        return all(_close(o, e, atol, rtol) for o, e in zip(out, exp))
    if isinstance(out, bool) or isinstance(exp, bool):
        return out == exp
    if not isinstance(out, (int, float)) or not isinstance(exp, (int, float)):
        return out == exp
    if math.isnan(exp) or math.isnan(out):
        return math.isnan(exp) and math.isnan(out)
    return abs(out - exp) <= atol + rtol * abs(exp)


def _poly(xs, x):
    return sum(coeff * math.pow(x, i) for i, coeff in enumerate(xs))


def output_passes(entry_point, inp, out, exp, atol):
    """One input's verdict, as evalplus.evaluate.unsafe_execute decides it for HumanEval+."""
    if entry_point == "find_zero":
        return abs(_poly(*inp, out)) <= atol
    if out == exp:
        return True
    if atol == 0 and is_floats(exp):
        atol = 1e-6
    if atol == 0:
        return False
    if type(out) != type(exp):  # noqa: E721 - the same check evalplus makes
        return False
    return _close(out, exp, atol)


def load_function(source, entry_point):
    scope = {"__name__": "solution", "__builtins__": __builtins__}
    exec(compile(source, "solution.py", "exec"), scope)
    fn = scope.get(entry_point)
    if not callable(fn):
        raise RuntimeError("solution.py defines no function " + entry_point)
    return fn


def ground_truth(problem, inputs):
    fn = load_function(problem["prompt"] + problem["canonical_solution"], problem["entry_point"])
    expected, times = [], []
    for inp in inputs:
        start = time.perf_counter()
        expected.append(fn(*copy.deepcopy(inp)))
        times.append(time.perf_counter() - start)
    return expected, times


def child(job_file, result_file):
    """Runs the candidate on every input, in this (child) interpreter, and writes the verdicts."""
    with open(job_file, "rb") as f:
        job = pickle.load(f)
    verdict = {"passed": 0, "total": len(job["inputs"]), "failed": None, "error": None}
    devnull = open(os.devnull, "w")
    saved = sys.stdout, sys.stderr
    signal.signal(signal.SIGALRM, _alarm)
    try:
        sys.stdout = sys.stderr = devnull
        try:
            fn = load_function(job["source"], job["entry_point"])
        except BaseException as error:  # noqa: B036 - any failure to load is a failed solution
            verdict["error"] = "load: " + type(error).__name__
            return
        for i, inp in enumerate(job["inputs"]):
            signal.setitimer(signal.ITIMER_REAL, job["limits"][i])
            try:
                out = fn(*copy.deepcopy(inp))
                signal.setitimer(signal.ITIMER_REAL, 0)
                ok = output_passes(job["entry_point"], inp, out, job["expected"][i], job["atol"])
            except BaseException as error:  # noqa: B036
                signal.setitimer(signal.ITIMER_REAL, 0)
                verdict["failed"] = i
                verdict["error"] = "timeout" if isinstance(error, Timeout) else type(error).__name__
                return
            if not ok:
                verdict["failed"] = i
                verdict["error"] = "wrong output"
                return
            verdict["passed"] += 1
    finally:
        sys.stdout, sys.stderr = saved
        with open(result_file, "w") as f:
            json.dump(verdict, f)


def grade(problem_file, solution_file):
    with open(problem_file) as f:
        problem = json.load(f)
    with open(solution_file) as f:
        source = f.read()
    inputs = problem["base_input"] + problem["plus_input"]
    expected, times = ground_truth(problem, inputs)
    limits = [max(MIN_TIME_LIMIT, TIME_LIMIT_FACTOR * t) for t in times]
    with tempfile.TemporaryDirectory(prefix="evalplus-grade-") as tmp:
        job_file = os.path.join(tmp, "job.pkl")
        result_file = os.path.join(tmp, "result.json")
        with open(job_file, "wb") as f:
            pickle.dump(
                {
                    "source": source,
                    "entry_point": problem["entry_point"],
                    "inputs": inputs,
                    "expected": expected,
                    "limits": limits,
                    "atol": problem.get("atol", 0) or 0,
                },
                f,
            )
        cwd = os.path.join(tmp, "cwd")
        os.mkdir(cwd)
        timeout = min(TOTAL_TIMEOUT, sum(limits)) + 1
        try:
            subprocess.run(
                [sys.executable, "-I", os.path.abspath(__file__), "--child", job_file, result_file],
                cwd=cwd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=timeout,
            )
        except subprocess.TimeoutExpired:
            return {"passed": 0, "total": len(inputs), "failed": None, "error": "total timeout"}
        if not os.path.exists(result_file):
            return {"passed": 0, "total": len(inputs), "failed": None, "error": "crashed"}
        with open(result_file) as f:
            return json.load(f)


def main(argv):
    if len(argv) == 4 and argv[1] == "--child":
        child(argv[2], argv[3])
        return 0
    if len(argv) != 3:
        print(__doc__.strip().splitlines()[2])
        return 2
    verdict = grade(argv[1], argv[2])
    if verdict["error"] is None and verdict["passed"] == verdict["total"]:
        print("EVALPLUS PASS %d/%d" % (verdict["passed"], verdict["total"]))
        return 0
    print(
        "EVALPLUS FAIL %d/%d first failing input %s: %s"
        % (verdict["passed"], verdict["total"], verdict["failed"], verdict["error"])
    )
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
