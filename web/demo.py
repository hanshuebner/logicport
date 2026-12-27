"""Simulated signals in place of the LogicPort, to try the program without a device."""
import random, time

from analyzer import RATES, SettingsError

SLOTS = 2048
CLK1 = 1 << 32


def uart(data, bit):
    """Level changes of a serial line, as (time, level)."""
    t, out = 0, []
    for byte in data:
        for i, level in enumerate([0] + [byte >> k & 1 for k in range(8)] + [1]):
            out.append((t + i * bit, level))
        t += (24 if byte in b" \r" else 10.5) * bit
    return out, t


def spi(data, half):
    clk, mosi, cs, t = [(0, 0)], [], [(0, 0)], half
    for byte in data:
        for k in range(7, -1, -1):
            mosi.append((t, byte >> k & 1))
            clk += [(t + half, 1), (t + 2 * half, 0)]
            t += 2 * half
        t += 2 * half
    return clk, mosi, cs + [(t + half, 1)], t + 2 * half


def i2c(address, data, half):
    scl, sda, t = [(0, 1)], [(0, 1), (half, 0)], 2 * half  # start condition
    for byte in [address << 1] + data:
        scl.append((t, 0))
        for k in range(8, -1, -1):
            sda.append((t + half / 2, byte >> (k - 1) & 1 if k else 0))
            scl += [(t + half, 1), (t + 2 * half, 0)]
            t += 2 * half
    sda.append((t + half / 2, 0))
    scl.append((t + half, 1))
    sda.append((t + 2 * half, 1))
    return scl, sda, t + 3 * half


def scene():
    """Level changes of all wires in a repeating period: a counter with its clock, I2C, serial, SPI, and a sine."""
    period = 2e-3
    events = []

    def add(wire, changes, at):
        events.extend((at + t, wire, level) for t, level in changes)

    text, _ = uart(b"Hello LogicPort\r\n", 1 / 115200)
    add(12, text, 100e-6)
    for n in range(4):
        scl, sda, _ = i2c(0x50 + n, [n * 16, 0xA5, random.randrange(256)], 1.25e-6)
        add(10, sda, 50e-6 + n * 480e-6)
        add(11, scl, 50e-6 + n * 480e-6)
    for n in range(8):
        clk, mosi, cs, _ = spi([0x9F, n, random.randrange(256), 0xFF], 250e-9)
        add(13, cs, 20e-6 + n * 240e-6)
        add(14, clk, 20e-6 + n * 240e-6)
        add(15, mosi, 20e-6 + n * 240e-6)
    import math
    last = -1
    for n in range(500):  # 8 bit samples of a sine
        v = round(127.5 + 120 * math.sin(2 * math.pi * n / 125))
        if v != last:
            events.extend((n * 4e-6, 16 + k, v >> k & 1) for k in range(8))
        last = v
    events.sort(key=lambda e: e[0])
    return period, events


class DemoAnalyzer:
    demo = True
    serial = "demo"

    def __init__(self):
        self.period, self.events = scene()
        self.threshold = None
        self.settings = None
        self.word = 0

    def words(self, t0, dt, enabled):
        """Endless runs of (word, samples) from time t0."""
        state = 1 << 10 | 1 << 11 | 1 << 12 | 1 << 13
        base = t0 // self.period * self.period
        clock = 1e6
        n, pending = 0, None
        tick = 0

        def merged():
            nonlocal tick
            cycle = 0
            while True:
                at = base + cycle * self.period
                for t, wire, level in self.events:
                    while (c := base + tick / clock / 2) <= at + t:
                        yield c, None, tick
                        tick += 1
                    yield at + t, wire, level
                cycle += 1

        # at low sample rates the signals slow down as well, to remain visible
        dt = min(dt, 20e-6)
        for t, wire, level in merged():
            sample = int((t - t0) / dt)
            if sample > n and sample > 0:
                yield state & enabled, sample - n
                n = sample
            if wire is None:
                state = state & ~(CLK1 | 0x3FF) | (CLK1 if level & 1 else 0) | (level // 2 & 0x3FF)
            else:
                state = state & ~(1 << wire) | level << wire

    def start(self, s, immediate=False):
        state = s.get("mode") == "state"
        rate = int(s["rate"])
        if not state and rate not in RATES:
            raise SettingsError(f"no sample rate of {rate} Hz")
        rate = 1e6 if state else rate
        if not int(s.get("enabled", 0)):
            raise SettingsError("no channel is enabled")
        trig = s["trigger"]
        level = trig["B" if trig["combine"] in ("B", "A then B") else "A"]
        self.settings = dict(s, dt=1 / rate, immediate=immediate or trig["combine"] == "immediate", level=level, state=state)
        self.t0 = random.random() * self.period
        self.deadline = time.monotonic() + 0.15
        self.threshold = s.get("threshold", 1.4)
        self.forced = False
        self.capture = self.acquire()

    def acquire(self):
        s, level = self.settings, self.settings["level"]
        slots = SLOTS // 2 if s.get("compress", True) else SLOTS
        pre = slots * int(s.get("pretrigger", 50)) // 100
        runs, at, before = [], None, 0
        previous = None
        edge = int(level.get("rising", 0)), int(level.get("falling", 0))
        p = level["pattern"] if level.get("usePattern") else {"mask": 0, "value": 0}
        total, seen = 0, 0
        for word, n in self.words(self.t0, s["dt"], int(s["enabled"])):
            if not s.get("compress", True):
                n = min(n, SLOTS)
            seen += n
            if at is None and len(runs) >= pre and previous is not None:
                hit = word & int(p["mask"]) == int(p["value"]) & int(p["mask"])
                if level.get("useEdge"):
                    hit = hit and (~previous & word & edge[0] or previous & ~word & edge[1])
                elif level.get("usePattern"):
                    hit = hit and previous & int(p["mask"]) != int(p["value"]) & int(p["mask"])
                if hit or s["immediate"] or self.forced:
                    at = len(runs)
            runs.append((word, n))
            previous = word
            if at is None and len(runs) > pre:
                runs.pop(0)
            if at is not None and len(runs) >= slots:
                break
            if seen * min(s["dt"], 20e-6) > 20 * self.period or len(runs) > 5 * SLOTS:
                if at is None:
                    return None
                break
        trigger = sum(n for _, n in runs[:at])
        return {"lo": [w & 0xFFFFFFFF for w, _ in runs], "hi": [w >> 32 for w, _ in runs], "lengths": [n for _, n in runs],
                "trigger": trigger, "period": s["dt"], "state": s["state"], "enabled": str(s["enabled"]), "time": time.time()}

    def phase(self):
        left = self.deadline - time.monotonic()
        if self.capture is None:
            return "trigger"
        return "done" if left <= 0 else "postfill" if left < 0.07 else "prefill"

    def advance(self, phase=None):
        if self.capture is None:
            self.forced = True
            self.capture = self.acquire()
        self.deadline = 0

    def stop(self):
        self.settings = None

    def readout(self):
        return self.capture

    def set_threshold(self, volts):
        self.threshold = volts

    def lines(self):
        toggling = CLK1 | 0xFFFFFF
        return toggling, (1 << 34) - 1

    def frequency(self, channel):
        hz = 1e6 if channel == 32 else 0.5e6 / 2 ** channel if channel < 10 else 0
        return channel, round(hz / 10) * 10

    def close(self):
        pass
