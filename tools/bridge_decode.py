#!/usr/bin/env python3
"""Turn a log of ftd2xx_bridge.py into register operations.

usage: bridge_decode.py LOGFILE

Consecutive repeats of the same polling cycle are folded into one line.
"""
import sys


def operations(lines):
    out, pending = b"", []
    inn = b""
    for l in lines:
        head, _, data = l.rstrip("\n").partition(" : ")
        f = head.split()
        if len(f) < 2:
            continue
        t, name = f[0], f[1]
        data = bytes.fromhex(data) if data else b""
        if name == "write":
            if len(data) > 5000 and not any(data):
                yield t, f"flush {len(data)}"
                continue
            if len(data) > 5000 and set(data) <= {4, 5, 6, 7}:
                yield t, f"bit-bang {len(data)}"
                continue
            out += data
            while out:
                if out[0] not in (0xC1, 0xC2, 0xC3):
                    yield t, f"byte {out[0]:02x}"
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
        elif name == "read":
            inn += data
        elif name != "eeprom":
            if name in ("purge", "open"):
                inn = b""
            yield t, "-- " + " ".join(f[1:]) + (" = " + data.hex() if data else "")
        while pending:
            t0, op, addr, n, wr = pending[0]
            size = 3 + (n if op == 0xC2 else 0)
            if len(inn) < size:
                break
            pending.pop(0)
            rd, inn = inn[3:size], inn[size:]
            yield t0, (f"select {addr:04x}" if op == 0xC3 else
                       f"  {'write' if op == 0xC1 else 'read '} {addr:04x} [{n}] {(wr or rd).hex(' ')}")


def main():
    ops = list(operations(open(sys.argv[1])))
    i = 0
    while i < len(ops):
        for k in range(1, 13):
            cyc = [o for _, o in ops[i:i + k]]
            r = 1
            while [o for _, o in ops[i + r * k:i + (r + 1) * k]] == cyc:
                r += 1
            if r >= 3:
                for t, o in ops[i:i + k]:
                    print(t, o)
                print(f"           ... {k} lines above {r} times")
                i += r * k
                break
        else:
            print(*ops[i])
            i += 1


if __name__ == "__main__":
    main()
