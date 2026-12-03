"""Close the read end while the CLI owns a partially written frame."""
import os
from pathlib import Path
import select
import socket
import subprocess
import sys
import time

mode, *command = sys.argv[1:]
reader, writer = socket.socketpair()
writer.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 2048)
with reader, writer:
    if mode == 'direct':
        reader.close()
    child = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=writer, stderr=subprocess.PIPE)
    try:
        if mode != 'direct':
            assert select.select([reader], [], [], 30)[0], "no CLI output"
            assert reader.recv(1)
            if mode == 'concurrent':
                Path('host-write').touch()
                deadline = time.monotonic() + 5
                while not Path('host-queued').exists():
                    assert time.monotonic() < deadline, 'host write never queued'
                    time.sleep(0.005)
            reader.close()
        _, stderr = child.communicate(timeout=25)
        assert child.returncode == 0, (child.returncode, stderr.decode())
        assert not stderr, stderr.decode()
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()
