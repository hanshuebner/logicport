#!/usr/bin/env -S uv run --script
# /// script
# dependencies = ["pyusb"]
# ///
"""Talk to an Intronix LogicPort LA1034 (FT245BL + Cyclone EP1C4)."""
import argparse, pathlib, sys, time, zipfile
import usb.backend.libusb1, usb.core, usb.util

VID, PID = 0x0403, 0xDC48
EP_IN, EP_OUT = 0x81, 0x02
RESET, SET_BAUD, SET_LATENCY, SET_BITMODE, READ_PINS, READ_EEPROM = 0, 3, 9, 0x0B, 0x0C, 0x90
D0, DCLK, NCONFIG, NSTATUS, CONF_DONE = 1, 2, 4, 8, 16


class LogicPort:
    def __init__(self):
        be = None
        for p in ("/opt/homebrew/lib/libusb-1.0.dylib", "/usr/local/lib/libusb-1.0.dylib"):
            if pathlib.Path(p).exists():
                be = usb.backend.libusb1.get_backend(find_library=lambda _, p=p: p)
                break
        self.dev = usb.core.find(idVendor=VID, idProduct=PID, backend=be)
        if self.dev is None:
            sys.exit("no LogicPort found")
        usb.util.claim_interface(self.dev, 0)
        self.seq = None

    # FTDI layer
    def ctl(self, req, value=0, index=0):
        self.dev.ctrl_transfer(0x40, req, value, index, None, 1000)

    def ctl_in(self, req, n, value=0, index=0):
        return bytes(self.dev.ctrl_transfer(0xC0, req, value, index, n, 1000))

    def pins(self):
        return self.ctl_in(READ_PINS, 1)[0]

    def eeprom(self):
        return b"".join(self.ctl_in(READ_EEPROM, 2, 0, i) for i in range(64))

    def purge(self):
        self.ctl(RESET, 1)
        self.ctl(RESET, 2)

    def out(self, data):
        n = self.dev.write(EP_OUT, data, 3000)
        if n != len(data):
            raise IOError(f"short write {n}/{len(data)}")

    def raw_in(self, timeout=0.5, want=None):
        """Read payload bytes, dropping the two status bytes that start each 64-byte packet."""
        end, r = time.monotonic() + timeout, b""
        while time.monotonic() < end and (want is None or len(r) < want):
            p = bytes(self.dev.read(EP_IN, 4096, 1000))
            r += b"".join(p[i + 2:i + 64] for i in range(0, len(p), 64))
        return r


    # FPGA configuration (Cyclone passive serial, bit-banged)
    def configure(self, image):
        """Load a packed image; returns the pin states seen after each stage."""
        seen = {}
        try:  # a running FPGA accepts a new configuration after this write
            self.start(1)
            self.write(0, 0)
        except IOError:
            pass
        self.ctl(RESET, 0)
        self.purge()
        self.ctl(SET_LATENCY, 2)
        self.ctl(SET_BAUD, 0x4006)  # 460800 baud, as the vendor software
        self.ctl(SET_BITMODE, 0x0100 | D0 | DCLK | NCONFIG)
        try:
            self.out(b"\0")
            time.sleep(0.02)
            seen["reset"] = self.pins()
            if seen["reset"] & (NSTATUS | CONF_DONE):
                raise IOError(f"FPGA does not enter reset, pins {seen['reset']:02x}")
            self.out(bytes([NCONFIG]))
            time.sleep(0.02)
            seen["ready"] = self.pins()
            if seen["ready"] & (NSTATUS | CONF_DONE) != NSTATUS:
                raise IOError(f"FPGA is not ready for data, pins {seen['ready']:02x}")
            table = [bytes(b for i in range(8) for b in (NCONFIG | x >> i & 1, NCONFIG | DCLK | x >> i & 1))
                     for x in range(256)]
            clocks = b"".join(table[x] for x in image)
            for i in range(0, len(clocks), 10000):
                self.out(clocks[i:i + 10000])
                if not self.pins() & NSTATUS:
                    raise IOError(f"FPGA reports a configuration error near clock {i // 2}")
            time.sleep(0.05)
            seen["done"] = self.pins()
        finally:
            self.ctl(SET_BITMODE, 0)
            self.purge()
        seen["fifo"] = self.pins()
        return seen


    # register layer
    def start(self, attempts=5):
        """Flush the command parser of a configured FPGA and enable it."""
        self.ctl(SET_BITMODE, 0)
        self.ctl(SET_LATENCY, 2)
        self.purge()
        for attempt in range(attempts):
            for _ in range(2):
                self.out(bytes(10000))
            self.out(b"\1")
            self.raw_in(0.05)
            self.seq = None
            try:
                self.select(0x0010)
                self.attempts = attempt + 1
                return
            except IOError:
                pass
        raise IOError("no answer from the FPGA; is it configured?")

    def reply(self, op, n):
        r = self.raw_in(1.0, 3 + n)
        if len(r) != 3 + n or r[0] != op:
            raise IOError(f"bad reply to {op:02x}: {len(r)} bytes, {r[:16].hex(' ')}")
        seq = r[1] << 8 | r[2]
        if self.seq is not None and seq != (self.seq + 1) & 0xFFFF:
            raise IOError(f"sequence {seq:04x} after {self.seq:04x}")
        self.seq = seq
        return r[3:]

    def select(self, bank):
        self.out(bytes([0xC3, bank & 255, bank >> 8, 0, 0]))
        self.reply(0xC3, 0)

    def write(self, addr, *data):
        n = len(data) - 1
        self.out(bytes([0xC1, addr & 255, addr >> 8, n & 255, n >> 8, *data]))
        self.reply(0xC1, 0)

    def read(self, addr, n):
        self.out(bytes([0xC2, addr & 255, addr >> 8, (n - 1) & 255, (n - 1) >> 8]))
        return self.reply(0xC2, n)

    def init(self):
        """The vendor software's start-up sequence."""
        self.start()
        self.select(0x0010)
        ident = self.read(0x0F, 1)[0]
        self.select(0x2000)
        self.write(0, 0x21)
        self.write(1, 0)
        self.select(0x0100)
        self.write(0, 0x14)
        self.write(2, 0)
        self.write(3, 0xFF, 0xFF, 0xFF, 0xFF, 3)
        self.write(8, 0, 0, 0, 0, 0)
        self.write(2, 1)
        self.write(1, 0)
        self.select(0x0010)
        self.write(3, 0)
        self.write(2, 1)
        for bank, r16, r17 in ((0x20, 3, 1), (0x40, 0, 0)):
            self.select(bank)
            if bank == 0x20:
                self.write(0x00, 0, 0, 0, 0, 0)
                self.write(0x05, 0, 0, 0, 0, 0)
                self.write(0x29, 1, 0, 0, 0, 0)
                self.write(0x2E, 0, 0, 0, 0, 0)
            self.write(0x18, 0)
            self.write(0x19, 0)
            self.write(0x0E, 0, 0, 0, 0)
            self.write(0x0A, 0, 0, 0, 0)
            self.write(0x14, 0)
            self.write(0x16, r16)
            self.write(0x17, r17)
        self.select(0x0010)
        self.write(0x0D, 1)
        self.write(0x08, 0xAE, 0x02)
        self.write(0x04, 0x08, 0x04)
        self.write(0x06, 0xF8, 0x03)
        self.write(3, 0)
        self.write(2, 1)
        return ident


    def acquire(self, rate, enabled, rise, fall, mask, value, threshold, timeout):
        """Run one acquisition; returns [(sample, length, after_trigger)] in time order.

        Channel arguments are 34-bit masks, CLK1 is bit 32 and CLK2 bit 33.
        """
        image, code, before, after = RATES[rate]
        b5 = lambda v: v.to_bytes(5, "little")
        b2 = lambda v: v.to_bytes(2, "little")
        self.select(0x2000)
        self.write(0, code)
        self.write(1, 0)
        self.select(0x0100)
        self.write(0, 0x14)
        self.write(2, 0)
        self.write(3, *b5(enabled))
        self.write(8, 0, 0, 0, 0, 0)
        self.write(2, 1)
        self.write(1, 0)
        self.select(0x0010)
        self.write(3, 0)
        self.write(2, 1)
        self.select(0x0020)
        self.write(0x00, *b5(mask))
        self.write(0x05, *b5(value))
        self.write(0x29, *b5(rise))
        self.write(0x2E, *b5(fall))
        self.write(0x14, int(mask != 0))
        self.select(0x0010)
        self.write(0x0D, 1)
        self.write(0x08, *b2(threshold))
        self.write(0x04, *b2(before))
        self.write(0x06, *b2(after))
        self.write(3, 1)
        self.write(2, 1)
        try:
            end = time.monotonic() + timeout
            while not (status := self.read(0, 1)[0]) & 1:
                if time.monotonic() > end:
                    raise TimeoutError(f"no trigger within {timeout} s, status {status:02x}")
                time.sleep(0.005)
            self.select(0x0200)
            oldest = int.from_bytes(self.read(0, 2), "little") + 1
            samples = self.readout_fast(oldest & 0x3FF) if image == 6 else self.readout_packed(oldest & 0x7FF)
        finally:
            self.select(0x0010)
            self.write(3, 0)
            self.write(2, 1)
        return samples

    def readout_packed(self, oldest):
        """Compressed memory: 2048 slots, each a sample or a repeat count."""
        n = 2048
        if self.read(0x9000 | oldest, 1)[0] & 8:  # a repeat of a sample that is gone
            oldest, n = (oldest + 1) & 0x7FF, n - 1
        planes = [self.read(p << 12 | oldest, n) for p in (1, 2, 3, 4)]
        flags = self.read(0x9000 | oldest, n)
        out = []
        for *data, f in zip(*planes, flags):
            word = int.from_bytes(bytes(data), "little")
            if f & 8:
                sample, length, post = out[-1]
                out[-1] = (sample, length + word + 1, post)
            else:
                out.append((word | (f >> 1 & 3) << 32, 1, f & 1))
        return out

    def readout_fast(self, oldest):
        """500 MHz memory: 1024 slots of two samples."""
        planes = {p: self.read(p << 12 | oldest, 1024) for p in range(1, 10)}
        out = []
        for i in range(1024):
            for first, shift in ((1, 0), (5, 4)):
                word = int.from_bytes(bytes(planes[first + k][i] for k in range(4)), "little")
                f = planes[9][i] >> shift
                out.append((word | (f >> 1 & 3) << 32, 1, f & 1))
        return out


# sample rate: firmware image, register code, slots before and after the trigger
RATES = {500_000_000: (6, 0x00, 0x212, 0x1F0)}
RATES |= {hz: (7, code, 0x408, 0x3F8) for hz, code in (
    (200_000_000, 0x01), (100_000_000, 0x11), (10_000_000, 0x21), (1_000_000, 0x31),
    (100_000, 0x41), (10_000, 0x51), (1_000, 0x61))}
CHANNELS = [f"D{i}" for i in range(32)] + ["CLK1", "CLK2"]


def rate_arg(text):
    hz = round(float(text[:-1]) * {"k": 1e3, "M": 1e6}[text[-1]]) if text[-1:] in "kM" else int(text)
    if hz not in RATES:
        raise argparse.ArgumentTypeError("rates are " + ", ".join(rate_name(r) for r in RATES))
    return hz


def rate_name(hz):
    return f"{hz // 1_000_000}M" if hz >= 1_000_000 else f"{hz // 1000}k"


def channel_mask(text):
    return sum(1 << CHANNELS.index(c.strip().upper()) for c in text.split(",")) if text else 0


def write_sr(path, runs, rate):
    """Write a sigrok session file (format version 2) with 5 bytes per sample."""
    meta = [f"[global]\nsigrok version=0.5.2\n\n[device 1]\ncapturefile=logic-1\ntotal probes={len(CHANNELS)}",
            "samplerate=" + rate_name(rate)[:-1] + (" MHz" if rate >= 1_000_000 else " kHz"), "total analog=0"]
    meta += [f"probe{i}={c}" for i, c in enumerate(CHANNELS, 1)] + ["unitsize=5", ""]
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("version", "2")
        z.writestr("metadata", "\n".join(meta))
        with z.open("logic-1-1", "w", force_zip64=True) as f:
            for word, n, _ in runs:
                unit = word.to_bytes(5, "little")
                while n:
                    k = min(n, 1 << 20)
                    f.write(unit * k)
                    n -= k


def cmd_capture(lp, a):
    """Capture once without the vendor software."""
    if not (a.rise or a.fall or a.pattern):
        sys.exit("set a trigger with --rise, --fall or --pattern")
    rate = a.rate
    if not a.keep:
        t = time.monotonic()
        if not lp.configure((a.firmware / f"image{RATES[rate][0]}.bin").read_bytes())["done"] & CONF_DONE:
            sys.exit("the FPGA did not accept the firmware")
        print(f"image {RATES[rate][0]} loaded in {time.monotonic() - t:.1f} s")
    lp.init()
    pattern = [p.split("=") for p in a.pattern.split(",")] if a.pattern else []
    mask = channel_mask(",".join(c for c, _ in pattern))
    value = channel_mask(",".join(c for c, v in pattern if v == "1"))
    t = time.monotonic()
    try:
        runs = lp.acquire(rate, channel_mask(a.channels) or (1 << 34) - 1, channel_mask(a.rise), channel_mask(a.fall), mask, value,
                          round(580 + 70 * (a.threshold - 1.4)), a.timeout)
    except TimeoutError as e:
        sys.exit(str(e))
    total = sum(n for _, n, _ in runs)
    before = sum(n for _, n, post in runs if not post)
    print(f"{total} samples in {len(runs)} runs, {total / rate * 1e6:.3f} us at {rate_name(rate)}Hz, "
          f"{before} before the trigger, {time.monotonic() - t:.2f} s")
    if a.output:
        write_sr(a.output, runs, rate)
        print(a.output)


def cmd_scan(lp, a):
    """Read the low registers of every bank the vendor software uses."""
    print(f"ident {lp.init():02x}, answered after {lp.attempts} attempt(s)")
    for bank in (0x0010, 0x0020, 0x0040, 0x0100, 0x0200, 0x2000, 0x4000):
        lp.select(bank)
        print(f"{bank:04x}", " ".join(f"{lp.read(r, 1)[0]:02x}" for r in range(16)), "| 9 at 1:", lp.read(1, 9).hex(" "))


def cmd_threshold(lp, a):
    """Sweep the threshold register and show the line status at each step."""
    lp.init()
    lp.select(0x0010)
    for v in range(a.start, a.stop, a.step):
        lp.write(8, v & 255, v >> 8)
        time.sleep(a.settle)
        print(f"{v:4d} 0x{v:03x}", *(lp.read(1, 9).hex(" ") for _ in range(3)), sep="  ")
    lp.write(8, 0xAE, 0x02)


def cmd_load(lp, a):
    t = time.monotonic()
    seen = lp.configure(a.image.read_bytes())
    print({k: f"{v:02x}" for k, v in seen.items()}, f"{time.monotonic() - t:.1f} s")
    print("configured" if seen["done"] & CONF_DONE else "CONF_DONE is low")


def cmd_probe(lp, a):
    d = lp.dev
    print(f"{d.manufacturer} / {d.product} / {d.serial_number}, bcdDevice {d.bcdDevice:04x}")
    print("EEPROM", lp.eeprom().hex(" ", 2))
    print("pins  ", " ".join(f"{lp.pins():02x}" for _ in range(8)))


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(required=True)
    sub.add_parser("probe", help="read descriptors, EEPROM and pin states").set_defaults(f=cmd_probe)
    p = sub.add_parser("load", help="configure the FPGA")
    p.add_argument("image", type=pathlib.Path)
    p.set_defaults(f=cmd_load)
    sub.add_parser("scan", help="initialise and dump low registers").set_defaults(f=cmd_scan)
    p = sub.add_parser("threshold", help="sweep the threshold register")
    for n, d in (("start", 0), ("stop", 1024), ("step", 64)):
        p.add_argument("--" + n, type=int, default=d)
    p.add_argument("--settle", type=float, default=0.3)
    p.set_defaults(f=cmd_threshold)
    p = sub.add_parser("capture", help="capture once and write a sigrok session file")
    p.add_argument("--rate", type=rate_arg, default="100M", help=", ".join(rate_name(r) for r in RATES))
    p.add_argument("--channels", default="", help="record only these, e.g. D0,D1,CLK1; fewer make longer captures")
    p.add_argument("--rise", default="", help="trigger on rising edges, e.g. CLK1,D0")
    p.add_argument("--fall", default="", help="trigger on falling edges")
    p.add_argument("--pattern", default="", help="trigger pattern, e.g. D0=1,D5=0")
    p.add_argument("--threshold", type=float, default=1.4, help="volts, approximate")
    p.add_argument("--timeout", type=float, default=5)
    p.add_argument("--firmware", type=pathlib.Path,
                   default=pathlib.Path(__file__).parent.parent / "firmware", help="directory with image*.bin")
    p.add_argument("--keep", action="store_true", help="use the image that is already loaded")
    p.add_argument("-o", "--output", type=pathlib.Path, help="session file, NAME.sr")
    p.set_defaults(f=cmd_capture)
    a = ap.parse_args()
    a.f(LogicPort(), a)


if __name__ == "__main__":
    main()
