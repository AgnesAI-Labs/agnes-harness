"""Observe kernel bytes, Writable receipts and natural exit independently."""
import concurrent.futures, fcntl, json, os, select, socket, subprocess, sys, tempfile, time
from pathlib import Path

entry, stdout_module, certificates, *node = sys.argv[1:]
script = Path(__file__).resolve().with_suffix('.mjs')
version = subprocess.check_output([node[0], '-p', 'process.versions.node']).strip()
def line(value):
    return b'agh ' + value + b' node ' + version + b' protocol _agnes/v1\n'
cases = ['tls','subclass','generic','custom-fs','small64','host-large','host-large-raw','host-end','pending-write','pending-end',
         'socket-slow','socket-slow-raw','socket-slow-half','socket-slow-half-raw',
         'socket-unread','socket-unread-raw','socket-unread-release-raw']
cases += [p+'-'+m for p in ('pre','post','instance') for m in ('single','vector')]
cases += ['alias-blocked','alias-nonblock','alias-authorized','copy-unread','cork-cancel','one-probe','two-probe',
          'upper-short','upper-large','upper-print-large','record-large','proto-before','proto-after','frozen','fixed-fifo','fixed-pending','fixed-file-large']
if os.environ.get('ONLY_OUTPUT_CASES'):
    cases=os.environ['ONLY_OUTPUT_CASES'].split(',')

def case(name):
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp)
        fifo=name.startswith(('host-','reject-')) or name=='small64' or name.split('-')[0] in ('pre','post','instance')
        fifo = fifo or name.endswith('-probe') or name.startswith('upper-') or name in ('cork-cancel','fixed-fifo','record-large')
        if fifo:
            os.mkfifo(root/'fifo')
            reader=os.open(root/'fifo',os.O_RDONLY|os.O_NONBLOCK)
            writer=os.open(root/'fifo',os.O_WRONLY)
            if sys.platform=='linux': fcntl.fcntl(writer,fcntl.F_SETPIPE_SZ,4096)
        else:
            sink,peer=socket.socketpair()
            sink.setsockopt(socket.SOL_SOCKET,socket.SO_SNDBUF,2048)
            writer,reader=sink.detach(),peer.detach()
        os.set_blocking(reader,False)
        data=bytearray()
        try:
            with tempfile.TemporaryFile() as errors:
                env={**os.environ,'TEST_FD':str(writer)}
                args=[*node,str(script),name,entry,stdout_module,certificates]
                child=subprocess.Popen(args,cwd=tmp,env=env,stdout=subprocess.DEVNULL,
                    stderr=writer if name=='custom-fs' or name.startswith('proto-') else errors,pass_fds=(writer,))
                try:
                    if name.startswith('alias-'):
                        limit = time.monotonic()+5
                        while not (root/'ready').exists():
                            assert time.monotonic()<limit
                            time.sleep(.002)
                        os.set_blocking(writer,False)
                        fill=0
                        try:
                            while True:fill+=os.write(writer,b'P'*2048)
                        except BlockingIOError:pass
                        os.set_blocking(writer,name!='alias-nonblock')
                        (root/'start').touch()
                    os.close(writer);writer=None
                    start=time.monotonic()
                    before_release=None
                    drip=None
                    slow = 'slow' in name
                    started_reading = None
                    # The last bytes can be in the kernel when main returns. Keep
                    # the same reader cadence through the last byte of the frame.
                    while child.poll() is None or (slow and len(data) < len(line(b'V'*65536))):
                        assert time.monotonic()-start<42, name
                        if name.startswith('alias-'):
                            if time.monotonic()-start>.5:
                                pulse=root/'heartbeat'
                                assert pulse.exists() and time.time()-pulse.stat().st_mtime<.7,name
                            time.sleep(.02)
                            continue
                        if name.endswith('-probe'):
                            if drip is None and select.select([reader],[],[],.02)[0]:drip=time.monotonic()
                            if drip is None:continue
                            if time.monotonic()-drip<13:
                                time.sleep(.1)
                                if select.select([reader],[],[],0)[0]:data.extend(os.read(reader,16))
                                continue
                        if 'unread' in name:
                            if not (root/'returned').exists():
                                time.sleep(.01); continue
                            if name=='copy-unread' and before_release is None:
                                with socket.socket(fileno=os.dup(reader)) as peer:
                                    before_release=len(peer.recv(131072,socket.MSG_PEEK))
                            if 'release' in name and not (root/'released').exists():
                                with socket.socket(fileno=os.dup(reader)) as peer:
                                    before = peer.recv(131072,socket.MSG_PEEK)
                                time.sleep(.08)
                                data.extend(os.read(reader,131072))
                                time.sleep(.08)
                                assert bytes(data)==before and not select.select([reader],[],[],0)[0]
                                (root/'released').touch()
                            elif name.endswith('raw'):
                                # No release: a genuinely cancelled writer exits with the socket still full.
                                child.wait(timeout=1.5)
                                break
                            (root/'released').touch()
                        if slow and started_reading is None:
                            if not select.select([reader],[],[],.05)[0]:continue
                            started_reading = time.monotonic()
                        if slow: time.sleep(.62)
                        if select.select([reader],[],[],.025)[0]:
                            b=os.read(reader,(2048 if 'half' in name else 4096) if slow else 65536)
                            if b:
                                data.extend(b)
                                if name.startswith('host-large'):(root/'first').touch()
                            elif child.poll() is not None:break
                            else: time.sleep(.005)
                    errors.seek(0)
                    assert child.returncode==0,(name,child.returncode,errors.read()[:2500])
                    while select.select([reader],[],[],.15)[0]:
                        tail=os.read(reader,65536)
                        if not tail:break
                        data.extend(tail)
                    row=json.loads((root/'result').read_text())
                    if name.startswith('alias-'): assert data==b'P'*fill,(name,len(data),fill)
                    elif name.startswith('proto-'):assert data==b'[embed]'+line(b'test')
                    elif name=='copy-unread':
                        row['in_flight_after_cancel']=len(data)-before_release
                        assert data==line(b'V'*65536)[:len(data)] and 0<=row['in_flight_after_cancel']<=2048,(name,row,len(data))
                    elif name=='cork-cancel':assert data==b'HOST'
                    elif name.endswith('-probe'):assert data==(b'!' if name=='two-probe' else b'')+b'V'*32768
                    elif name.startswith('upper-'):assert data==line(b'V'*65536 if name.endswith('large') else b'test').upper()
                    elif name in ('frozen','fixed-fifo'):assert data==line(b'V'*65536 if name=='fixed-fifo' else b'test')
                    elif name.startswith('host-'):
                        assert data==line(b'V'*65536 if 'large' in name else b'test')+b'HOST',(name,len(data),data.find(b'HOST'))
                    elif slow:
                        row['reader_ms'] = (time.monotonic() - started_reading) * 1000
                        assert data==line(b'V'*65536) and row['reader_ms']>10000,(name,len(data),row)
                        # With the smaller reads, the command itself must stay
                        # alive and observe progress across the 10 s stall window.
                        if 'half' in name:assert row['ms']>10000,(name,row)
                    elif 'unread' in name: assert len(data)<65573 and 9000<row['ms']<12500,(name,len(data),row)
                    elif name=='custom-fs': assert data==line(b'test'),data
                    elif name=='small64': assert data==bytes(range(64)) and row['ms']<500,row
                    else: assert not data,(name,data[:60])
                    row['received']=len(data)
                    return row
                finally:
                    if child.poll() is None:child.kill();child.wait()
        finally:
            if writer is not None:os.close(writer)
            os.close(reader)

with concurrent.futures.ThreadPoolExecutor(3) as pool:
    for row in pool.map(case,cases):print(json.dumps(row),flush=True)
