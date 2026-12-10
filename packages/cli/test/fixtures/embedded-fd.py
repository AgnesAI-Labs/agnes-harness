"""Observe the borrowed open file description before the embedding process exits."""
import os
from pathlib import Path
import select
import signal
import socket
import subprocess
import sys
import tempfile
import time

mode, *command = sys.argv[1:]
if mode == "socket":
    read_socket, write_socket = socket.socketpair()
    write_socket.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 2048)
    reader, writer = read_socket.detach(), write_socket.detach()
else:
    os.mkfifo("stdio.fifo")
    reader = os.open("stdio.fifo", os.O_RDONLY | os.O_NONBLOCK)
    writer = os.open("stdio.fifo", os.O_WRONLY)

def wait_file(name, child, deadline):
    while not Path(name).exists():
        if child.poll() is not None or time.monotonic() > deadline:
            raise RuntimeError("child did not reach " + name)
        time.sleep(0.01)

with tempfile.TemporaryFile() as stderr:
    with subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=writer, stderr=stderr) as child:
        deadline = time.monotonic() + 45
        try:
            wait_file("ready", child, deadline)
            os.set_blocking(writer, True)
            assert os.get_blocking(writer)
            Path("start").touch()
            if mode.startswith("kill"):
                assert select.select([reader], [], [], 30)[0]
                if mode == "kill-active":
                    wait_file("active-request", child, deadline)
                if mode == "kill-queued":
                    Path("queue-marker").touch()
                    wait_file("queued", child, deadline)
                os.kill(int(Path("helper-pid").read_text()), signal.SIGKILL)
            data = bytearray()
            while child.poll() is None:
                if time.monotonic() > deadline:
                    raise TimeoutError("embedded CLI did not finish")
                if Path("returned").exists() and not Path("checked").exists():
                    assert os.get_blocking(writer), "borrowed descriptor was left nonblocking"
                    Path("checked").touch()
                if select.select([reader], [], [], 0.02)[0]:
                    data.extend(os.read(reader, 1024))
                time.sleep(0.005)
        finally:
            if child.poll() is None:
                child.kill()
    os.close(writer)
    while chunk := os.read(reader, 65536):
        data.extend(chunk)
    os.close(reader)
    stderr.seek(0)
    diagnostics = stderr.read().decode()
    assert child.returncode == 0, diagnostics
    assert "Unhandled 'error'" not in diagnostics
    if mode == "kill-active":
        assert data.count(b"AFTER-UNCERTAIN") == 1
    if mode == "kill-queued":
        assert data.count(b"HOST-MARKER-1") == 1 and data.endswith(b"HOST-MARKER-1HOST-MARKER-2" + b"H" * 8192)
    assert data.endswith(b"H" * 8192) and Path("completed").exists()
