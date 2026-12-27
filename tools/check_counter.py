#!/usr/bin/env python3
"""Check a session file of a binary counter on D0-D9 clocked by CLK1.

usage: check_counter.py NAME.sr
"""
import collections, re, sys, zipfile

z = zipfile.ZipFile(sys.argv[1])
rate = int(re.search(r"samplerate=(\d+) MHz", z.read("metadata").decode())[1])  # needs 20 MHz or more
raw = z.read("logic-1-1")
s = [int.from_bytes(raw[i:i + 5], "little") for i in range(0, len(raw), 5)]
clk = [v >> 32 & 1 for v in s]
rise = [i for i in range(1, len(s)) if clk[i] and not clk[i - 1]]
print(f"{len(s)} samples, {len(rise)} CLK1 edges, periods {dict(collections.Counter(b - a for a, b in zip(rise, rise[1:])))}")
if len(rise) > 2:
    print(f"CLK1 {rate * (len(rise) - 1) / (rise[-1] - rise[0]):.4f} MHz")
lead = max(1, rate // 200)  # read the counter 5 ns ahead of the edge
v = [s[i - lead] & 0x3FF for i in rise if i >= lead]
print("counter steps", dict(collections.Counter((b - a) % 1024 for a, b in zip(v, v[1:]))), "values", v[:4], "...", v[-2:])
