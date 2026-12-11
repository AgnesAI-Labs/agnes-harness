"""Shared by server.py and score.py. Runs only inside the container (see Dockerfile)."""
import sys
from dataclasses import dataclass
from types import ModuleType

BFCL_ROOT = "/bfcl"  # <gorilla>/berkeley-function-call-leaderboard, mounted read-only


def load_upstream() -> None:
    sys.path.insert(0, BFCL_ROOT)
    # ast_checker reads only MODEL_CONFIG_MAPPING[model].underscore_to_dot from model_config.py, which
    # otherwise imports every vendor SDK. Same stand-in as tools/prompt-harness-eval/scorers/score-bfcl.py.
    if "bfcl_eval.constants.model_config" not in sys.modules:
        @dataclass
        class _Cfg:
            underscore_to_dot: bool = False

        mod = ModuleType("bfcl_eval.constants.model_config")
        mod.MODEL_CONFIG_MAPPING = {"eval-dot-preserved": _Cfg()}
        sys.modules["bfcl_eval.constants.model_config"] = mod


def call_string(name: str, args: dict) -> str:
    """Port of upstream convert_to_function_call (bfcl_eval/model_handler/utils.py) for one call."""
    return f"{name}({','.join([f'{k}={repr(v)}' for k, v in args.items()])})"
