#!/usr/bin/env python3
"""Record USB traffic with a Beagle through Total Phase Data Center.

usage: beagle_capture.py NAME [command ...]

Records while the command runs, or until Enter is pressed, and writes
NAME.tdc and NAME.csv. Data Center's remote console listens on all network
interfaces while this runs.
"""
import pathlib, re, socket, subprocess, sys, time

APP = "/Applications/Data Center.app/Contents/MacOS/Data Center"
PORT = 6000


class Console:
    def __init__(self):
        end = time.monotonic() + 40
        while True:
            try:
                self.s = socket.create_connection(("127.0.0.1", PORT), 2)
                break
            except OSError:
                if time.monotonic() > end:
                    raise
                time.sleep(0.2)
        self.wait()

    def wait(self, timeout=60):
        b = b""
        self.s.settimeout(timeout)
        while not re.search(rb"(^|\n)\d+> ?$", b):
            x = self.s.recv(65536)
            if not x:
                break
            b += x
        return b.decode("latin1")

    def cmd(self, line, expect=""):
        self.s.sendall(line.encode() + b"\r\n")
        r = self.wait()
        if expect not in r:
            raise RuntimeError(f"{line}: {r.strip()}")
        return r


def main():
    name = pathlib.Path(sys.argv[1]).resolve()
    if re.search(r"\s", str(name)):
        sys.exit("the capture path must not contain spaces")
    name.parent.mkdir(parents=True, exist_ok=True)
    dc = subprocess.Popen([APP, "-m", "-r", str(PORT)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        c = Console()
        end = time.monotonic() + 15
        while "*Beagle" not in c.cmd("connect show"):
            if time.monotonic() > end:
                raise RuntimeError("Data Center is not connected to a Beagle")
            time.sleep(0.3)
        c.cmd("clear 1")
        c.cmd("run", "started")
        time.sleep(1.5)  # recording begins some time after the reply
        if sys.argv[2:]:
            subprocess.run(sys.argv[2:])
            time.sleep(0.5)
        else:
            input("recording, press Enter to stop ")
        c.cmd("stop", "stopped")
        c.cmd(f"save {name}.tdc {{}} 1", "saved")
        c.cmd(f"export {name}.csv {{'visible_records': False, 'mirror_layout': False}} 1", "Exported")
        c.s.sendall(b"exit 1\r\n")
        dc.wait(10)
    finally:
        if dc.poll() is None:
            dc.terminate()
    print(f"{name}.tdc, {name}.csv")


if __name__ == "__main__":
    main()
