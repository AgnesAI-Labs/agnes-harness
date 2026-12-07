"""Run a CLI child with a rate-limited AF_UNIX stdout, including its unread kernel tail."""
import json
import os
from pathlib import Path
import select
import socket
import subprocess
import sys
import tempfile
import time

path, capacity, size, interval, mode, *command = sys.argv[1:]
stop_after_main = mode.startswith("embedded-")
mode = mode.removeprefix("embedded-")
reblock = mode == "reblock"
size = int(size)
interval = float(interval)
reader, writer = socket.socketpair()
writer.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, int(capacity))
writer.setblocking(mode not in ("merged", "reblock"))
original = writer.getblocking()
with reader, writer, tempfile.TemporaryFile() as stderr:
    with subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=writer,
                          stderr=writer if mode == "merged" else stderr) as child:
        try:
            ready_by = time.monotonic() + 45
            if stop_after_main:
                while not Path("stdio-initialized").exists():
                    if child.poll() is not None or time.monotonic() >= ready_by:
                        raise TimeoutError("embedded host did not initialize stdio")
                    time.sleep(0.01)
                os.set_blocking(writer.fileno(), False)
                Path("host-nonblocking").touch()
            while child.poll() is None and not select.select([reader], [], [], 0.05)[0]:
                if time.monotonic() >= ready_by:
                    raise TimeoutError("child did not produce output")
            if reblock:
                os.set_blocking(writer.fileno(), True)
            start = time.monotonic()
            data = bytearray()
            while child.poll() is None:
                if time.monotonic() - start > 145:
                    raise TimeoutError("child did not exit")
                if size and not (stop_after_main and os.path.exists("main-returned")) and select.select([reader], [], [], 0.05)[0]:
                    data.extend(reader.recv(size))
                time.sleep(interval)
            elapsed = time.monotonic() - start
            restored = os.get_blocking(writer.fileno()) == original
            writer.close()
            while chunk := reader.recv(65536):
                data.extend(chunk)
        finally:
            if child.poll() is None:
                child.kill()
    with open(path, "wb") as received:
        received.write(data)
    stderr.seek(0)
    print(json.dumps(dict(code=child.returncode, elapsed=elapsed, bytes=len(data),
                          restored=restored, stderr=stderr.read().decode())))
