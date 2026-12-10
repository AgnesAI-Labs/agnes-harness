"""Inspect a turn's inherited Seatbelt policy without reading process arguments or environment."""
import ctypes
import errno
import json
import os
import subprocess
import sys

lib = ctypes.CDLL("/usr/lib/libsandbox.1.dylib", use_errno=True)
check = lib.sandbox_check
# Declare the fixed arguments of this variadic function explicitly for the arm64 ABI.
check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
check.restype = ctypes.c_int
global_name = 2
flags = global_name | ctypes.c_int.in_dll(lib, "SANDBOX_CHECK_NO_REPORT").value
allow, deny = (s.encode("ascii") for s in sys.argv[1:3])


def verdict(pid, service):
    ctypes.set_errno(0)
    result = check(pid, b"mach-lookup", flags, ctypes.c_char_p(service))
    if result in (0, 1):
        return result
    if ctypes.get_errno() == errno.ESRCH:
        return None
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return None
    raise RuntimeError("Cannot verify process sandbox policy")


def owned(pid):
    return verdict(pid, deny) == 1 and verdict(pid, allow) == 0


if "--probe" in sys.argv:
    with subprocess.Popen(["/usr/bin/sandbox-exec", "-p", sys.stdin.read(), "/bin/cat"],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
        try:
            child.stdin.write(b"ok\n")
            child.stdin.flush()
            if child.stdout.readline() != b"ok\n" or not owned(child.pid) or owned(os.getpid()):
                raise RuntimeError("Cannot distinguish turn Seatbelt policy on this host")
        finally:
            child.stdin.close()
    print("[]")
else:
    table = subprocess.check_output(["/bin/ps", "-U", str(os.getuid()), "-o", "pid=,stat="], text=True)
    result = []
    for row in table.splitlines():
        pid, state = row.split()
        if not state.startswith("Z") and "E" not in state and owned(int(pid)):
            result.append(int(pid))
    print(json.dumps(result))
