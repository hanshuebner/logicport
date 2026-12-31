#!/usr/bin/env -S uv run --script
# /// script
# dependencies = ["playwright", "aiohttp", "pyusb"]
# ///
"""Drive the web application in a browser with demo signals. CHROME names the browser's executable."""
import glob, json, os, pathlib, subprocess, sys, tempfile, time, urllib.error, urllib.request
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parents[1]
PORT, URL = 1099, "http://localhost:1099/"
SETUP = """async () => { const { defaults: d } = await import('./decoders.js'); app.edit(p => {
  const D = (n, k, s) => ({ name: n, decoder: k, settings: { ...d(k), ...s } });
  p.groups = [p.groups[0], { name: 'Counter', wires: [0,1,2,3,4,5,6,7,8,9], format: 'Decimal', style: 'Bus' },
    D('I2C', 'i2c', { sda: 10, scl: 11 }), D('Console', 'uart', { data: 12, baud: 115200, format: 'ASCII' }),
    D('Flash', 'spi', { enable: 13, clock: 14, data: 15 }), { name: 'Sine', wires: [16,17,18,19,20,21,22,23], format: 'Decimal', style: 'Analog' }];
  p.rows = [{ wire: 32 }, { group: 1, expanded: false }, { group: 2, expanded: true }, { group: 3, expanded: true }, { group: 4, expanded: true }, { group: 5, expanded: false }, { wire: 0 }];
  p.sample.rate = 1e7; }); }"""
SHOTS = os.environ.get("SHOTS")


def chrome():
    found = [os.environ.get("CHROME", ""), "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
    found += [f for f in glob.glob(os.path.expanduser("~/Library/Caches/ms-playwright/chromium_headless_shell-*/*/*")) if f.endswith("shell")]
    return next(f for f in reversed(found) if f and os.access(f, os.X_OK))


def check(name, ok, info=""):
    print("ok  " if ok else "FAIL", name, "" if ok else info)
    check.failed += not ok


check.failed = 0


def run(pg, save_dir):
    js = pg.evaluate
    errors = []
    pg.on("pageerror", lambda e: errors.append(str(e)))
    pg.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    shot = lambda n: SHOTS and pg.screenshot(path=f"{SHOTS}/{n}.png")
    pg.goto(URL)
    pg.wait_for_function("app.device.connected")
    js(SETUP)
    acquire = lambda key: (js("app.n0 = app.status.count"), pg.keyboard.press(key), pg.wait_for_function("app.status.count > app.n0 && !app.busy"))

    # trigger from the table, single acquisition
    pg.locator(".rowline", has_text="Data13").locator("button.cell").nth(1).click()
    pg.locator(".rowline", has_text="Data13").locator("button.cell").nth(1).click()
    check("edge set in the table turns the trigger on", js("[app.project.trigger.combine, app.project.trigger.A.edge[13], app.project.trigger.A.useEdge]") == ["A", "f", True])
    pg.click("#single")
    pg.wait_for_function("app.real && !app.busy")
    check("trigger position is a falling edge of D13", js("app.cap.bit(app.cap.trigger, 13) === 0 && app.cap.bit(app.cap.trigger - 1, 13) === 1"))
    flash = js("app.interp.get(app.cap, app.project, app.project.groups[4]).list.filter(a => a.start >= app.cap.trigger).slice(0, 4).map(a => a.text)")
    check("SPI decoded", flash[:1] == ["9Fh"] and flash[3:] == ["FFh"], flash)
    shot("waves")

    # scrolling and zooming
    box = pg.locator("#wave").bounding_box()
    x, y = box["x"] + 400, box["y"] + 100
    js("app.wave.setView(0, 1)")
    pg.mouse.move(x, y); pg.mouse.down(); pg.mouse.move(x + 60, y, steps=4); time.sleep(.1); pg.mouse.move(x + 60, y); pg.mouse.up()
    check("dragging scrolls", abs(js("app.view.ref") + 60) < 2, js("app.view.ref"))
    before = js(f"app.wave.toSample(460)")
    pg.mouse.wheel(0, -300)
    pg.wait_for_function("app.view.scale < 0.6")
    check("wheel zooms at the pointer", abs(js("app.wave.toSample(460)") - before) < 1.5, js("app.view"))
    pg.mouse.wheel(80, 0); time.sleep(.1)
    check("sideways wheel scrolls", js("app.wave.toSample(460)") > before + 20)
    ruler = pg.locator("#ruler").bounding_box()
    js("app.wave.setView(0, 1)")
    pg.mouse.move(ruler["x"] + 200, ruler["y"] + 8); pg.mouse.down(); pg.mouse.move(ruler["x"] + 300, ruler["y"] + 8, steps=3); pg.mouse.up()
    check("range on the time scale zooms", abs(js("app.view.scale * app.wave.width") - 100) < 2, js("app.view"))
    pg.keyboard.press("0")
    check("zoom to all data", js("app.wave.toSample(0) <= 0 && app.wave.toSample(app.wave.width) >= app.cap.total"))
    over = pg.locator("#overview").bounding_box()
    js("app.wave.setView(0, 0.5)")
    pg.mouse.click(over["x"] + over["width"] * .25, over["y"] + 10)
    check("click in the overview goes there", abs(js("(app.cap.trigger + app.view.ref) / app.cap.total") - .25) < .01)

    # cursors
    js("app.wave.setView(0, 0.2); app.edit(p => { p.cursors.A = 20; p.cursors.B = 60; p.tracks.B = 'A'; })")
    time.sleep(.1)
    row = js("(() => { app.wave.layout(); const r = app.wave.rows.find(r => r.wire === 14); return r.top + r.h / 2; })()")
    ax = js("app.wave.toX(app.cap.trigger + 20)")
    target = js("(() => { const t = app.cap.trigger, e = app.cap.edges(14).at.find(a => a > t + 40); return [e - t, app.wave.toX(e)]; })()")
    pg.mouse.move(box["x"] + ax, box["y"] + row); pg.mouse.down(); pg.mouse.move(box["x"] + target[1] + 4, box["y"] + row, steps=5); pg.mouse.up()
    check("cursor snaps to the transition of the row", js("app.project.cursors.A") == target[0], [js("app.project.cursors"), target])
    check("tracking cursor follows", js("app.project.cursors.B") == target[0] + 40, js("app.project.cursors"))
    pg.mouse.click(box["x"] + 300, box["y"] + 100, button="right")
    pg.get_by_role("menuitem", name="Place cursor C").click()
    check("cursor placed from the menu", js("Math.abs(app.wave.toX(app.cap.trigger + app.project.cursors.C) - 300) < 6"))
    pg.keyboard.press("c"); time.sleep(.35)
    check("key goes to the cursor", js("Math.abs(app.view.ref - app.project.cursors.C) < 1"))
    pg.keyboard.press("t"); time.sleep(.35)
    pg.keyboard.press("n"); time.sleep(.35)
    check("next transition", js("app.view.ref > 0 && app.wave.rows.some(r => app.wave.edgesOf(r).includes(app.cap.trigger + app.view.ref))"), js("app.view.ref"))

    # rows
    names = lambda: pg.locator(".rowline .name span").all_inner_texts()
    a, b = pg.locator(".rowline.wire .name").first.bounding_box(), pg.locator(".rowline.wire .name").last.bounding_box()
    pg.mouse.move(a["x"] + 20, a["y"] + 10); pg.mouse.down(); pg.mouse.move(a["x"] + 20, b["y"] + b["height"] - 3, steps=6); pg.mouse.up()
    check("row dragged to the end", names()[-1] == "Clock1", names())
    pg.keyboard.press("Meta+z")
    check("undo", names()[0] == "Clock1", names())
    pg.locator(".rowline.group .twist").first.click()
    check("group expands", len(names()) == 23, len(names()))
    pg.locator(".rowline.group .twist").first.click()

    # dialogs
    pg.get_by_role("menuitem", name="Setup").click(); pg.get_by_role("menuitem", name="Groups…").click()
    pg.get_by_role("button", name="New group…").click()
    pg.get_by_label("Name").fill("Nibble")
    for w in ("D3", "D2", "D1", "D0"):
        pg.locator("dialog .pickgrid button", has_text=w).first.click()
    pg.get_by_role("button", name="Sort").click()
    shot("group")
    pg.get_by_role("button", name="OK").click()
    check("group created", js("app.project.groups.at(-1).wires") == [0, 1, 2, 3], js("app.project.groups.at(-1)"))
    pg.get_by_role("menuitem", name="Setup").click(); pg.get_by_role("menuitem", name="Interpreters…").click()
    pg.get_by_role("button", name="New interpreter…").click()
    pg.get_by_label("Protocol").select_option(label="Sync serial / SPI")
    shot("interpreter")
    pg.get_by_role("button", name="OK").click()
    check("interpreter created", js("[app.project.groups.at(-1).decoder, app.project.groups.at(-1).name]") == ["spi", "SPI"], js("app.project.groups.at(-1)"))
    pg.keyboard.press("g")
    pg.get_by_label("Combination").select_option(label="Trigger on A, then B")
    pg.get_by_role("button", name="OK").click()
    check("incomplete trigger is refused", "Level B has no condition" in pg.locator("dialog .problem").inner_text())
    b_level = pg.locator("fieldset.level").nth(1)
    b_level.get_by_label("Value of").check()
    b_level.get_by_label("Group").select_option(label="Counter")
    b_level.get_by_label("Value", exact=True).fill("2000")
    pg.get_by_role("button", name="OK").click()
    check("value out of range is refused", "not a value of Counter" in pg.locator("dialog .problem").inner_text(), pg.locator("dialog .problem").inner_text())
    b_level.get_by_label("Value", exact=True).fill("3Fh")
    shot("trigger")
    pg.get_by_role("button", name="OK").click()
    check("trigger text", js("app.triggerText()") == "Data13↓ then Counter = 3Fh", js("app.triggerText()"))
    pg.keyboard.press("m"); shot("mode"); pg.get_by_role("button", name="OK").click()
    js("app.edit(p => { p.trigger.combine = 'A'; })")
    for item, title in (("Signal names and logic sense…", "Signal names"), ("Measurements…", "Measurements")):
        pg.get_by_role("menuitem", name="Setup").click(); pg.get_by_role("menuitem", name=item).click()
        check(f"dialog {title}", title in pg.locator("dialog h2").inner_text())
        shot(title.split()[0]); pg.get_by_role("button", name="OK").click()

    # context menus: the page's own, never the browser's
    js("window.native = 0; window.addEventListener('contextmenu', e => { native += !e.defaultPrevented; })")
    labels = lambda: pg.locator(".menu").first.locator("button span").all_inner_texts() if pg.locator(".menu").count() else []
    js("app.edit(p => { p.rows = p.rows.slice(0, 2); })")
    area = pg.locator("#scroller").bounding_box()
    low = area["y"] + area["height"] - 30
    pg.mouse.click(area["x"] + 100, low, button="right")
    check("menu below the signals", labels() == ["Add rows…", "New group…", "New interpreter"], labels())
    pg.get_by_role("menuitem", name="Add rows…").click()
    check("rows can be added there", "Add rows" in pg.locator("dialog h2").inner_text())
    pg.locator("dialog h2").click(button="right")
    pg.keyboard.press("Escape")
    pg.locator(".rowline .name").first.click(button="right")
    check("menu of a signal", "Remove from display" in labels() and labels().count("Add rows…") == 1, labels())
    pg.keyboard.press("Escape")
    pg.mouse.click(area["x"] + area["width"] - 200, low, button="right")
    check("menu below the waveforms", "Place cursor A" in labels() and "Add rows…" in labels(), labels())
    pg.keyboard.press("Escape")
    for place in ("#title", "#threshold", "#status", "#corner", "#overview"):
        pg.locator(place).click(button="right")
        check(f"no menu at {place}", not labels(), labels())
    check("the browser's menu stays away", js("native") == 0, js("native"))
    js("app.step(app.undo, app.redo)")

    # connector pinout: positions looking into the connector, notch up
    pg.click("#pinout")
    pins = js("""[...document.querySelectorAll('dialog .pin')].map(e => { const r = e.getBoundingClientRect(); return [+e.textContent, r.x, r.y, e.title.split(': ')[1]]; })""")
    rows = [[p[0] for p in sorted(pins, key=lambda p: p[1]) if p[0] % 2 == odd] for odd in (1, 0)]
    check("pinout positions", rows == [list(range(39, 0, -2)), list(range(40, 0, -2))] and pins[0][2] < pins[1][2], rows)
    expected = []
    for ten, last in enumerate(("GND, no lead", "CLK1", "GND, no lead", "CLK2")):
        expected += [f"D{ten * 8 + k}" for k in range(8)] + ["GND", last]
    check("pinout names", [p[3] for p in sorted(pins)] == expected, pins)
    shot("pinout"); pg.get_by_role("button", name="Close").last.click()
    pg.keyboard.press("h")
    check("H opens the pinout", "Connector pinout" in pg.locator("dialog h2").inner_text())
    pg.keyboard.press("Escape")

    # state list
    pg.click("[data-tab=states]")
    centre = lambda: js("document.querySelector('#states tr.centre').dataset.at * 1 - app.cap.trigger")
    at = centre()
    check("state list shows the reference position", abs(at - js("app.view.ref")) < 30, at)
    pg.mouse.move(700, 500); pg.mouse.wheel(0, 220); time.sleep(.2)
    check("state list scrolls the reference", centre() > at)
    shot("states")
    pg.click("[data-tab=waves]")

    # acquisitions
    js("app.wave.setView(0)")
    pg.keyboard.press("r")
    pg.wait_for_function("app.status.count >= 4", timeout=8000)
    pg.keyboard.press("Escape")
    pg.wait_for_function("!app.busy")
    check("recurring acquisition stops", True)
    js("app.edit(p => { p.trigger.A.edge[13] = ''; p.trigger.A.edge[25] = 'r'; p.save = { on: true, kind: 'csv', name: '../rare event' }; })")
    pg.keyboard.press("Space")
    pg.wait_for_function("app.status.phase === 'trigger'")
    shot("waiting")
    n = js("app.status.count")
    pg.keyboard.press("i")
    pg.wait_for_function(f"app.status.count > {n} && !app.busy")
    check("a trigger that never comes can be forced", True)
    for _ in range(20):
        saved = list(save_dir.rglob("*.csv"))
        if saved: break
        time.sleep(.1)
    check("acquisition saved inside of the folder", len(saved) == 1 and saved[0].parent == save_dir and saved[0].read_text().startswith('"SamplePeriod"'), saved)
    js("app.edit(p => { p.save.on = false; p.trigger.combine = 'immediate'; })")

    # export, save, open
    def exported(kind):
        pg.keyboard.press("Meta+e"); pg.get_by_label("Format").select_option(index=kind)
        with pg.expect_download() as d:
            pg.get_by_role("button", name="Export").click()
        return pathlib.Path(d.value.path())
    csv = exported(0).read_text().splitlines()
    check("CSV export", csv[2].startswith('"SampleNumber","Clock1","Counter"') and len(csv) > 500, csv[:3])
    sr = exported(1)
    import zipfile
    z = zipfile.ZipFile(sr)
    check("sigrok export", z.getinfo("logic-1-1").file_size == 5 * js("app.cap.total"))
    check("picture export", exported(2).read_bytes()[1:4] == b"PNG")
    with pg.expect_download() as d:
        pg.keyboard.press("Meta+s")
    saved, total, rows = pathlib.Path(d.value.path()), js("app.cap.total"), names()
    js("app.newProject()")
    check("new project", names()[0] == "Clock1" and not js("app.real"))
    pg.set_input_files("#file", {"name": "back.logicport.json", "mimeType": "application/json", "buffer": saved.read_bytes()})
    pg.wait_for_function("app.real")
    check("project opened again", js("app.cap.total") == total and names() == rows and js("app.project.name") == "back")
    pg.set_input_files("#file", {"name": "bad.json", "mimeType": "application/json", "buffer": b"{}"})
    pg.wait_for_selector(".toast.error")
    check("other files are refused", js("app.cap.total") == total)
    pg.reload(); pg.wait_for_function("app.device.connected")
    check("session comes back after a reload", js("app.cap.total") == total and names() == rows)
    lpf = os.environ.get("LPF")
    if lpf:
        pg.set_input_files("#file", lpf); pg.wait_for_function("app.project.name !== 'back'"); time.sleep(.2); shot("lpf")
        check("vendor project opened", js("app.real && app.project.rows.length > 0"))
    for s in ("light", "probe"):
        js(f"app.setScheme('{s}')"); time.sleep(.1); shot(s)
    check("no errors in the console", not errors, errors)


def main():
    with tempfile.TemporaryDirectory() as tmp:
        save_dir = pathlib.Path(tmp).resolve() / "saved"
        server = subprocess.Popen(["node", ROOT / "cli/logicport.js", "serve", "--demo", "--no-browser", "--port", str(PORT), "--save-dir", save_dir], stderr=subprocess.PIPE, text=True)
        try:
            for _ in range(60):
                try: urllib.request.urlopen(URL).read(); break
                except OSError: time.sleep(.2)
            for name, headers in (("foreign origin", {"Origin": "http://evil.example"}), ("foreign host", {"Host": "evil.example:1099"})):
                try: urllib.request.urlopen(urllib.request.Request(URL, headers=headers)); code = 200
                except urllib.error.HTTPError as e: code = e.code
                check(f"{name} is refused", code == 403, code)
            with sync_playwright() as p:
                b = p.chromium.launch(executable_path=chrome())
                pg = b.new_page(viewport={"width": 1440, "height": 900})
                pg.set_default_timeout(6000)
                try: run(pg, save_dir)
                except Exception as e:
                    check("test ran to its end", False, e)
                    if SHOTS: pg.screenshot(path=f"{SHOTS}/failure.png")
                b.close()
        finally:
            server.terminate()
            err = server.communicate(timeout=8)[1]
            check("no errors in the server", "Traceback" not in err, err[-1500:])
    sys.exit(bool(check.failed))


main()
