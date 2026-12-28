#!/usr/bin/env -S uv run --script
# /// script
# dependencies = ["aiohttp", "pyusb"]
# ///
"""Acquire through the web server from a LogicPort connected to tools/pico_counter:
D0-D9 count, CLK1 is the 10 MHz clock, D25 is quiet."""
import asyncio, json, pathlib, subprocess, sys, time
import aiohttp

ROOT = pathlib.Path(__file__).resolve().parents[2]
PORT, M = 1098, 1023
failed = 0


def check(name, ok, info=""):
    global failed
    failed += not ok
    print("ok  " if ok else "FAIL", name, info)


async def main():
    async with aiohttp.ClientSession() as http:
        for _ in range(60):
            try: ws = await http.ws_connect(f"http://localhost:{PORT}/ws", headers={"Origin": f"http://localhost:{PORT}"}); break
            except aiohttp.ClientError: await asyncio.sleep(.2)
        last = {}

        async def until(kind, test=lambda m: True, timeout=8):
            end = time.monotonic() + timeout
            while True:
                m = json.loads((await ws.receive(max(.01, end - time.monotonic()))).data)
                last[m["t"]] = m
                if m["t"] == "error" and kind != "error": raise RuntimeError(m["message"])
                if m["t"] == kind and test(m): return m

        async def run(level=None, combine="A", mode="single", limits=None, b=None, **s):
            base = {"mode": "timing", "rate": 100_000_000, "enabled": 0x1000003FF, "inverted": 0, "threshold": 1.4, "pretrigger": 50, "compress": True,
                    "trigger": {"combine": combine, "A": level or {}, "B": b or {}}}
            await ws.send_json({"t": "run", "mode": mode, "settings": base | s, "limits": limits or {}})
            return (await until("capture"))["capture"]

        def around(c):
            t = 0
            for i, n in enumerate(c["lengths"]):
                if t + n > c["trigger"]: return c["lo"][i - 1], c["lo"][i]
                t += n

        await until("device", lambda m: m["connected"])
        await ws.send_json({"t": "monitor", "threshold": 1.4, "channels": [32, 0]})
        m = await until("status", lambda m: len(m["freq"]) == 2)
        check("hardware frequency counter", abs(m["freq"]["32"] - 1e7) < 2e4 and abs(m["freq"]["0"] - 5e6) < 1e4, m["freq"])
        check("line status shows toggling", m["high"] & m["low"] & 0x1000003FF == 0x1000003FF)
        entered = lambda v: {"usePattern": True, "pattern": {"mask": M, "value": v, "when": "entered"}}
        for rate in (100_000_000, 200_000_000):
            a, b = around(await run(entered(512), rate=rate))
            check(f"pattern at {rate // 10**6} MHz", b & M == 512 and a & M != 512, (a & M, b & M))
        # one line only: at 500 MHz the trigger sees the lines of a counter change one after the other
        a, b = around(await run({"useEdge": True, "rising": 512}, rate=500_000_000))
        check("edge at 500 MHz", b & 512 and not a & 512, (a & M, b & M))
        a, b = around(await run(entered(100), "A then B", b=entered(105)))
        check("A then B", b & M == 105, (a & M, b & M))
        a, b = around(await run({"useValue": True, "prequalify": True, "value": {"mask": M, "op": "in", "low": 600, "high": 603}}))
        check("value in a range", b & M == 600, (a & M, b & M))
        c = await run({"useEdge": True, "rising": 512}, limits={"prefill": .2, "postfill": .2}, rate=1_000_000, enabled=1 << 9)
        check("slow capture within the time limits", len(c["lengths"]) > 1, sum(c["lengths"]))
        c = await run({}, "immediate", limits={"prefill": .2, "postfill": .3}, enabled=1 << 25)
        n = sum(c["lengths"])
        check("quiet input", .15e8 < c["trigger"] < .35e8 and .25e8 < n - c["trigger"] < .45e8, (c["trigger"], n))
        t, count = time.monotonic(), 0
        await run({"useEdge": True, "rising": 512}, mode="recurring")
        while time.monotonic() - t < 2: await until("capture"); count += 1
        await ws.send_json({"t": "halt"}); await until("status", lambda m: m["phase"] == "idle")
        check("recurring", count > 10, f"{count / 2:.0f} per second")
        await ws.send_json({"t": "run", "mode": "single", "settings": {"rate": 100_000_000, "enabled": 512, "trigger": {"combine": "A", "A": {"useEdge": True, "rising": 1 << 31}, "B": {}}}, "limits": {"prefill": .1, "postfill": .1}})
        await until("status", lambda m: m["phase"] == "trigger")
        await ws.send_json({"t": "advance", "phase": "trigger"})
        await until("capture")
        check("trigger forced while waiting", True)
        await until("status", lambda m: m["phase"] == "idle")
        s = {"mode": "state", "clock": "CLK1", "clockEdge": "rising", "clockDelay": 0, "clockRate": 1e7, "rate": 0, "enabled": M, "threshold": 1.4, "trigger": {"combine": "A", "A": entered(700), "B": {}}}
        await ws.send_json({"t": "run", "mode": "single", "settings": s, "limits": {}})
        c = (await until("capture"))["capture"]
        v = [x & M for x, n in zip(c["lo"], c["lengths"]) for _ in range(n)]
        check("external clock", all((q - p) & M == 1 for p, q in zip(v, v[1:])) and v[c["trigger"]] == 700, len(v))
        await ws.send_json({"t": "run", "mode": "single", "settings": {"rate": 123, "enabled": 1, "trigger": {"combine": "immediate"}}, "limits": {}})
        m = await until("error")
        check("bad settings are refused", "123" in m["message"], m["message"])
        await ws.close()
    await asyncio.sleep(3.6)


server = subprocess.Popen([ROOT / "web/server.py", "--no-browser", "--port", str(PORT)], stderr=subprocess.PIPE, text=True)
try:
    asyncio.run(main())
    p = subprocess.run([ROOT / "tools/sigrok-cli", "-d", "intronix-logicport", "-c", "samplerate=100m", "--samples", "100", "-O", "bits"], capture_output=True, text=True)
    check("device is free for sigrok once the browser is gone", p.returncode == 0 and "D0" in p.stdout, p.stderr[-200:])
except Exception as e:
    check("test ran to its end", False, repr(e))
finally:
    server.terminate()
    err = server.communicate(timeout=8)[1]
    check("no errors in the server", "Traceback" not in err and "device:" not in err, err[-800:])
sys.exit(bool(failed))
