"""HTTP bridge to the official BFCL multi-turn tool backends. Runs only inside the container.

Each tool call the agent makes is executed here with upstream's own
`execute_multi_turn_func_call` (bfcl_eval/eval_checker/multi_turn_eval/multi_turn_utils.py), the function
the official runner uses during generation, against upstream's backend classes
(func_source_code/*.py). Instances live in this process, one set per (run, entry).

  POST /call   {"run", "entryId", "initialConfig", "involvedClasses", "longContext", "calls": [{"name","args"}]}
               -> {"calls": ["fn(a=1)", ...], "results": ["...", ...]}
  POST /reset  {"run", "entryId", "involvedClasses"} -> {"removed": n}
  GET  /health -> {"ok": true}
"""
import json
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from common import call_string, load_upstream

load_upstream()
from bfcl_eval.eval_checker.multi_turn_eval import multi_turn_utils  # noqa: E402

LOCK = threading.Lock()


def run_name(run: str) -> str:
    return "ctx_" + re.sub(r"[^A-Za-z0-9_]", "_", run)


def handle_call(body: dict) -> dict:
    calls = [call_string(c["name"], c.get("args") or {}) for c in body["calls"]]
    with LOCK:
        results, _ = multi_turn_utils.execute_multi_turn_func_call(
            func_call_list=calls,
            initial_config=body["initialConfig"],
            involved_classes=body["involvedClasses"],
            model_name=run_name(body["run"]),
            test_entry_id=body["entryId"],
            long_context=bool(body.get("longContext")),
            is_evaL_run=False,
        )
    return {"calls": calls, "results": results}


def handle_reset(body: dict) -> dict:
    removed = 0
    with LOCK:
        for cls in body["involvedClasses"]:
            name = re.sub(r"[-./:]", "_", f"{run_name(body['run'])}_{body['entryId']}_{cls}_instance")
            if name in vars(multi_turn_utils):
                del vars(multi_turn_utils)[name]
                removed += 1
    return {"removed": removed}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):  # quiet
        pass

    def _send(self, status: int, payload: dict) -> None:
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self._send(200, {"ok": True}) if self.path == "/health" else self._send(404, {"error": "not found"})

    def do_POST(self):
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("content-length", "0"))) or b"{}")
            if self.path == "/call":
                self._send(200, handle_call(body))
            elif self.path == "/reset":
                self._send(200, handle_reset(body))
            else:
                self._send(404, {"error": "not found"})
        except Exception as e:  # the bridge reports its own failures; tool errors come back as results
            self._send(500, {"error": f"{type(e).__name__}: {e}"})


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
