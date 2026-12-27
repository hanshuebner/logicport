#!/usr/bin/env -S uv run --script
# /// script
# dependencies = ["pyusb"]
# ///
"""Serve the FTD2XX.dll in tools/ftd2xx with the LogicPort on this machine.

usage: ftd2xx_bridge.py LOGFILE

Listens on 127.0.0.1:10340 and logs one line per call: seconds, name,
arguments, result, data in hex.
"""
import pathlib, socket, struct, sys, threading, time
import usb.core, usb.util

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from logicport import EP_IN, EP_OUT, LogicPort

COUNT, INFO, OPEN, CLOSE, READ, WRITE, STATUS, CONTROL, CONTROL_IN, PURGE, TIMEOUTS, NOTE, BAUD = range(1, 14)
OK, NOT_FOUND, NOT_OPENED, IO_ERROR = 0, 2, 3, 4
REQUESTS = {0: "reset", 1: "modem", 2: "flow", 3: "divisor", 4: "data", 6: "event_char", 7: "error_char", 9: "latency",
            11: "bitmode", 5: "modem_status", 10: "get_latency", 12: "pins", 0x90: "eeprom"}
RX_LIMIT = 65536


def divisor(baud):
    """FT232BM/FT245BM divisor for a baud rate: (value, index)."""
    d = round(24_000_000 / baud)  # eighths of a 3 MHz divisor
    if d <= 8:
        return 0, 0
    code = d >> 3 | (0, 3, 2, 4, 1, 5, 6, 7)[d & 7] << 14
    return code & 0xFFFF, code >> 16


class Device:
    """An open LogicPort with the receive queue that FTDI's driver keeps."""

    def __init__(self):
        self.lp = LogicPort()
        self.rx, self.cond, self.run = bytearray(), threading.Condition(), True
        self.epoch = 0
        self.read_timeout = 0
        self.write_timeout = 0
        self.thread = threading.Thread(target=self.pump, daemon=True)
        self.thread.start()

    def pump(self):
        while self.run:
            with self.cond:
                while self.run and len(self.rx) >= RX_LIMIT:
                    self.cond.wait(0.1)
                epoch = self.epoch
            try:
                p = bytes(self.lp.dev.read(EP_IN, 4096, 200))
            except usb.core.USBTimeoutError:
                continue
            except usb.core.USBError as e:
                if self.run:
                    print("read:", e, file=sys.stderr)
                    time.sleep(0.05)
                continue
            d = b"".join(p[i + 2:i + 64] for i in range(0, len(p), 64))
            if d:
                with self.cond:
                    if epoch == self.epoch:
                        self.rx += d
                        self.cond.notify_all()

    def read(self, n):
        end = time.monotonic() + self.read_timeout / 1000 if self.read_timeout else None
        with self.cond:
            while len(self.rx) < n:
                left = None if end is None else end - time.monotonic()
                if left is not None and left <= 0:
                    break
                self.cond.wait(left if left is not None else 1)
                if not self.run:
                    break
            d = bytes(self.rx[:n])
            del self.rx[:n]
            self.cond.notify_all()
        return d

    def purge(self, mask):
        if mask & 1:
            with self.cond:
                self.lp.ctl(0, 1)
                self.epoch += 1
                self.rx.clear()
                self.cond.notify_all()
        if mask & 2:
            self.lp.ctl(0, 2)

    def close(self):
        self.run = False
        self.thread.join(1)
        usb.util.dispose_resources(self.lp.dev)


class Server:
    def __init__(self, log):
        self.log, self.dev, self.t0 = log, None, time.monotonic()

    def line(self, name, args="", st=OK, data=b""):
        self.log.write(f"{time.monotonic() - self.t0:10.6f} {name} {args}" + (f" !{st}" if st else "") +
                       (f" : {data.hex()}" if data else "") + "\n")

    def handle(self, op, a, b, c, data):
        """Returns status, (x, y, z), data."""
        if op == NOTE:
            self.line("note", f"{data.decode('latin1')} {a:x} {b:x} {c:x}")
            return OK, (0, 0, 0), b""
        if op in (COUNT, INFO):
            if not self.dev:
                d = usb.core.find(idVendor=0x0403, idProduct=0xDC48, backend=backend())
            else:
                d = self.dev.lp.dev
            if op == COUNT:
                return OK, (int(d is not None), 0, 0), b""
            if d is None:
                return NOT_FOUND, (0, 0, 0), b""
            return OK, (0x0403DC48, 0, 0), (d.product if a == 2 else d.serial_number).encode()
        if op == OPEN:
            if self.dev:
                self.dev.close()
            self.dev = Device()
            self.line("open")
            return OK, (0, 0, 0), b""
        if not self.dev:
            return NOT_OPENED, (0, 0, 0), b""
        d = self.dev
        if op == CLOSE:
            d.close()
            self.dev = None
            self.line("close")
        elif op == READ:
            r = d.read(a)
            self.line("read", f"{a}", data=r)
            return OK, (len(r), 0, 0), r
        elif op == WRITE:
            n = d.lp.dev.write(EP_OUT, data, d.write_timeout or 10000) if data else 0
            self.line("write", f"{n}", data=data)
            return OK, (n, 0, 0), b""
        elif op == STATUS:
            return OK, (len(d.rx), 0, 0), b""
        elif op == CONTROL:
            self.line(REQUESTS.get(a, f"control{a:x}"), f"{b:04x} {c:04x}")
            d.lp.ctl(a, b, c)
        elif op == CONTROL_IN:
            r = d.lp.ctl_in(a, c, 0, b)
            self.line(REQUESTS.get(a, f"control{a:x}"), f"{b:04x}", data=r)
            return OK, (0, 0, 0), r
        elif op == PURGE:
            self.line("purge", f"{a}")
            d.purge(a)
        elif op == TIMEOUTS:
            self.line("timeouts", f"{a} {b}")
            d.read_timeout, d.write_timeout = a, b
        elif op == BAUD:
            self.line("baud", f"{a}")
            d.lp.ctl(3, *divisor(a))
        return OK, (0, 0, 0), b""

    def serve(self, s):
        def get(n):
            b = b""
            while len(b) < n:
                x = s.recv(n - len(b))
                if not x:
                    raise EOFError
                b += x
            return b
        while True:
            op, a, b, c, n = struct.unpack("<5I", get(20))
            data = get(n)
            try:
                st, v, r = self.handle(op, a, b, c, data)
            except (usb.core.USBError, IOError, SystemExit) as e:
                self.line("error", f"op {op} {e}", IO_ERROR)
                st, v, r = IO_ERROR, (0, 0, 0), b""
            s.sendall(struct.pack("<5I", st, *v, len(r)) + r)


def backend():
    import usb.backend.libusb1
    for p in ("/opt/homebrew/lib/libusb-1.0.dylib", "/usr/local/lib/libusb-1.0.dylib"):
        if pathlib.Path(p).exists():
            return usb.backend.libusb1.get_backend(find_library=lambda _: p)


def main():
    log = open(sys.argv[1], "w", buffering=1)
    srv = Server(log)
    ls = socket.socket()
    ls.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    ls.bind(("127.0.0.1", 10340))
    ls.listen(1)
    print("ready", flush=True)
    while True:
        s, _ = ls.accept()
        s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        srv.line("connected")
        try:
            srv.serve(s)
        except (EOFError, ConnectionError):
            srv.line("disconnected")
        if srv.dev:
            srv.dev.close()
            srv.dev = None


if __name__ == "__main__":
    main()
