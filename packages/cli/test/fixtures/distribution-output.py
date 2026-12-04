"""Exercise the three shipped entry points without a loader changing execArgv or fd types."""

import concurrent.futures
import fcntl
import json
import os
from pathlib import Path
import select
import shutil
import subprocess
import sys
import tempfile
import time

node, launcher, local, addon = map(Path, sys.argv[1:])
diagnostic = b"agh: Redirected Linux FIFO output requires the current @agnes/system-node native addon. Rebuild @agnes/system-node or update the runtime.\n"
env = {**os.environ, "PATH": str(node.parent) + os.pathsep + os.environ["PATH"]}
env.pop("NODE_OPTIONS", None)
env.pop("NODE_PATH", None)
env.pop("AGH_TIMING", None)
release = {}
version = subprocess.check_output([node, "-p", "process.versions.node"]).strip()


def probe(case):
    build, entry, kind, flags, command = case
    environment = dict(env)
    if flags == "environment":
        environment["NODE_OPTIONS"] = "--no-warnings"
        flags = ()
    read, write = os.pipe()
    errread, errwrite = os.openpty() if kind == "tty" else os.pipe()
    try:
        if sys.platform == "linux":
            fcntl.fcntl(write, fcntl.F_SETPIPE_SZ, 4096)
        filled = bytearray()
        if kind == "full":
            os.set_blocking(write, False)
            for size in (4096, 1):
                try:
                    while True:
                        filled.extend(b"P" * os.write(write, b"P" * size))
                except BlockingIOError:
                    pass
            os.set_blocking(write, True)
        start = time.monotonic()
        child = subprocess.Popen(
            [node, *flags, release[build][entry], *command],
            env=environment,
            stdin=subprocess.DEVNULL,
            stdout=write,
            stderr=errwrite,
        )
        try:
            code = child.wait(
                timeout=16 if kind == "full" and build == "current" else 5
            )
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()
        elapsed = time.monotonic() - start
        data = (
            os.read(read, len(filled) + 4096)
            if select.select([read], [], [], 0)[0]
            else b""
        )
        err = (
            os.read(errread, 4096) if select.select([errread], [], [], 0.02)[0] else b""
        )
        if sys.platform == "linux" and build == "missing":
            expected = (
                b""
                if flags in (("--require", "./noop.cjs"), ("--import", "./noop.cjs"))
                or case[3] == "environment"
                else diagnostic
            )
            if kind == "tty":
                expected = expected.replace(b"\n", b"\r\n")
            assert (code, data, err) == (1, filled, expected), (
                case,
                code,
                data[-80:],
                err,
            )
        elif kind == "full":
            assert (
                code == 1
                and data == filled
                and 9 <= elapsed < 15
                and b"incomplete" in err.lower()
            ), (case, code, err, elapsed)
        else:
            assert (
                code == 0
                and data.startswith(b"agh ")
                and data.endswith(b" node " + version + b" protocol _agnes/v1\n")
                and not err
            ), (case, code, data, err)
        return dict(
            build=build,
            entry=entry,
            kind=kind,
            flags=case[3],
            command=command,
            code=code,
            elapsed=round(elapsed, 3),
            added=len(data) - len(filled),
            diagnostic=len(err),
        )
    finally:
        for fd in (read, write, errread, errwrite):
            os.close(fd)


with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    os.chdir(root)
    Path("noop.cjs").write_text("")
    for name in ("current", "missing"):
        pkg = root / name
        bundle = pkg / "dist/local"
        bundle.mkdir(parents=True)
        (pkg / "bin").mkdir()
        (pkg / "package.json").write_text('{"type":"module"}')
        for src, dest in [
            (launcher, pkg / "bin/agh"),
            (local / "agnes.mjs", bundle / "agnes.mjs"),
            (local / "agnes-main.mjs", bundle / "agnes-main.mjs"),
        ]:
            shutil.copyfile(src, dest)
        if name == "current":
            native = bundle / "node_modules/@agnes/system-node"
            native.mkdir(parents=True)
            (native / "package.json").write_text(
                '{"name":"@agnes/system-node","exports":{"./native":"./addon.node"}}'
            )
            shutil.copyfile(addon, native / "addon.node")
        release[name] = {
            "bin": pkg / "bin/agh",
            "local": bundle / "agnes.mjs",
            "backend": bundle / "agnes-main.mjs",
        }
    cases = [
        ("current", entry, kind, (), ("--version",))
        for entry in release["current"]
        for kind in ("empty", "full")
    ]
    if sys.platform == "linux":
        cases += [
            ("missing", entry, kind, (), ("--version",))
            for entry in release["missing"]
            for kind in ("empty", "full", "tty")
        ]
        cases += [
            ("missing", "backend", "empty", flags, ("api", "--help"))
            for flags in [
                ("--max-semi-space-size=2",),
                ("--no-warnings",),
                ("--enable-source-maps",),
                ("--require", "./noop.cjs"),
                ("--import", "./noop.cjs"),
                "environment",
            ]
        ]
        cases.append(("missing", "bin", "empty", (), ("api", "--help")))
    with concurrent.futures.ThreadPoolExecutor(3) as pool:
        for row in pool.map(probe, cases):
            print(json.dumps(row), flush=True)
