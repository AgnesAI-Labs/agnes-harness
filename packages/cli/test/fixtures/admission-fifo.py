"""Require the CLI to finish before allowing any reads from its diagnostic pipe."""
import fcntl
import json
import os
from pathlib import Path
import select
import subprocess
import sys
import tempfile
import time

mode, destination, *command = sys.argv[1:]
reader, writer = os.pipe()
separate = os.pipe() if destination in ('separate', 'borrowed-fifo') else None
with tempfile.TemporaryFile() as errfile:
    err_fd = separate[1] if separate else writer if destination == 'merged' else errfile.fileno()
    child = subprocess.Popen(command + [mode, destination], stdout=writer, stderr=err_fd, stdin=subprocess.PIPE)
    try:
        startup = time.monotonic()
        while not Path('ready').exists():
            assert child.poll() is None and time.monotonic() - startup < 30, 'failed before ready'
            time.sleep(.01)
        fill = 0
        if separate or destination == 'merged':
            if sys.platform.startswith('linux'):
                fcntl.fcntl(err_fd, fcntl.F_SETPIPE_SZ, 4096)
            os.set_blocking(err_fd, False)
            for size in (4096, 1):
                while True:
                    try:
                        fill += os.write(err_fd, b'P' * size)
                    except BlockingIOError:
                        break
            os.set_blocking(err_fd, True)
        start = time.monotonic()
        child.stdin.write(b'!')
        child.stdin.close()
        child.wait(timeout=2)
        elapsed = time.monotonic() - start
        os.close(writer)
        if separate:
            os.close(separate[1])

        def received(fd):
            data = bytearray()
            deadline = time.monotonic() + 5
            while True:
                left = deadline - time.monotonic()
                assert left > 0 and select.select([fd], [], [], left)[0], 'writer did not close'
                chunk = os.read(fd, 65536)
                if not chunk:
                    return bytes(data)
                data.extend(chunk)

        stdout = received(reader)
        if destination == 'merged':
            assert stdout == b'P' * fill
        else:
            assert stdout == b''
        if separate:
            assert received(separate[0]) == b'P' * fill
        errfile.seek(0)
        diagnostic = errfile.read().decode()
        if destination.startswith('custom'):
            diagnostic = Path('custom-diagnostic').read_text()
        if mode == 'embedded':
            assert Path('main-result').read_text() == '1'
        print(json.dumps(dict(code=child.returncode, elapsed=elapsed, diagnostic=diagnostic, filled=fill)))
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()
        os.close(reader)
        if separate:
            os.close(separate[0])
