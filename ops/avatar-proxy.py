#!/usr/bin/env python3

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hashlib
import os
import subprocess
import tempfile
from urllib.parse import urlsplit


UPSTREAM_BASE_URL = "https://www.t.me"
CACHE_DIR = "/home/nokros/avatar-cache"


def cache_path(url):
    return os.path.join(
        CACHE_DIR,
        hashlib.sha256(url.encode("utf-8")).hexdigest() + ".img"
    )


class AvatarProxy(BaseHTTPRequestHandler):
    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.end_headers()

    def do_GET(self):
        parsed = urlsplit(self.path)
        path = parsed.path

        if not path.startswith("/avatar/i/userpic/"):
            self.send_error(404)
            return

        upstream = UPSTREAM_BASE_URL + path[len("/avatar"):]
        if parsed.query:
            upstream += "?" + parsed.query

        body_file = tempfile.NamedTemporaryFile(delete=False)
        body_file.close()
        cached_file = cache_path(upstream)

        try:
            if os.path.isfile(cached_file):
                with open(cached_file, "rb") as response_file:
                    body = response_file.read()

                self.send_response(200)
                self.send_header("Content-Type", "image/jpeg")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "public, max-age=86400")
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(body)
                return

            result = subprocess.run(
                [
                    "/usr/bin/curl",
                    "-4",
                    "-L",
                    "--fail",
                    "--silent",
                    "--show-error",
                    "--max-time",
                    "15",
                    "-A",
                    "TYAGA avatar proxy",
                    "-o",
                    body_file.name,
                    "-w",
                    "%{http_code}\n%{content_type}",
                    upstream
                ],
                capture_output=True,
                text=True,
                timeout=20,
                check=False
            )

            if result.returncode != 0:
                status = 404 if result.returncode == 22 else 502
                self.send_response(status)
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                return

            metadata = result.stdout.splitlines()
            status = int(metadata[0]) if metadata else 200
            content_type = (
                metadata[1]
                if len(metadata) > 1 and metadata[1]
                else "application/octet-stream"
            )
            with open(body_file.name, "rb") as response_file:
                body = response_file.read()

            os.makedirs(CACHE_DIR, exist_ok=True)
            temporary_cached_file = cached_file + ".tmp"
            with open(temporary_cached_file, "wb") as cached_response:
                cached_response.write(body)
            os.replace(temporary_cached_file, cached_file)

            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "public, max-age=86400")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(body)
        except (OSError, subprocess.TimeoutExpired) as error:
            print("Avatar proxy error:", error)
            self.send_response(502)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
        finally:
            try:
                os.unlink(body_file.name)
            except FileNotFoundError:
                pass

    def log_message(self, format, *args):
        pass


ThreadingHTTPServer(("127.0.0.1", 13002), AvatarProxy).serve_forever()
