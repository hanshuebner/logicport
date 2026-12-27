#!/usr/bin/env python3
"""Turn the IN/OUT hex logs of the sigrok wiki page (raw wikitext) into register operations.

usage: wiki_decode.py la1034.wiki [section]
"""
import re, sys


def sections(text):
    name, ev = None, {}
    for l in text.split("\n"):
        if m := re.match(r"^=+\s*(.*?)\s*=+\s*$", l):
            name = m[1]
        elif m := re.match(r"^\s+(IN|OUT)\s+((?:[0-9a-fA-F]{2}\s+)*[0-9a-fA-F]{2})\s*$", l):
            ev.setdefault(name, []).append((m[1], bytes.fromhex(m[2])))
    return ev


def operations(ev):
    """Yield (op, address, length, data); replies keep their leading header bytes."""
    cur = None
    for d, b in ev:
        if d == "OUT" and len(b) == 5 and b[0] in (0xC1, 0xC2, 0xC3):
            if cur:
                yield tuple(cur)
            cur = [b[0], b[1] | b[2] << 8, (b[3] | b[4] << 8) + 1, b""]
        elif cur and ((cur[0] == 0xC1 and d == "OUT") or (cur[0] == 0xC2 and d == "IN")):
            cur[3] += b
    if cur:
        yield tuple(cur)


if __name__ == "__main__":
    for name, ev in sections(open(sys.argv[1]).read()).items():
        if len(sys.argv) > 2 and sys.argv[2] != name:
            continue
        print(f"== {name}")
        for op, addr, n, data in operations(ev):
            if op == 0xC3:
                print(f"select {addr:04x}")
            else:
                print(f"  {'write' if op == 0xC1 else 'read '} {addr:04x} [{n}] {data.hex(' ')}")
