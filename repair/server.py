"""Private HTTP service around repair.py. Only the web container should reach it.

POST /repair, /edit, /inspect, /measure, /find, /about or /page: one line of JSON with options, followed by the PDF.
The answer is one line of JSON, followed by the new PDF or, for /page, a JPEG.
"""
import json
import os
import pathlib
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MAX_BYTES = int(os.environ.get('MAX_FILE_MB', 100)) * 1024 * 1024
TIMEOUT = 260  # below the web server's own limit
WORK = pathlib.Path(tempfile.gettempdir()) / 'repair'
# Repairs need a lot of memory; looking at a PDF shouldn't have to wait for them.
heavy, slow, light = threading.Semaphore(1), threading.Semaphore(1), threading.Semaphore(2)
SLOTS = {'/repair': heavy, '/edit': heavy, '/inspect': light, '/measure': slow, '/find': light, '/locate': light, '/about': light, '/page': light}
MAX_OPTIONS = 5 * 1024 * 1024


def run(action, folder):
    # A separate process, so a crash or a hanging file can't take the service down.
    process = subprocess.Popen(
        [sys.executable, str(pathlib.Path(__file__).with_name('repair.py')), action, *(str(folder / n) for n in ('in.pdf', 'out', 'options.json'))],
        stdout=subprocess.PIPE, start_new_session=True)
    try:
        output, _ = process.communicate(timeout=TIMEOUT)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, signal.SIGKILL)  # includes Java
        process.communicate()
        return {'error': 'The repair took too long and was stopped.'}
    if process.returncode:
        return {'error': 'This PDF couldn’t be repaired. It may be too large or too complex.'}
    return json.loads(output)


class Handler(BaseHTTPRequestHandler):
    timeout = 60

    def answer(self, status, head, pdf=None):
        line = json.dumps(head).encode() + b'\n'
        self.send_response(status)
        self.send_header('Content-Type', 'application/octet-stream')
        self.send_header('Content-Length', str(len(line) + (pdf.stat().st_size if pdf else 0)))
        self.end_headers()
        self.wfile.write(line)
        if pdf:
            with pdf.open('rb') as file:
                shutil.copyfileobj(file, self.wfile)

    def do_GET(self):
        self.answer(200 if self.path == '/health' else 404, {})

    def do_POST(self):
        size = int(self.headers.get('Content-Length') or 0)
        if self.path not in SLOTS or not 0 < size <= MAX_BYTES * 1.5:
            self.close_connection = True
            return self.answer(400, {'error': 'Bad request.'})
        with tempfile.TemporaryDirectory(dir=WORK) as name:
            folder = pathlib.Path(name)
            options = self.rfile.readline(min(size, MAX_OPTIONS))
            size -= len(options)
            (folder / 'options.json').write_bytes(options)
            with (folder / 'in.pdf').open('wb') as file:
                while size:
                    chunk = self.rfile.read(min(size, 1 << 20))
                    if not chunk:
                        return
                    file.write(chunk)
                    size -= len(chunk)
            with SLOTS[self.path]:
                result = run(self.path[1:], folder)
            self.answer(422 if 'error' in result else 200, result, folder / 'out' if (folder / 'out').exists() and 'error' not in result else None)

    def log_message(self, *args):
        pass


if __name__ == '__main__':
    shutil.rmtree(WORK, ignore_errors=True)  # left behind if the container was killed
    WORK.mkdir()
    server = ThreadingHTTPServer(('0.0.0.0', 8000), Handler)
    signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
    server.serve_forever()
