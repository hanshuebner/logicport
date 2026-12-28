#!/usr/bin/env -S uv run --script
# /// script
# dependencies = ["playwright"]
# ///
"""Acquire in Chrome over WebUSB, from a LogicPort connected to tools/pico_counter:
D0-D9 count, CLK1 is the 10 MHz clock, D25 is quiet.
The permission, which Chrome's dialog gives otherwise, is written into a temporary profile.
usage: usb.py SERIAL INSTALLER    or image5.bin image6.bin image7.bin for the installer"""
import functools, http.server, json, os, pathlib, sys, tempfile, threading, time
from playwright.sync_api import sync_playwright

STATIC = pathlib.Path(__file__).resolve().parents[1] / "web/static"
CHROME = os.environ.get("CHROME", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
M, failed = 1023, 0


def check(name, ok, info=""):
    global failed
    failed += not ok
    print("ok  " if ok else "FAIL", name, info, flush=True)


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass


def run(pg):
    js = pg.evaluate
    pg.wait_for_selector("#device.ask:has-text('firmware')")
    pg.click("#device")
    pg.wait_for_selector("dialog input[type=file]")
    pg.set_input_files("dialog input[type=file]", sys.argv[2:])
    t = time.monotonic()
    pg.get_by_role("button", name="Load", exact=True).click()
    pg.wait_for_function("app.device.connected", timeout=15000)
    check("firmware read and device connected", True, f"{time.monotonic() - t:.1f} s")
    js("""() => { window.got = []; const f = app.capture; app.capture = function (c) { got.push(c); f.call(this, c); };
      window.acquire = async (level, more = {}, limits = {}, combine = 'A', B = {}) => { const n = got.length;
        app.send({ t: 'run', mode: combine === 'immediate' ? 'immediate' : 'single', limits, settings: { mode: 'timing', rate: 1e8, enabled: 0x1000003FF, threshold: 1.4, pretrigger: 50, compress: true, trigger: { combine, A: level, B }, ...more } });
        const t = performance.now(); while (got.length === n) { if (performance.now() - t > 9000) throw new Error('no capture, phase ' + app.status.phase); await new Promise(r => setTimeout(r, 5)); }
        while (app.busy) await new Promise(r => setTimeout(r, 5));
        const c = got.at(-1), i = c.runAt(c.trigger); return { before: c.lo[i - 1], at: c.lo[i], runs: c.runs, total: c.total, trigger: c.trigger }; };
      window.entered = v => ({ usePattern: true, pattern: { mask: 1023, value: v, when: 'entered' } }); }""")
    pg.wait_for_function("app.status.freq[32] > 0")
    f = js("app.status")
    check("hardware frequency counter", abs(f["freq"]["32"] - 1e7) < 2e4, f["freq"])
    check("line status shows toggling", f["high"] & f["low"] & 0x1000003FF == 0x1000003FF)
    for rate in (100_000_000, 200_000_000):
        t = time.monotonic()
        r = js(f"acquire(entered(512), {{ rate: {rate} }})")
        check(f"pattern at {rate // 10**6} MHz", r["at"] & M == 512 and r["before"] & M != 512, f"{r['total']} samples, {time.monotonic() - t:.1f} s")
    # one line only: at 500 MHz the trigger sees the lines of a counter change one after the other
    t = time.monotonic()
    r = js("acquire({ useEdge: true, rising: 512 }, { rate: 5e8 })")
    check("edge at 500 MHz", r["at"] & 512 and not r["before"] & 512, f"{r['total']} samples, {time.monotonic() - t:.1f} s")
    r = js("acquire(entered(100), {}, {}, 'A then B', entered(105))")
    check("A then B", r["at"] & M == 105)
    r = js("acquire({ useValue: true, prequalify: true, value: { mask: 1023, op: 'in', low: 600, high: 603 } })")
    check("value in a range", r["at"] & M == 600)
    r = js("acquire({}, { enabled: 2 ** 25 }, { prefill: .2, postfill: .3 }, 'immediate')")
    check("quiet input within the time limits", .15e8 < r["trigger"] < .35e8 and .25e8 < r["total"] - r["trigger"] < .45e8, r)
    r = js("acquire(entered(700), { mode: 'state', clock: 'CLK1', clockEdge: 'rising', clockRate: 1e7, threshold: 1.6, enabled: 1023 })")
    steps = js("(() => { const c = got.at(-1), v = []; for (let i = 0; i < c.runs; i++) for (let k = c.starts[i]; k < c.starts[i + 1]; k++) v.push(c.lo[i] & 1023); return v.every((x, i) => !i || ((x - v[i - 1]) & 1023) === 1); })()")
    check("external clock", steps and r["at"] & M == 700, r["total"])
    js("acquire(entered(1))")
    js("app.edit(p => { p.sample.threshold = 1.4; p.trigger.combine = 'A'; p.trigger.A.useEdge = true; p.trigger.A.edge[9] = 'r'; })")
    n = js("got.length"); pg.keyboard.press("r"); pg.wait_for_timeout(3000)
    n = js("got.length") - n; pg.keyboard.press("Escape"); pg.wait_for_function("!app.busy")
    check("recurring", n > 30, f"{n / 3:.0f} per second")
    pg.evaluate("app.send({ t: 'run', mode: 'single', limits: {}, settings: { rate: 123, enabled: 1, trigger: { combine: 'immediate' } } })")
    pg.wait_for_selector(".toast.error")
    check("bad settings are refused", "123" in pg.locator(".toast").inner_text())
    js("""async () => { const { keep } = await import('./firmware.js'); await keep('folder', await navigator.storage.getDirectory());
      app.edit(p => { p.save = { on: true, kind: 'csv', name: '../rare: event' }; }); }""")
    js("acquire(entered(5))"); js("acquire(entered(5))"); js("app.storing")
    files = js("(async () => { const o = []; for await (const [n, h] of (await navigator.storage.getDirectory()).entries()) o.push([n, (await (await h.getFile()).text()).slice(0, 14)]); return o.sort(); })()")
    check("acquisitions saved to a folder", [f[0] for f in files] == ["_rare_ event-0001.csv", "_rare_ event-0002.csv"] and files[0][1] == '"SamplePeriod"', files)
    pg.reload()
    pg.wait_for_function("app.device.connected", timeout=8000)
    check("connects by itself after a reload", True)


httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=STATIC))
threading.Thread(target=httpd.serve_forever, daemon=True).start()
url = f"http://localhost:{httpd.server_port}"
device = {"vendor-id": 0x0403, "product-id": 0xDC48, "serial-number": sys.argv[1], "name": "LogicPort"}
allowed = {url + ",*": {"setting": {"chosen-objects": [device]}}}
with sync_playwright() as p, tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as profile:
    prefs = pathlib.Path(profile, "Default", "Preferences")
    prefs.parent.mkdir()
    prefs.write_text(json.dumps({"profile": {"content_settings": {"exceptions": {"usb_chooser_data": allowed}}}}))
    b = p.chromium.launch_persistent_context(profile, executable_path=CHROME, headless=False, viewport={"width": 1440, "height": 900},
                                             args=[] if os.environ.get("HEADED") else ["--headless=new"])
    pg = b.pages[0]
    pg.set_default_timeout(12000)
    log = []
    pg.on("console", lambda m: log.append(m.text)); pg.on("pageerror", lambda e: log.append(str(e)))
    pg.goto(url)
    try: run(pg)
    except Exception as e:
        check("test ran to its end", False, e)
        print(pg.evaluate("JSON.stringify(app.device)"))
    log = [m for m in log if "404" not in m]
    check("nothing in the console", not log, log[:8])
    b.close()
sys.exit(bool(failed))
