#!/usr/bin/env -S uv run --script
# /// script
# dependencies = ["playwright"]
# ///
"""The page from a plain web server with ?demo, alone and in a narrow frame. SHOTS names a folder for pictures."""
import functools, http.server, os, pathlib, sys, threading
from playwright.sync_api import sync_playwright

STATIC = pathlib.Path(__file__).resolve().parents[1] / "web/static"
CHROME = os.environ.get("CHROME", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
SHOTS, failed = os.environ.get("SHOTS"), 0


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass


def check(name, ok, info=""):
    global failed
    failed += not ok
    print("ok  " if ok else "FAIL", name, info)


httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=STATIC))
threading.Thread(target=httpd.serve_forever, daemon=True).start()
url = f"http://localhost:{httpd.server_port}/"
with sync_playwright() as p:
    b = p.chromium.launch(executable_path=CHROME)
    pg = b.new_page(viewport={"width": 1440, "height": 860}, device_scale_factor=2)
    pg.set_default_timeout(8000)
    log = []
    pg.on("pageerror", lambda e: log.append(str(e)))
    pg.on("console", lambda m: log.append(m.text) if m.type == "error" and "404" not in m.text else None)
    js = pg.evaluate
    pg.goto(url + "?demo")
    pg.wait_for_function("app.real && !app.busy")
    check("starts with an acquisition", js("app.device.demo && app.cap.bit(app.cap.trigger, 13) === 0 && app.cap.bit(app.cap.trigger - 1, 13) === 1"))
    texts = js("Object.fromEntries(app.project.groups.filter(g => g.decoder).map(g => [g.name, app.interp.get(app.cap, app.project, g).list.map(a => a.text)]))")
    check("SPI, I2C and serial text decoded", "9Fh" in texts["Flash"] and any("A5" in t for t in texts["I2C"]) and texts["Console"][:4] == ["H", "e", "l", "l"], {k: v[:8] for k, v in texts.items()})
    pg.wait_for_timeout(400)
    if SHOTS: pg.screenshot(path=f"{SHOTS}/analyzer.png")
    run = """async (change) => { app.edit(new Function('p', change)); const n = app.status.count; app.run('single'); while (app.status.count === n || app.busy) await new Promise(r => setTimeout(r, 10)); const c = app.cap; return [c.lo[c.runAt(c.trigger)] & 1023, c.total, c.period]; }"""
    r = js(run, "p.trigger.A.useEdge = false; p.trigger.A.usePattern = true; for (let i = 0; i < 10; i++) p.trigger.A.pattern[i] = i === 9 ? '1' : '0'; p.sample.rate = 1e8")
    check("pattern trigger at 100 MHz", r[0] == 512, r)
    r = js(run, "p.sample.mode = 'state'")
    check("external clock", r[0] == 512, r)
    js("app.edit(p => { p.sample.mode = 'timing'; p.trigger.A.pattern[9] = '1'; p.trigger.A.pattern[24] = '1'; }), app.run('single')")
    pg.wait_for_function("app.status.phase === 'trigger'")
    pg.keyboard.press("i"); pg.wait_for_function("!app.busy")
    check("trigger now ends the wait", True)
    pg.click("#device"); names = pg.locator(".menu [role^=menuitem]").all_inner_texts()
    check("the connection menu offers USB", any("USB" in n for n in names) and not any("server" in n for n in names), names)
    pg.keyboard.press("Escape")
    pg.wait_for_timeout(500)
    check("own session", js("!!localStorage.demoSession && !localStorage.session"))
    pg.goto(url); pg.wait_for_selector("#device.ask")
    check("without ?demo it asks for the LogicPort", "Connect the LogicPort" in pg.locator("#device").inner_text())
    pg.get_by_role("menuitem", name="Acquisition").click(); pg.get_by_role("menuitem", name="Demo signals").click()
    pg.wait_for_function("app.device.demo"); pg.reload(); pg.wait_for_function("app.device.demo")
    check("demo signals chosen from the menu, also after a reload", True)
    check("no errors in the console", not log, log)
    # as wide as the text of a blog post
    n = b.new_page(viewport={"width": 710, "height": 640}, device_scale_factor=2); n.goto(url + "?demo"); n.wait_for_function("app.real && !app.busy"); n.wait_for_timeout(400)
    check("narrow window leaves room for the waveforms", n.evaluate("app.wave.width") > 400, n.evaluate("app.wave.width"))
    check("columns match their titles", n.evaluate("""() => { const x = e => [...e.children].filter(c => getComputedStyle(c).display !== 'none' && getComputedStyle(c).position !== 'absolute').map(c => Math.round(c.getBoundingClientRect().left)).join(); const t = x(document.querySelector('#corner')); return [...document.querySelectorAll('.rowline')].every(r => x(r) === t); }"""))
    if SHOTS: n.screenshot(path=f"{SHOTS}/narrow.png")
    n.set_viewport_size({"width": 1300, "height": 700}); n.wait_for_timeout(300)
    check("widening brings the columns back", n.evaluate("getComputedStyle(document.querySelector('#corner').children[1]).display !== 'none' && app.nameWidth === 150"))
    # a browser without WebUSB
    c = b.new_context(); c.add_init_script("delete Navigator.prototype.usb"); q = c.new_page(); q.goto(url)
    q.wait_for_function("app.device.error"); q.click("#device"); q.get_by_role("menuitem", name="Demo signals").click(); q.wait_for_function("app.device.demo")
    check("demo signals in a browser without WebUSB", True)
    b.close()
sys.exit(bool(failed))
