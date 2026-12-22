"""Restore blocking on a shared FIFO after the CLI has started delivering to it."""
import json
import os
import select
import subprocess
import sys
import time

os.mkfifo("merged.fifo")
reader = os.open("merged.fifo", os.O_RDONLY | os.O_NONBLOCK)
writer = os.open("merged.fifo", os.O_WRONLY)
try:
    with subprocess.Popen(sys.argv[1:], stdin=subprocess.DEVNULL, stdout=writer, stderr=writer) as child:
        try:
            if not select.select([reader], [], [], 40)[0]:
                raise TimeoutError("no CLI output")
            start = time.monotonic()
            time.sleep(1)
            os.set_blocking(writer, True)
            assert os.get_blocking(writer)
            code = child.wait(timeout=14)
            print(json.dumps(dict(code=code, elapsed=time.monotonic()-start)))
        finally:
            if child.poll() is None:
                child.kill()
finally:
    os.close(writer)
    os.close(reader)
