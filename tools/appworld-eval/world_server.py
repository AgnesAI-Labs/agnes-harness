"""One AppWorld task world behind a localhost HTTP endpoint that only executes code (#29 AppWorld eval).

Run with the AppWorld venv's python, APPWORLD_ROOT set to the AppWorld root (data/ and experiments/):

    python world_server.py --task-id <id> --experiment <name> --port <port> --ready <file>

It opens `AppWorld(task_id, experiment_name)` with the library defaults (the same world the official
agents get), writes the task card (instruction, supervisor, datetime) to the ready file, then serves:

    POST /execute   body {"code": "..."}  ->  {"output": "..."}   (world.execute; state saved after each call)

Nothing else is exposed: no evaluate, no ground truth, no task metadata beyond the ready file. The
official evaluator (`appworld evaluate`) reads the saved outputs after the run. SIGTERM closes the world.
The server is single-threaded on purpose: AppWorld runs code on the main thread (its timeout uses signals).
"""

import argparse
import json
import os
import signal
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

from appworld import AppWorld

world: AppWorld | None = None


class Handler(BaseHTTPRequestHandler):
    def _send(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:  # noqa: N802
        if self.path != "/execute":
            self._send(404, {"error": "only POST /execute is served"})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            code = json.loads(self.rfile.read(length) or b"{}").get("code")
        except Exception as error:  # noqa: BLE001
            self._send(400, {"error": f"bad request: {error}"})
            return
        if not isinstance(code, str):
            self._send(400, {"error": 'body must be {"code": "<python>"}'})
            return
        assert world is not None
        self._send(200, {"output": world.execute(code)})

    def do_GET(self) -> None:  # noqa: N802
        self._send(404, {"error": "only POST /execute is served"})

    def log_message(self, format: str, *args) -> None:  # noqa: A002
        sys.stderr.write("%s\n" % (format % args))


def main() -> None:
    global world
    parser = argparse.ArgumentParser()
    parser.add_argument("--task-id", required=True)
    parser.add_argument("--experiment", required=True)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--ready", required=True)
    args = parser.parse_args()
    if not os.environ.get("APPWORLD_ROOT"):
        sys.exit("APPWORLD_ROOT is not set")

    world = AppWorld(task_id=args.task_id, experiment_name=args.experiment)
    server = HTTPServer(("127.0.0.1", args.port), Handler)

    def stop(*_: object) -> None:
        try:
            if world is not None:
                world.close()
        finally:
            os._exit(0)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    task = world.task
    card = {
        "task_id": task.id,
        "instruction": task.instruction,
        "supervisor": {k: task.supervisor[k] for k in ("first_name", "last_name", "email", "phone_number")},
        "datetime": str(task.datetime),
        "port": args.port,
        "pid": os.getpid(),
    }
    tmp = args.ready + ".tmp"
    with open(tmp, "w") as f:
        json.dump(card, f, indent=2)
    os.replace(tmp, args.ready)
    server.serve_forever()


if __name__ == "__main__":
    main()
