"""TLS reverse proxy for the RSI evaluation on TB: the task container maps api.llm.sg (the host default
review gateway) to this host; requests are passed on to the evaluation gateway, path kept, streamed back.
The Authorization header comes from the container (the review credential); nothing is logged but method,
path, status and duration."""
import http.client, http.server, socketserver, ssl, sys, time, urllib.parse

UP = urllib.parse.urlparse(sys.argv[1])  # e.g. https://agrouter-test.agnes-ai.com/v1
FROM_PREFIX = "/v1"
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 443
HOP = {"connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer", "host", "content-length"}

def stamp(): return time.strftime("%m-%d %H:%M:%S")

class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def handle_one(self):
        t = time.time()
        n = int(self.headers.get("content-length") or 0)
        body = self.rfile.read(n) if n else None
        path = self.path
        if path.startswith(FROM_PREFIX): path = UP.path.rstrip("/") + path[len(FROM_PREFIX):]
        hdr = {k: v for k, v in self.headers.items() if k.lower() not in HOP}
        if body is not None: hdr["Content-Length"] = str(len(body))
        c = http.client.HTTPSConnection(UP.hostname, UP.port or 443, timeout=600, context=ssl.create_default_context())
        try:
            c.request(self.command, path, body=body, headers=hdr)
            r = c.getresponse()
            self.send_response(r.status)
            for k, v in r.getheaders():
                if k.lower() not in HOP: self.send_header(k, v)
            self.send_header("Transfer-Encoding", "chunked")
            self.send_header("Connection", "close")
            self.end_headers()
            while True:
                chunk = r.read1(65536) if hasattr(r, "read1") else r.read(65536)
                if not chunk: break
                self.wfile.write(b"%x\r\n%s\r\n" % (len(chunk), chunk)); self.wfile.flush()
            self.wfile.write(b"0\r\n\r\n")
            print(f"{stamp()} {self.command} {self.path} {r.status} {time.time()-t:.1f}s", flush=True)
        except Exception as e:
            print(f"{stamp()} {self.command} {self.path} ERROR {type(e).__name__}", flush=True)
            try: self.send_error(502)
            except Exception: pass
        finally:
            c.close(); self.close_connection = True
    do_GET = do_POST = handle_one

class S(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True

ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain("server.crt", "server.key")
srv = S((sys.argv[3] if len(sys.argv) > 3 else "127.0.0.1", PORT), H)
srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
print("listening", PORT, flush=True)
srv.serve_forever()
