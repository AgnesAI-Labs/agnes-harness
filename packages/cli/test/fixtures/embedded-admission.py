"""Exercise the embedded caller's stdio and keep ownership of peer timing."""
from contextlib import ExitStack
import errno
import fcntl
import json
import os
from pathlib import Path
import select
import socket
import subprocess
import sys
import tempfile
import time

from admission_pipe import open_pipe

name, *cmd = sys.argv[1:]
line = b'agh: Redirected Linux FIFO output requires the current @agnes/system-node native addon. Rebuild @agnes/system-node or update the runtime.\n'

def waitfile(name, child):
    end = time.monotonic() + 15
    while not Path(name).exists():
        assert child.poll() is None and time.monotonic() < end, name
        time.sleep(.002)

def drain(fd):
    data = bytearray()
    while select.select([fd], [], [], 3)[0]:
        try: part = os.read(fd, 65536)
        except OSError as error:
            if error.errno == errno.EIO and name == 'terminal-authorized': return data
            raise
        if not part:
            return data
        data.extend(part)
    raise TimeoutError('writer still open')

with ExitStack() as resources, tempfile.TemporaryFile() as log:
    host_fifo = open_pipe(resources, named=True) if sys.platform == 'darwin' and name == 'host-slow-full' else None
    named_reader = None
    if name.startswith('file-frame-'): os.mkfifo('frames')
    if name.startswith('filehandle-') and not name.endswith('regular'): os.mkfifo('handle-fifo')
    if name.startswith('late-open-'): os.mkfifo('pool-gate')
    if name in ('opening-pipe', 'opening-direct-fifo'):
        os.mkfifo('sink.fifo')
        named_reader = os.open('sink.fifo', os.O_RDONLY | os.O_NONBLOCK)
    if name == 'pending' or name.startswith(('atomic-', 'descriptor-')):
        sock, peer = socket.socketpair()
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 2048)
        out, recv = sock.detach(), peer.detach()
    else:
        recv, out = os.pipe()
    errread = None
    if name == 'terminal-authorized':
        errread, err = os.openpty()
    elif name.startswith('file-frame-') and not name.endswith('unknown'):
        errread=os.open('frames',os.O_RDONLY|os.O_NONBLOCK)
        err=os.open('frames',os.O_WRONLY)
        if sys.platform.startswith('linux'): fcntl.fcntl(err,fcntl.F_SETPIPE_SZ,4096)
    elif name.startswith('filehandle-') and not name.endswith('regular'):
        errread=os.open('handle-fifo',os.O_RDONLY|os.O_NONBLOCK)
        err=os.open('handle-fifo',os.O_WRONLY)
    elif name == 'file-frame-unknown':
        errread,err=os.pipe()
    elif 'merged' in name:
        err = out
    elif name == 'unused-corked-file' or name.startswith(('overlap-', 'atomic-', 'queue-', 'first-', 'physical-socket-')):
        sock, peer = socket.socketpair()
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 2048)
        err, errread = sock.detach(), peer.detach()
    elif host_fifo is not None:
        errread, err = (end.fileno() for end in host_fifo)
    elif name.startswith(('host-', 'decorator-fifo-', 'custom-method-', 'audit-', 'stock-fifo-', 'preimport-', 'physical-fake-', 'unpipe-', 'pass-', 'kernel-', 'transform-', 'shared-')) or name in ('pending', 'writestream-custom-fs', 'opaque-timer'):
        errread, err = os.pipe()
    else:
        err = log.fileno()
    if name.startswith(('file-frame-', 'descriptor-', 'overlap-', 'queue-', 'first-')):
        node_version = subprocess.check_output([cmd[0], '-p', 'process.versions.node']).strip()
    env = os.environ.copy()
    if name.startswith('file-frame-'): env['ADDON'] = 'new'
    if name.startswith('late-open-'): env['UV_THREADPOOL_SIZE'] = '1'
    if name.startswith('shared-'):
        env.pop('NODE_NO_WARNINGS', None)
        env.pop('NODE_OPTIONS', None)
    if name == 'unpipe-gc': cmd.insert(1, '--expose-gc')
    if name in ('queue-direct-open','queue-pipe-transform','queue-alias-cork'):
        # Leave exactly a short suffix behind the real socket capacity so B
        # still owns its queue, but can deliver within the diagnostic window.
        os.set_blocking(err, False)
        capacity = 0
        try:
            while True:
                capacity += os.write(err, b'X' * 65536)
        except BlockingIOError:
            pass
        remaining = capacity
        while remaining:
            remaining -= len(os.read(errread, remaining))
        os.set_blocking(err, True)
        env['PROBE_VERSION_SIZE'] = str(capacity + 128)
    inherited = (err,) if name.startswith(('queue-','first-')) and 'alias' in name else ()
    if inherited: env['PROBE_ALIAS_FD'] = str(err)
    child = subprocess.Popen([*cmd, 'probe', name], stdin=subprocess.PIPE, stdout=out, stderr=err, env=env, pass_fds=inherited)
    try:
        waitfile('ready', child)
        fill = 0
        if 'full' in name or name.startswith('kernel-') or name in ('shared-concurrent-12', 'shared-sequential-stalled-12') or name == 'decorated-forward':
            if sys.platform.startswith('linux') and not name.startswith('physical-socket-'):
                fcntl.fcntl(err, fcntl.F_SETPIPE_SZ, 4096)
            os.set_blocking(err, False)
            for size in (4096, 1):
                while True:
                    try:
                        fill += os.write(err, b'P' * size)
                    except BlockingIOError:
                        break
            os.set_blocking(err, True)
        if host_fifo is not None:
            # The slow reader can consume at most 46 chunks of 32 bytes.
            assert fill >= 4096, (name, fill)
        if 'normal-alias' in name: os.set_blocking(err, True)
        child.stdin.write(b'!')
        child.stdin.close()
        if name.startswith('file-frame-'):
            version=b'agh '+b'V'*65536+b' node '+node_version+b' protocol _agnes/v1\n'
            waitfile('started',child)
            if name.endswith('unknown'):
                Path('admit').touch()
                waitfile('returned',child)
                extra=os.open('frames',os.O_RDONLY|os.O_NONBLOCK)
                assert drain(extra)==version
                os.close(extra)
            else:
                assert select.select([errread],[],[],3)[0]
                if name.endswith('pending'):
                    Path('admit').touch()
                    time.sleep(.08)
                if name.endswith('closed'):
                    os.close(errread)
                    errread=None
                else:
                    if name.endswith('stalled'):
                        waitfile('completed',child)
                        assert 9500 < float(Path('returned').read_text()) < 12500
                    os.close(err)
                    if name.endswith('slow'):
                        data=bytearray()
                        while len(data)<len(version):
                            time.sleep(.84)
                            assert select.select([errread],[],[],3)[0]
                            block=os.read(errread,4096)
                            assert block
                            data.extend(block)
                        assert data==version
                    else:
                        data=drain(errread)
                        if name.endswith('stalled'): assert version.startswith(data) and len(data)<len(version)
                        else: assert data in (version,version+line), (len(data),data.find(line))
                    os.close(errread)
                    errread=None
        if name.startswith('late-open-'):
            waitfile('opening', child)
            time.sleep(.47)
            assert Path('returned').exists()
            os.close(os.open('pool-gate', os.O_WRONLY))
        if name.startswith('physical-'):
            waitfile('returned', child)
            waitfile('heartbeats', child)
        if name.startswith('first-'):
            time.sleep(.065)
            os.close(err)
            data = drain(errread)
            os.close(errread)
            errread = None
            version = b'agh '+b'V'*65536+b' node '+node_version+b' protocol _agnes/v1\n'
            assert data == line + version, (name,len(data),data.find(line),data.find(version))
        if name.startswith('kernel-'):
            waitfile('writing', child)
            time.sleep(.04 if 'fast' in name else .47)
            os.close(errread)
            errread = None
        if name == 'audit-closed':
            waitfile('close-peer', child)
            os.close(errread)
            errread = None
            Path('peer-closed').touch()
        if name == 'host-slow-full':
            waitfile('host-writing', child)
            slow = bytearray()
            started = time.monotonic()
            while time.monotonic() - started < 11.5:
                time.sleep(.25)
                slow.extend(os.read(errread, 32))
            if host_fifo is None:
                os.close(err)
            else:
                host_fifo[1].close()
            assert slow + drain(errread) == b'P' * fill + b'[[HOST]]'
            if host_fifo is None:
                os.close(errread)
            errread = None
        if name == 'audit-full':
            waitfile('host-writing', child)
            time.sleep(.48)
            os.close(err)
            assert drain(errread) == b'P' * fill + b'[[HOST-AUDIT]][[HOST-HEARTBEAT]]'
            os.close(errread)
            errread = None
        if name.startswith('queue-'):
            assert select.select([errread], [], [], 3)[0]
            Path('version-started').touch()
            waitfile('admitting', child)
            if name in ('queue-pipe-transform','queue-alias-cork','queue-direct-open'): time.sleep(.045)
            if name.endswith('expired'):
                waitfile('returned', child)
                time.sleep(.23)
            os.close(err)
            data = drain(errread)
            os.close(errread)
            errread = None
            version = b'agh ' + b'V' * int(env.get('PROBE_VERSION_SIZE', '65536')) + b' node ' + node_version + b' protocol _agnes/v1\n'
            assert data == version + (line if name.endswith('open') else b''), (name, len(data), data[-160:])
        if name.startswith('overlap-'):
            initial = bytearray()
            while len(initial) < len(line):
                assert select.select([errread], [], [], 2)[0], name
                partial = os.read(errread, len(line) - len(initial))
                assert partial, name
                initial.extend(partial)
            assert initial == line
            Path('diagnostic-read').touch()
            if name.endswith('a-first'): waitfile('returned', child)
            os.close(err)
            data = drain(errread)
            os.close(errread)
            errread = None
            version = b'V' * 65536 if name.endswith('a-first') else b'test'
            expected = b'agh ' + version + b' node ' + node_version + b' protocol _agnes/v1\n'
            assert data == expected + b'[[HOST]]', (name, len(data), data[:60])
        if name == 'pending' or name.startswith('atomic-'):
            waitfile('returned', child)
            time.sleep(.15)
            os.close(out)
            out = None
            assert drain(recv) == b'A' * (64000 if name == 'pending' else 65536) + b'[[PENDING]][[HOST]]'
        child.wait(timeout=3)
        if child.returncode != 0:
            log.seek(0)
            print(log.read().decode(errors='replace'), file=sys.stderr)
        assert child.returncode == 0 and Path('completed').read_text() == 'ok', (name, child.returncode)
        if named_reader is not None:
            assert os.read(named_reader, 4096) == b''
            os.close(named_reader)
        assert not Path('uncaught').exists()
        elapsed = float(Path('returned').read_text())
        if name.startswith('stock-fifo-') and name.endswith('full'):
            assert fill and 210 <= elapsed < 600, (name, fill, elapsed)
        if out is not None:
            os.close(out)
            out = None
            data = drain(recv)
            if name.startswith('descriptor-'):
                assert data == b'agh test node ' + node_version + b' protocol _agnes/v1\n', data
            elif name == 'host-merged-order':
                assert data == b'AB', data
            elif name == 'decorated-corked-sibling':
                assert data == b'PRIOR', data
            else:
                assert data == (b'P' * fill if 'merged' in name else b''), (name, len(data))
        if errread is not None:
            # Darwin discards unread terminal output when the final slave closes.
            if name == 'terminal-authorized':
                assert select.select([errread],[],[],2)[0]
                data = os.read(errread,4096)
                os.close(err)
            else:
                os.close(err)
                data = drain(errread)
            expected = b''
            if name == 'terminal-authorized': expected = line.replace(b'\n',b'\r\n')
            elif name == 'unused-corked-file': expected=b'PRIOR'
            elif name in ('pending', 'opaque-timer') or (name.startswith('stock-fifo-') and 'untrusted' not in name):
                expected = line
            elif name == 'audit-open':
                expected = b'[[HOST-AUDIT]][[HOST-HEARTBEAT]]'
            elif name == 'host-cork64':
                expected = bytes(range(64))
            assert data == (b'P' * fill if fill else expected), (name, len(data), data[-160:])
        log.seek(0)
        assert log.read() == b''
        result = dict(case=name, elapsed=elapsed, fill=fill, hostExit=child.returncode)
        if name == 'host-slow-full':
            result['hostReceiptMs'] = float(Path('host-receipt-ms').read_text())
            if sys.platform.startswith('linux'): assert result['hostReceiptMs'] > 11000, result
        if Path('heartbeats').exists(): result['heartbeats'] = int(Path('heartbeats').read_text())
        if Path('settled').exists(): result['settledMs'] = float(Path('settled').read_text())
        print(json.dumps(result))
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()
        os.close(recv)
        if out is not None:
            os.close(out)
        if errread is not None and host_fifo is None:
            os.close(errread)
