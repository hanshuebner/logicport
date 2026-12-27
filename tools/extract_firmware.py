#!/usr/bin/env python3
"""Extract the FPGA images from the LogicPort installer (or LogicPort.ccf).

usage: extract_firmware.py logicport_2371.exe|LogicPort.ccf [outdir]

The installer holds ZIP-like records with the magic "LS\\3\\4"; most use
Deflate64, so the record is rewrapped as a ZIP file and unpacked with 7z.
Writes image0.bin .. image7.bin: configuration bits in transmission order,
packed LSB first.
"""
import pathlib, re, struct, subprocess, sys, tempfile

SYNC = re.compile(rb"\x01{128}\x00\x01\x00\x01\x00\x01\x01\x00")  # 16 x FF, 6A
BLOCK = 2048  # clocks


def ccf_from_installer(d):
    name = b"LogicPort.ccf"
    at = d.index(name)
    p = d.rindex(b"LS\x03\x04", 0, at)
    method = struct.unpack_from("<H", d, p + 8)[0]
    crc, csize, usize = struct.unpack_from("<III", d, p + 38)
    data = d[at + len(name):at + len(name) + csize]
    h = struct.pack("<HHHHHIIIHH", 45, 0, method, 0, 33, crc, csize, usize, len(name), 0)
    local = b"PK\3\4" + h + name + data
    central = b"PK\1\2" + struct.pack("<H", 45) + h + struct.pack("<HHHII", 0, 0, 0, 0, 0) + name
    end = b"PK\5\6" + struct.pack("<HHHHIIH", 0, 0, 1, 1, len(central), len(local), 0)
    with tempfile.TemporaryDirectory() as t:
        z = pathlib.Path(t, "ccf.zip")
        z.write_bytes(local + central + end)
        subprocess.run(["7z", "x", "-y", "-o" + t, str(z)], check=True, stdout=subprocess.DEVNULL)
        return pathlib.Path(t, name.decode()).read_bytes()


def images(ccf):
    """Yield each image as one byte (0/1) per DCLK cycle, in transmission order."""
    body = ccf[ccf.index(b"\r\n") + 2:]
    lo, hi = body[0::2], body[1::2]
    if len(lo) != len(hi) or set(lo) - {4, 5} or bytes(x | 2 for x in lo) != hi:
        raise ValueError("body is not a bit-bang stream")
    bits = bytes(x & 1 for x in hi)
    starts = [m.start() - BLOCK for m in SYNC.finditer(bits)] + [len(bits)]
    for a, b in zip(starts, starts[1:]):
        f = bits[a:b]
        yield f[BLOCK:2 * BLOCK] + f[:BLOCK] + f[2 * BLOCK:]  # the file swaps the first two blocks


def pack(bits):
    return bytes(sum(bits[i + j] << j for j in range(8)) for i in range(0, len(bits), 8))


def expanded_size(bits):
    """Configuration size after Cyclone decompression: a mask nibble, then its non-zero nibbles."""
    n = [bits[i] | bits[i + 1] << 1 | bits[i + 2] << 2 | bits[i + 3] << 3 for i in range(336, len(bits), 4)]
    i = out = 0
    while i < len(n):
        i += 1 + n[i].bit_count()
        out += 16
    return out


def main():
    src = pathlib.Path(sys.argv[1]).read_bytes()
    out = pathlib.Path(sys.argv[2] if len(sys.argv) > 2 else "firmware")
    ccf = ccf_from_installer(src) if src[:2] == b"MZ" else src
    out.mkdir(parents=True, exist_ok=True)
    for k, bits in enumerate(images(ccf)):
        data = pack(bits)
        length = int.from_bytes(data[21:25], "little")
        size = expanded_size(bits)
        if len(bits) != length + 16 or size != 924240:
            raise ValueError(f"image {k}: {len(bits)} clocks, header {length}, expanded {size}")
        (out / f"image{k}.bin").write_bytes(data)
        print(f"image{k}.bin  {len(bits)} clocks  header 0x{length:06x}  ok")


if __name__ == "__main__":
    main()
