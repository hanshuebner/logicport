"""The LogicPort with all of its acquisition settings, for the web server."""
import pathlib, sys, time

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from logicport import CONF_DONE, LogicPort, write_sr  # noqa: E402

ALL = (1 << 34) - 1
STATE_IMAGES = {-1: 1, 0: 5, 1: 0}  # sample point before, at and after the clock edge
RATES = {}
for _code, _top in ((0x01, 200_000_000), (0x11, 100_000_000), (0x21, 10_000_000), (0x31, 1_000_000),
                    (0x41, 100_000), (0x51, 10_000), (0x61, 1_000)):
    RATES[_top] = (_code, 0)
    if _code not in (0x01, 0x61):
        RATES[_top // 2] = (_code, 0x11)
        RATES[_top // 5] = (_code, 0x44)
RATES[500_000_000] = (0, 0)

LEVELS = {"immediate": 0, "A": 1, "B": 2, "A or B": 3, "A and B": 4, "A then B": 5}
MAX_COUNT = 1 << 20


def b(value, size):
    return value.to_bytes(size, "little")


class SettingsError(ValueError):
    pass


def level_registers(t, rate):
    """Register values for one trigger level, in the order of writing."""
    pattern = t.get("pattern") if t.get("usePattern") else None
    value = t.get("value") if t.get("useValue") else None
    duration = t.get("duration") if t.get("useDuration") else None
    edge = bool(t.get("useEdge"))
    regs, terms, mode = [], 0, 0
    if value:
        mask, low, high, op = int(value["mask"]), int(value["low"]), int(value["high"]), value["op"]
        limit = mask
        low, high = {"=": (low, low), "!=": (low, low), ">": (low + 1, 0), "<": (0, low - 1),
                     "in": (low, high), "not in": (low, high)}[op]
        if low > high and op in ("in", "not in"):
            raise SettingsError("the lower value of a range is above the upper one")
        if not (0 <= low <= limit and 0 <= high <= limit):
            raise SettingsError("a trigger value can never be true for its group")
        terms |= {"=": 0x0C, "in": 0x0C, "!=": 0x10, "not in": 0x10, ">": 0x04, "<": 0x08}[op]
        regs += [(0x12, b"\1"), (0x1A, b(mask, 5)), (0x1F, b(low, 5)), (0x24, b(high, 5))]
    mask, bits = 0, 0
    if pattern:
        mask, bits = int(pattern["mask"]) & ALL, int(pattern["value"]) & ALL
        when = pattern.get("when", "true")
        terms |= {"true": 1, "false": 2}.get(when, 0)
        mode = {"true": 0, "false": 0, "entered": 1, "exited": 2}[when]
        if edge and mode:
            raise SettingsError("a pattern entered or exited cannot be combined with an edge")
    rising = int(t.get("rising", 0)) & ALL if edge else 0
    falling = int(t.get("falling", 0)) & ALL if edge else 0
    if edge:
        if not rising | falling:
            raise SettingsError("the edge term is on, but no edge is selected")
        mode = 3
    if not edge and not terms and not mode:
        # a level without terms is always satisfied: any value of a pattern without channels
        terms = 1
    count = int(t.get("count", 1))
    low, high, reset, kind = 0, count - 1, int(t.get("consecutive", False)), 1
    if not 1 <= count <= MAX_COUNT:
        raise SettingsError(f"a trigger count is between 1 and {MAX_COUNT}")
    if duration:
        samples = lambda key: max(1, round(float(duration[key]) * (rate if duration.get("unit", "s") == "s" else 1)))
        first, op = samples("low"), duration["op"]
        second = samples("high") if op == "in" else first
        low, high, kind = {"=": (first - 1, first, 3), ">": (first, 0, 2), "<": (0, first - 1, 3),
                           "in": (first - 1, second, 3)}[op]
        reset = 1
        if not (0 <= low < MAX_COUNT and 0 <= high < MAX_COUNT):
            raise SettingsError("a trigger duration is longer than 1048575 samples")
    return regs + [
        (0x00, b(mask, 5)), (0x05, b(bits & mask, 5)), (0x29, b(rising, 5)), (0x2E, b(falling, 5)),
        (0x18, bytes([reset])), (0x19, bytes([int(bool(t.get("prequalify")))])),
        (0x0E, b(low, 4)), (0x0A, b(high, 4)), (0x14, bytes([terms])), (0x16, bytes([mode])), (0x17, bytes([kind]))]


IDLE_LEVEL = [(0x18, b"\0"), (0x19, b"\0"), (0x0E, bytes(4)), (0x0A, bytes(4)), (0x14, b"\0"), (0x16, b"\0"), (0x17, b"\0")]


FPGA_START = 0.4  # seconds from an upload to the first sample
THRESHOLD_SETTLE = 0.25


class Analyzer:
    demo = False

    def __init__(self, firmware=ROOT / "firmware"):
        self.firmware = pathlib.Path(firmware)
        self.lp = LogicPort()
        self.serial = self.lp.dev.serial_number
        self.image = None
        try:
            self.lp.start(1)
            self.image = self.ident()
        except Exception:
            pass
        if self.image is None:
            self.load(7)
        self.settings = None
        self.threshold = None
        self.counter = None

    def ident(self):
        self.lp.select(0x0010)
        return self.lp.read(0x0F, 1)[0] & 7

    def load(self, image):
        if self.image == image:
            return
        path = self.firmware / f"image{image}.bin"
        self.image = None
        if not self.lp.configure(path.read_bytes())["done"] & CONF_DONE:
            raise IOError("the FPGA did not accept its firmware")
        self.lp.start()
        self.threshold = None
        time.sleep(FPGA_START)
        self.image = self.ident()
        if self.image != image:
            raise IOError(f"the FPGA reports image {self.image} after loading image {image}")

    def bank(self, bank, regs):
        self.lp.select(bank)
        for addr, data in regs:
            self.lp.write(addr, *data)

    def set_threshold(self, volts):
        if not -6 <= volts <= 6:
            raise SettingsError("the threshold is between -6 and 6 V")
        if volts != self.threshold:
            self.bank(0x0010, [(0x08, b(round(482 + 70 * volts), 2))])
            self.threshold = volts
            time.sleep(THRESHOLD_SETTLE)

    def start(self, s, immediate=False):
        """Program all registers and start an acquisition."""
        state = s.get("mode") == "state"
        rate = int(s["rate"])
        if not state and rate not in RATES:
            raise SettingsError(f"no sample rate of {rate} Hz")
        fast = not state and rate == 500_000_000
        self.load(STATE_IMAGES[int(s.get("clockDelay", 0))] if state else 6 if fast else 7)
        combine = "immediate" if immediate else s["trigger"]["combine"]
        time_base = float(s.get("clockRate", 1e6)) if state else rate
        a = level_registers(s["trigger"]["A"], time_base) if combine not in ("immediate", "B") else IDLE_LEVEL
        z = level_registers(s["trigger"]["B"], time_base) if combine not in ("immediate", "A") else IDLE_LEVEL
        slots, total, extra = (1024, 1026, 20) if fast else (2048, 2048, 16)
        pre = min(total - 1, slots * int(s.get("pretrigger", 50)) // 100 + extra)
        compress = bool(s.get("compress", True)) and not fast
        clock = 0x14
        if state:
            clock = 0x02 if s.get("clock") == "CLK2" else 0x04
            clock |= int(s.get("clockEdge") == "falling")
            q = s.get("qualifier", "off")
            clock |= {"off": 0x10, "high": 0, "low": 0x08}[q]
        enabled = int(s.get("enabled", ALL)) & ALL if compress else ALL
        if not enabled:
            raise SettingsError("no channel is enabled")
        if not state:
            self.bank(0x2000, [(0, bytes([RATES[rate][0]])), (1, bytes([RATES[rate][1]]))])
        self.bank(0x0100, [(0, bytes([clock])), (2, b"\0"), (3, b(enabled, 5)), (8, b(int(s.get("inverted", 0)) & ALL, 5)),
                           (2, bytes([int(compress)])), (1, b"\0")])
        self.bank(0x0010, [(3, b"\0"), (2, b"\1")])
        self.bank(0x0020, a)
        self.bank(0x0040, z)
        self.set_threshold(float(s.get("threshold", 1.4)))
        self.bank(0x0010, [(0x0D, bytes([LEVELS[combine]])), (4, b(pre, 2)), (6, b(total - pre, 2)), (3, b"\1"), (2, b"\1")])
        self.short = self.wrapped = False
        self.settings = dict(s, fast=fast, enabled=enabled, compressed=compress, state=state,
                             period=1 / time_base, triggered=combine != "immediate")

    def phase(self):
        """The current phase: prefill, trigger, postfill or done."""
        self.lp.select(0x0010)
        status = self.lp.read(0, 1)[0]
        if self.short and self.settings["compressed"]:  # has the memory been filled since the start?
            written = self.written()
            self.wrapped |= written < self.last_written or written > 2048
            self.last_written = written
        return "done" if status & 1 else "postfill" if status & 0x20 else "trigger" if status & 0x10 else "prefill"

    def written(self):
        """Memory slots written since the start, modulo 4096."""
        return (2048 - int.from_bytes(self.lp.read(0x0A, 2), "little")) & 0xFFF

    def advance(self, phase=None):
        """End the current phase early, or only the given one."""
        now = self.phase()
        if now == "done" or phase not in (None, now):
            return
        if now == "prefill":
            self.short, self.wrapped, self.last_written = True, False, self.written()
        self.lp.write({"prefill": 0x0A, "trigger": 0x0C, "postfill": 0x0B}[now], 1)

    def stop(self):
        self.bank(0x0010, [(3, b"\0"), (2, b"\1")])

    def readout(self):
        s = self.settings
        valid = None
        if self.short and self.settings["compressed"] and self.phase() and not self.wrapped:
            valid = max(1, self.last_written - 1)
        self.lp.select(0x0200)
        oldest = int.from_bytes(self.lp.read(0, 2), "little") + 1
        runs = self.lp.readout_fast(oldest & 0x3FF) if s["fast"] else self.lp.readout_packed(oldest & 0x7FF)
        self.stop()
        if valid is not None:  # older slots hold the previous acquisition
            runs = runs[-2 * valid:] if s["fast"] else runs[keep(runs, valid):]
        flagged = pos = 0
        for word, length, after in runs:
            if after:
                flagged = pos
                break
            pos += length
        else:
            flagged = pos
        trigger = max(0, flagged - (24 if s["fast"] else 7))
        if s["fast"] and s["triggered"]:
            trigger = locate(runs, trigger, s["trigger"])
        return {"lo": [w & 0xFFFFFFFF for w, _, _ in runs], "hi": [w >> 32 for w, _, _ in runs],
                "lengths": [n for _, n, _ in runs], "trigger": trigger, "period": s["period"], "state": s["state"],
                "enabled": str(s["enabled"]), "time": time.time()}

    def lines(self):
        """Channels seen high and seen low since the last call."""
        self.lp.select(0x0010)
        d = self.lp.read(1, 9)
        c = d[8]
        high = int.from_bytes(d[0:4], "little") | (c >> 2 & 3) << 32
        low = int.from_bytes(d[4:8], "little") | (c & 3) << 32
        return high, low

    def frequency(self, channel):
        """Select a channel for the counter; returns (channel, Hz) of the one before, once it is measured."""
        self.lp.select(0x4000)
        if self.lp.read(0, 1)[0] and self.counter is not None:
            return None
        self.lp.write(0, channel)
        hz = int.from_bytes(self.lp.read(1, 4), "little") * 10
        done, self.counter = self.counter, channel
        return None if done is None else (done, hz)

    def close(self):
        try:
            self.stop()
        finally:
            import usb.util
            usb.util.dispose_resources(self.lp.dev)


def keep(runs, slots):
    """Index of the oldest run within the given number of newest slots; a repeated sample takes two."""
    i = len(runs)
    while i and slots >= (2 if runs[i - 1][1] > 1 else 1):
        slots -= 2 if runs[i - 1][1] > 1 else 1
        i -= 1
    return min(i, len(runs) - 1)


def locate(runs, nominal, trigger):
    """At 500 MHz the flag is off by up to 3 samples: look for the condition close to it."""
    words = [w for w, _, _ in runs]

    def becomes_true(t, i):
        before, now = words[i - 1], words[i]
        if t.get("useValue") or t.get("useDuration") or int(t.get("count", 1)) > 1:
            return False
        p = t["pattern"] if t.get("usePattern") else {"mask": 0, "value": 0}
        mask, value = int(p["mask"]), int(p["value"]) & int(p["mask"])
        now_true, was_true = now & mask == value, before & mask == value
        if p.get("when") in ("false", "exited"):
            now_true, was_true = not now_true, not was_true
        if t.get("useEdge"):
            return now_true and bool(~before & now & int(t.get("rising", 0)) | before & ~now & int(t.get("falling", 0)))
        return now_true and not was_true

    use = {"A": "A", "B": "B", "A or B": "AB", "A and B": "AB", "A then B": "B"}[trigger["combine"]]
    for d in range(4):
        for i in {nominal - d, nominal + d}:
            if 0 < i < len(words) and any(becomes_true(trigger[k], i) for k in use):
                return i
    return nominal
