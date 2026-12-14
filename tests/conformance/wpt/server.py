"""Run the pinned WPT server, window wrappers, Python handlers and pipes."""
import json
import os
import ssl
import sys
import threading
import time


def serve():
    root, work, log, bind = sys.argv[1:]
    sys.path.insert(0, os.path.join(root, "tools"))
    # localpaths selects WPT's own copies of h2, html5lib, etc. No pip install.
    import localpaths
    from serve.serve import WindowHandler
    from wptserve import routes, server, stash

    assert os.path.realpath(localpaths.repo_root) == os.path.realpath(root)
    with open(os.path.join(work, "routes.json"), encoding="utf8") as f:
        allowed = set(json.load(f))
    lock = threading.Lock()

    class Audit(server.Http1WebTestRequestHandler):
        def finish(self):
            super().finish()
            # Upstream emits close-delimited file responses. Its direct TLS
            # listener leaves shutdown to socketserver, which closes TCP
            # without a TLS close_notify. Authenticate EOF for strict clients.
            if isinstance(self.request, ssl.SSLSocket):
                try:
                    self.request.settimeout(1)
                    self.request.unwrap().close()
                except (OSError, ValueError):
                    self.request.close()

        def finish_handling(self, request, response, handler):
            start = time.monotonic_ns()
            path = request.url_parts.path
            visible = path in allowed
            try:
                super().finish_handling(request, response, handler if visible else None)
            finally:
                item = dict(path=path, query=request.url_parts.query, method=request.method,
                            allowed=visible, status=response.status[0],
                            start=start, end=time.monotonic_ns())
                with lock, open(log, "a", encoding="utf8") as stream:
                    stream.write(json.dumps(item) + "\n")

    with stash.StashServer():
        http = server.WebTestHttpd(
            host=bind, port=0, doc_root=root, use_ssl=True, handler_cls=Audit,
            key_file=os.path.join(work, "server.key"),
            certificate=os.path.join(work, "server.pem"),
            routes=[("GET", "*.window.html", WindowHandler())] + routes.routes,
        )
        http.start()
        try:
            print(json.dumps({"port": http.port}), flush=True)
            sys.stdin.buffer.read()
        finally:
            http.stop()


if __name__ == "__main__":
    serve()
