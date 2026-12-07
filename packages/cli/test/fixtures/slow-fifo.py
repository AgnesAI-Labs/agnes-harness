"""Read a real FIFO at the specified rate and retain its complete kernel tail after exit."""
import fcntl
import json
import os
from pathlib import Path
import select
import subprocess
import sys
import tempfile
import time

size, interval, mode, *command = sys.argv[1:]
size, interval = int(size), float(interval)
os.mkfifo("out.fifo")
reader = os.open("out.fifo", os.O_RDONLY | os.O_NONBLOCK)
writer = os.open("out.fifo", os.O_WRONLY | os.O_NONBLOCK)
if sys.platform.startswith("linux"):
    # Explicitly fill a one-page pipe, independently of the CI kernel's default capacity.
    fcntl.fcntl(writer, fcntl.F_SETPIPE_SZ, 4096)
try:
    with tempfile.TemporaryFile() as stderr:
        child = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=writer, stderr=stderr)
        try:
            startup = time.monotonic()
            while child.poll() is None and not select.select([reader], [], [], 0.025)[0]:
                assert time.monotonic() - startup < 40, "child neither wrote nor exited"
            if mode == 'reblock':
                os.set_blocking(writer, True)
            data = bytearray()
            start = time.monotonic()
            while child.poll() is None:
                assert time.monotonic() - start < 150, 'child did not finish'
                if size and select.select([reader], [], [], 0)[0]:
                    # After a complete stalled-write window, finish the ordinary Linux
                    # control promptly (a page at 16 B / 650 ms alone takes 166 s).
                    amount = 4096 if sys.platform.startswith("linux") and size == 16 and time.monotonic() - start > 11 else size
                    data.extend(os.read(reader, amount))
                time.sleep(interval)
            elapsed = time.monotonic() - start
            os.close(writer)
            writer = None
            # A disconnected writer helper may still own the last write fd briefly.
            deadline = time.monotonic() + 5
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not select.select([reader], [], [], remaining)[0]:
                    raise TimeoutError('FIFO writer did not close')
                try:
                    chunk = os.read(reader, 65536)
                except BlockingIOError:
                    continue
                if not chunk:
                    break
                data.extend(chunk)
            Path('received').write_bytes(data)
            stderr.seek(0)
            print(json.dumps(dict(code=child.returncode, elapsed=elapsed, stderr=stderr.read().decode())))
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()
finally:
    if writer is not None:
        os.close(writer)
    os.close(reader)
