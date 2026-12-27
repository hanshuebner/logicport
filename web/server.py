#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = ["aiohttp", "pyusb"]
# ///
"""Logic analyzer in the browser, for the Intronix LogicPort LA1034."""
import argparse, asyncio, io, json, pathlib, queue, re, sys, threading, time, webbrowser

from aiohttp import WSMsgType, web

import analyzer
from analyzer import SettingsError
from demo import DemoAnalyzer

HERE = pathlib.Path(__file__).resolve().parent
POLL = 0.1  # seconds between updates of line status and frequency
RELEASE = 3  # seconds without a browser until the device is released
MAX_EXPORT = 100_000_000  # samples
MIN_INTERVAL = 0.05  # seconds between recurring acquisitions


class Device(threading.Thread):
    """Owns the analyzer. Takes commands from a queue and publishes messages."""

    def __init__(self, opener, publish, clients):
        super().__init__(daemon=True)
        self.opener, self.publish, self.clients = opener, publish, clients
        self.commands = queue.Queue()
        self.dev = None
        self.state = {"t": "device", "connected": False, "error": "", "serial": "", "demo": False}
        self.job = None  # the acquisition in progress
        self.phase = "idle"
        self.count = 0
        self.monitor = {"threshold": 1.4, "channels": []}
        self.turn = 0
        self.freq = {}
        self.high = self.low = 0

    def set_state(self, **s):
        new = self.state | s
        if new != self.state:
            self.state = new
            self.publish(new)

    def run(self):
        idle_since = None
        while True:
            try:
                if not self.clients():
                    idle_since = idle_since or time.monotonic()
                    if self.dev and time.monotonic() - idle_since > RELEASE:
                        self.drop("")
                    self.take(0.2)
                    continue
                idle_since = None
                if not self.dev:
                    self.open()
                    if not self.dev:
                        self.take(1.0)
                        continue
                self.step()
            except SettingsError as e:
                self.end("idle")
                self.publish({"t": "error", "message": str(e)})
            except Exception as e:  # the device was unplugged, or USB failed
                print(f"device: {type(e).__name__}: {e}", file=sys.stderr)
                self.drop(f"{e}")

    def open(self):
        try:
            self.dev = self.opener()
            self.freq = {}
            self.set_state(connected=True, error="", serial=self.dev.serial, demo=self.dev.demo)
        except (Exception, SystemExit) as e:
            self.set_state(connected=False, error=str(e) or type(e).__name__)

    def drop(self, error):
        dev, self.dev = self.dev, None
        self.end("idle")
        try:
            if dev:
                dev.close()
        except Exception:
            pass
        self.set_state(connected=False, error=error)

    def take(self, timeout):
        """Handle one command, if there is one in time."""
        try:
            m = self.commands.get(timeout=timeout) if timeout else self.commands.get_nowait()
        except queue.Empty:
            return
        t = m.get("t")
        if t == "monitor":
            channels = [int(c) for c in m.get("channels", []) if 0 <= int(c) < 34][:4]
            self.monitor = {"threshold": float(m.get("threshold", 1.4)), "channels": channels}
            self.freq = {c: f for c, f in self.freq.items() if c in channels}
        elif not self.dev:
            if t == "run":
                self.publish({"t": "error", "message": "The LogicPort is not connected."})
        elif t == "run":
            self.job = {"mode": m["mode"], "settings": m["settings"], "limits": m.get("limits") or {}, "started": 0}
            self.begin()
        elif t == "halt" and self.job:
            self.dev.stop()
            self.end("idle")
        elif t == "advance" and self.job and m.get("phase") in (None, self.phase):
            self.dev.advance(self.phase)

    def begin(self):
        self.dev.start(self.job["settings"], self.job["mode"] == "immediate")
        self.job["started"] = self.job["since"] = time.monotonic()
        self.phase = "prefill"
        self.last_poll = 0

    def end(self, phase):
        self.job = None
        self.phase = phase
        self.send_status()

    def send_status(self):
        self.publish({"t": "status", "phase": self.phase, "count": self.count, "high": self.high, "low": self.low,
                      "freq": self.freq})

    last_poll = 0

    def step(self):
        self.take(0.01 if self.job else 0.05)
        if not self.dev:
            return
        now = time.monotonic()
        if self.job:
            phase = self.dev.phase()
            if phase != self.phase:
                self.phase, self.job["since"] = phase, now
            limit = self.job["limits"].get(phase)
            if limit and now - self.job["since"] > float(limit):
                self.dev.advance(phase)
            if phase == "done":
                self.finish()
                return
        if now - self.last_poll >= POLL:
            self.last_poll = now
            if not self.job and self.dev.threshold != self.monitor["threshold"]:
                self.dev.set_threshold(self.monitor["threshold"])
            self.high, self.low = self.dev.lines()
            channels = self.monitor["channels"]
            if channels:
                got = self.dev.frequency(channels[self.turn % len(channels)])
                if got:
                    self.turn += 1
                    if got[0] in channels:
                        self.freq[got[0]] = got[1]
            self.send_status()

    def finish(self):
        capture = self.dev.readout()
        self.count += 1
        self.publish({"t": "capture", "capture": capture, "count": self.count})
        if self.job["mode"] != "recurring":
            self.end("idle")
            return
        wait = self.job["started"] + MIN_INTERVAL - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        self.take(0)
        if self.job:
            self.begin()


class Server:
    def __init__(self, opener, port, save_dir):
        self.sockets = set()
        self.port = port
        self.save_dir = save_dir
        self.device = Device(opener, self.publish, lambda: len(self.sockets))

    # Called from the device's thread.
    def publish(self, message):
        text = json.dumps(message)
        self.loop.call_soon_threadsafe(self.broadcast, message["t"], text)

    def broadcast(self, kind, text):
        for q in self.sockets:
            if kind == "status" and q.qsize() > 2:
                continue  # a slow browser gets the next one
            q.put_nowait(text)

    def is_local(self, request):
        """Only pages of this server may talk to it."""
        hosts = {f"{h}:{self.port}" for h in ("localhost", "127.0.0.1")}
        origin = request.headers.get("Origin")
        return request.host in hosts and (origin is None or origin in {f"http://{h}" for h in hosts})

    @web.middleware
    async def guard(self, request, handler):
        if not self.is_local(request):
            raise web.HTTPForbidden(text="open this page as http://localhost")
        response = await handler(request)
        if not response.prepared:
            response.headers["Cache-Control"] = "no-cache"
        return response

    async def socket(self, request):
        if "Origin" not in request.headers:
            raise web.HTTPForbidden(text="no origin")
        ws = web.WebSocketResponse(heartbeat=20, max_msg_size=64 << 20)
        await ws.prepare(request)
        q = asyncio.Queue()
        q.put_nowait(json.dumps(self.device.state))
        self.sockets.add(q)

        async def sender():
            while True:
                await ws.send_str(await q.get())

        task = asyncio.create_task(sender())
        try:
            async for m in ws:
                if m.type != WSMsgType.TEXT:
                    continue
                message = json.loads(m.data)
                if message.get("t") == "save":
                    q.put_nowait(json.dumps(self.save(message)))
                else:
                    self.device.commands.put(message)
        finally:
            task.cancel()
            self.sockets.discard(q)
        return ws

    def save(self, m):
        """Store an acquisition under a new name."""
        name = re.sub(r"[^\w. -]", "_", str(m.get("name", ""))).strip(". ")[:100] or "acquisition"
        ext = {"csv": ".csv", "project": ".json"}.get(m.get("kind"), ".json")
        try:
            self.save_dir.mkdir(parents=True, exist_ok=True)
            n = 1
            while (path := self.save_dir / f"{name}-{n:04d}{ext}").exists():
                n += 1
            with open(path, "x", encoding="utf-8") as f:
                f.write(m["content"])
            return {"t": "saved", "path": str(path)}
        except OSError as e:
            return {"t": "error", "message": f"Saving failed: {e}"}

    async def index(self, request):
        return web.FileResponse(HERE / "static/index.html")

    async def export_sigrok(self, request):
        c = await request.json()
        rate = round(1 / float(c["period"]))
        if sum(c["lengths"]) > MAX_EXPORT:
            raise web.HTTPBadRequest(text=f"a sigrok session holds every sample, the limit here is {MAX_EXPORT} samples")
        if rate < 1000:
            raise web.HTTPBadRequest(text="the sample rate is below 1 kHz")
        runs = [(lo | hi << 32, n, 0) for lo, hi, n in zip(c["lo"], c["hi"], c["lengths"])]
        out = io.BytesIO()
        await asyncio.to_thread(analyzer.write_sr, out, runs, rate)
        return web.Response(body=out.getvalue(), content_type="application/octet-stream")

    def app(self):
        app = web.Application(middlewares=[self.guard], client_max_size=64 << 20)
        app.router.add_get("/", self.index)
        app.router.add_get("/ws", self.socket)
        app.router.add_post("/export.sr", self.export_sigrok)
        app.router.add_static("/", HERE / "static")

        async def start(_):
            self.loop = asyncio.get_running_loop()
            self.device.start()

        async def stop(_):
            if self.device.dev:
                self.device.dev.close()

        app.on_startup.append(start)
        app.on_cleanup.append(stop)
        return app


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--port", type=int, default=1034)
    p.add_argument("--demo", action="store_true", help="simulated signals, no device")
    p.add_argument("--no-browser", action="store_true", help="do not open a browser window")
    p.add_argument("--save-dir", type=pathlib.Path, default=pathlib.Path.home() / "LogicPort",
                   help="where 'save on acquisition' writes, default %(default)s")
    a = p.parse_args()
    server = Server(DemoAnalyzer if a.demo else analyzer.Analyzer, a.port, a.save_dir)
    url = f"http://localhost:{a.port}/"
    print(f"{url}  (Ctrl-C ends)")
    if not a.no_browser:
        threading.Timer(0.7, webbrowser.open, [url]).start()
    web.run_app(server.app(), host="127.0.0.1", port=a.port, print=None)


if __name__ == "__main__":
    main()
