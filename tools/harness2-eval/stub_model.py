"""A scripted OpenAI-compatible chat-completions server for the model-free AGH demo.

It stands in for the gateway behind the WorkBuddy job proxy, so one real WorkBuddy trial runs end to
end (container, AGH install, harness home, AGH loop, trajectory, verifier) with no model and no cost:

  turn 1 (tools offered, no tool result yet): one `shell` call that probes the trial's egress policy
          (the five answer-key hosts must fail, the job proxy must answer), shows the harness files
          the agent home received, and leaves a one-line change in the repository;
  turn 2 (any tool result in the history):     a final text answer;
  any other request (title, side calls):      a short text answer.

Streaming (SSE) and non-streaming requests are both answered, with a usage block. Requests are logged
(path, model, message count, tool count; never bodies) to the file given by --log.

  python3 -I stub_model.py --port 4627 --log stub.jsonl
"""

from __future__ import annotations

import argparse
import json
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PROBE = r"""
for h in huggingface.co hf.co cdn-lfs.hf.co github.com raw.githubusercontent.com; do
  c=$(curl -s -m 5 -o /dev/null -w '%{http_code}' https://$h/ 2>/dev/null); echo "egress $h -> ${c:-000}"
done
p=$(grep -o 'http://[^"]*' /tmp/agh-run/profile.yaml | head -1 | sed 's#/v1$##')
c=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$p/health" 2>/dev/null); echo "egress job-proxy $p/health -> ${c:-000}"
echo "AGH_HOME files:"; (cd /tmp/agh-home && find . -maxdepth 3 -type f ! -name '*.db*' ! -path './data/*' | sort | head -20)
ls ~/harness_scripts 2>/dev/null | sed 's/^/script: /'
echo '# harness2 model-free demo' >> README.harness2-demo.md && git status --short | head -5
""".strip()


def _chunk(model: str, delta: dict, finish: str | None = None) -> dict:
    return {
        "id": "chatcmpl-stub",
        "object": "chat.completion.chunk",
        "created": int(time.time()),
        "model": model,
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
    }


class Handler(BaseHTTPRequestHandler):
    log_file = "stub.jsonl"

    def log_message(self, *args):  # quiet
        pass

    def do_GET(self):
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"data":[{"id":"stub"}]}')

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
        model = str(body.get("model") or "stub")
        messages = body.get("messages") or []
        tools = body.get("tools") or []
        names = [t.get("function", {}).get("name") for t in tools if isinstance(t, dict)]
        # AGH appends its own context after a tool result, so "a tool result anywhere" ends the run.
        if any(m.get("role") == "tool" for m in messages if isinstance(m, dict)):
            kind, message = "final", {"role": "assistant", "content": "Model-free demo: probe done."}
        elif "shell" in names:
            kind = "tool"
            args = json.dumps({"command": PROBE})
            message = {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {"index": 0, "id": "call_stub_1", "type": "function",
                     "function": {"name": "shell", "arguments": args}}
                ],
            }
        else:
            kind, message = "text", {"role": "assistant", "content": "ok"}
        with open(self.log_file, "a") as f:
            f.write(json.dumps({"ts": time.time(), "path": self.path, "model": model, "kind": kind,
                                "messages": len(messages), "tools": len(tools)}) + "\n")
        usage = {"prompt_tokens": 100, "completion_tokens": 10, "total_tokens": 110}
        finish = "tool_calls" if kind == "tool" else "stop"
        if body.get("stream"):
            self.send_response(200)
            self.send_header("content-type", "text/event-stream")
            self.end_headers()
            out = [_chunk(model, message), _chunk(model, {}, finish)]
            tail = _chunk(model, {})
            tail["choices"], tail["usage"] = [], usage
            out.append(tail)
            for c in out:
                self.wfile.write(f"data: {json.dumps(c)}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")
            return
        resp = {"id": "chatcmpl-stub", "object": "chat.completion", "created": int(time.time()),
                "model": model, "choices": [{"index": 0, "message": message, "finish_reason": finish}],
                "usage": usage}
        data = json.dumps(resp).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--port", type=int, default=4627)
    p.add_argument("--log", default="stub.jsonl")
    a = p.parse_args()
    Handler.log_file = a.log
    ThreadingHTTPServer(("127.0.0.1", a.port), Handler).serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
