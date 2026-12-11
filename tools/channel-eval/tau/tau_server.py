"""Bridge server run INSIDE the τ²-bench container (evaluation item #30, TC-30-01).

It wraps upstream's own gym interface (src/tau2/gym/gym_agent.py, class AgentGymEnv, at the commit pinned in
the Dockerfile): upstream's orchestrator, telecom environment, user simulator and evaluator run unmodified.
The agent seat is left to the caller: the host driver (run-tau.ts) plays it with AGH through the channel
simulator.

    POST /reset {"task_id", "user_llm", "user_llm_args", "max_steps"} -> {"observation", "policy", "tools"}
    POST /step  {"action"}  -> {"observation", "reward", "terminated", "reward_info"}
         action: plain text (a message to the user) or a JSON tool call {"name", "arguments"}
    GET  /health            -> {"ok", "commit", "sha256"}

One simulation at a time. Standard library only, plus the upstream package.
"""
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from tau2.gym.gym_agent import AgentGymEnv

LOCK = threading.Lock()
STATE = {"env": None}


def read(path):
    try:
        with open(path, encoding="utf-8") as handle:
            return handle.read().strip()
    except OSError:
        return ""


def reset(body):
    if STATE["env"] is not None:
        try:
            STATE["env"].close()
        except Exception:
            pass
    env = AgentGymEnv(
        domain="telecom",
        task_id=body["task_id"],
        max_steps=int(body.get("max_steps", 200)),
        solo_mode=False,
        user_llm=body["user_llm"],
        user_llm_args=body.get("user_llm_args") or {},
    )
    observation, info = env.reset(seed=int(body.get("seed", 300)))
    STATE["env"] = env
    return {
        "observation": observation,
        "policy": info["policy"],
        "tools": [tool.openai_schema for tool in info["tools"]],
    }


def step(body):
    env = STATE["env"]
    if env is None:
        raise ValueError("no simulation: call /reset first")
    observation, reward, terminated, _truncated, info = env.step(body["action"])
    reward_info = info.get("reward_info")
    try:
        reward_info = json.loads(reward_info) if isinstance(reward_info, str) else reward_info
    except ValueError:
        pass
    return {
        "observation": observation,
        "reward": reward,
        "terminated": bool(terminated),
        "reward_info": reward_info if terminated else None,
        "simulation_run": json.loads(info["simulation_run"]) if terminated else None,
    }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        return

    def reply(self, status, payload):
        data = json.dumps(payload, ensure_ascii=False, default=str).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/health":
            self.reply(200, {"ok": True, "commit": read("/opt/tau2-commit.txt"), "sha256": read("/opt/tau2-sha256.txt")})
        else:
            self.reply(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("content-length") or 0)
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
            with LOCK:
                if self.path == "/reset":
                    self.reply(200, reset(body))
                elif self.path == "/step":
                    self.reply(200, step(body))
                else:
                    self.reply(404, {"error": "not found"})
        except Exception as error:  # reported to the driver, which records it as an infrastructure failure
            self.reply(500, {"error": f"{type(error).__name__}: {error}"})


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8000"))
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()
