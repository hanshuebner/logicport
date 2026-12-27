#!/usr/bin/env python3
"""Turn a Data Center CSV export of LogicPort traffic into register operations.

usage: beagle_decode.py capture.csv [firmware-dir]

Export with {'visible_records': False, 'mirror_layout': False}. Shows FTDI
control requests, FPGA uploads (named when firmware-dir holds the images) and
the c1/c2/c3 register traffic with its replies.
"""
import csv, pathlib, re, sys

FTDI = {0: "reset", 1: "modem", 2: "flow", 3: "baud", 4: "data", 5: "status", 9: "latency", 10: "get latency",
        11: "bitmode", 12: "read pins", 0x90: "read eeprom"}


def transactions(path):
    for r in csv.reader(l for l in open(path, encoding="latin1") if not l.startswith("#")):
        if len(r) < 11 or not re.fullmatch(r"[0-9A-Fa-f ]+", r[10]):
            continue
        yield r[3], int(r[8] or "0", 16) if r[8] else None, r[9].strip(), bytes.fromhex(r[10])


def main():
    images = {}
    if len(sys.argv) > 2:
        images = {p.stem: p.read_bytes() for p in sorted(pathlib.Path(sys.argv[2]).glob("image*.bin"))}
    out, inn, pending, upload, bitbang = b"", b"", [], bytearray(), False
    last_time = ""

    def end_upload():
        nonlocal upload
        clocked = bytes(upload[i] & 1 for i in range(1, len(upload)) if upload[i] & 2 and not upload[i - 1] & 2)
        upload = bytearray()
        if len(clocked) < 1000:
            return
        data = bytes(sum(b << j for j, b in enumerate(clocked[i:i + 8])) for i in range(0, len(clocked), 8))
        name = next((n for n, d in images.items() if d == data), "unknown image")
        print(f"{last_time}  FPGA upload, {len(clocked)} clocks: {name}")

    for t, ep, rec, data in transactions(sys.argv[1]):
        if rec.startswith("SETUP txn") and len(data) == 8:
            req, val, idx, n = data[1], data[2] | data[3] << 8, data[4] | data[5] << 8, data[6] | data[7] << 8
            if data[0] & 0x60 == 0x40:
                if req == 11:
                    if bitbang:
                        end_upload()
                    bitbang = val >> 8 != 0
                print(f"{t}  ftdi {FTDI.get(req, hex(req))} value {val:04x} index {idx:04x} length {n}")
        elif rec.startswith("OUT txn") and ep == 2:
            last_time = t
            if bitbang or (len(data) == 64 and set(data) <= {4, 5, 6, 7}):
                upload += data
                continue
            if upload:
                end_upload()
            out += data
            while out:
                if out[0] not in (0xC1, 0xC2, 0xC3):
                    if out[0]:
                        print(f"{t}  byte {out[0]:02x}")
                    out = out[1:]
                    continue
                if len(out) < 5:
                    break
                op, addr, n = out[0], out[1] | out[2] << 8, (out[3] | out[4] << 8) + 1
                size = 5 + (n if op == 0xC1 else 0)
                if len(out) < size:
                    break
                pending.append((t, op, addr, n, out[5:size]))
                out = out[size:]
        elif rec.startswith("IN txn") and ep == 1:
            if bitbang or len(data) <= 2:
                continue
            inn += data[2:]
            while pending:
                t0, op, addr, n, wr = pending[0]
                size = 3 + (n if op == 0xC2 else 0)
                while inn and inn[0] != op:
                    inn = inn[1:]
                if len(inn) < size:
                    break
                pending.pop(0)
                rd, inn = inn[3:size], inn[size:]
                print(f"{t0}  " + (f"select {addr:04x}" if op == 0xC3 else
                                   f"  {'write' if op == 0xC1 else 'read '} {addr:04x} [{n}] {(wr or rd).hex(' ')}"))
    if upload:
        end_upload()


if __name__ == "__main__":
    main()
