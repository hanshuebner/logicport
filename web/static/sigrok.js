// Export as a sigrok session: a ZIP file with every sample in five bytes.

import { WIRES } from "./capture.js";
import { crc32 } from "./firmware.js";

const MAX = 100e6; // samples

async function deflate(chunks) {
  const z = new CompressionStream("deflate-raw"), w = z.writable.getWriter(), out = new Response(z.readable).blob();
  let crc = 0, size = 0;
  for (const c of chunks) { crc = crc32(c, crc); size += c.length; await w.write(c); }
  await w.close();
  return { crc, size, blob: await out };
}

function* samples(cap) {
  const CHUNK = 1 << 17;
  let buf = new Uint8Array(CHUNK * 5), n = 0;
  for (let r = 0; r < cap.runs; r++) {
    const lo = cap.lo[r], unit = [lo & 255, lo >>> 8 & 255, lo >>> 16 & 255, lo >>> 24, cap.hi[r]];
    for (let left = cap.starts[r + 1] - cap.starts[r]; left;) {
      const k = Math.min(left, CHUNK - n), at = n * 5, end = at + k * 5;
      buf.set(unit, at);
      for (let have = 5; have < end - at; have *= 2) buf.copyWithin(at + have, at, Math.min(at + have, end - have));
      n += k; left -= k;
      if (n === CHUNK) { yield buf; buf = new Uint8Array(CHUNK * 5); n = 0; }
    }
  }
  if (n) yield buf.subarray(0, n * 5);
}

export async function sigrokSession(cap) {
  if (cap.total > MAX) throw new Error(`A sigrok session holds every sample. ${cap.total.toLocaleString("en")} are too many, the limit is ${MAX.toLocaleString("en")}.`);
  const rate = Math.round(1 / cap.period), text = s => [new TextEncoder().encode(s)];
  const meta = ["[global]", "sigrok version=0.5.2", "", "[device 1]", "capturefile=logic-1", `total probes=${WIRES.length}`, `samplerate=${rate} Hz`, "total analog=0", ...WIRES.map((w, i) => `probe${i + 1}=${w}`), "unitsize=5", ""].join("\n");
  const parts = [], central = [], u = (v, n) => Array.from({ length: n }, (_, i) => Math.floor(v / 256 ** i) & 255);
  let at = 0, listed = 0;
  for (const [name, chunks] of [["version", text("2")], ["metadata", text(meta)], ["logic-1-1", samples(cap)]]) {
    const { crc, size, blob } = await deflate(chunks), n = [...name].map(c => c.charCodeAt(0));
    const head = [...u(20, 2), ...u(0, 2), ...u(8, 2), ...u(0, 2), ...u(33, 2), ...u(crc, 4), ...u(blob.size, 4), ...u(size, 4), ...u(n.length, 2), ...u(0, 2)];
    const local = new Uint8Array([0x50, 0x4B, 3, 4, ...head, ...n]), entry = new Uint8Array([0x50, 0x4B, 1, 2, ...u(20, 2), ...head, ...u(0, 10), ...u(at, 4), ...n]);
    parts.push(local, blob);
    central.push(entry);
    at += local.length + blob.size;
    listed += entry.length;
  }
  return new Blob([...parts, ...central, new Uint8Array([0x50, 0x4B, 5, 6, 0, 0, 0, 0, ...u(3, 2), ...u(3, 2), ...u(listed, 4), ...u(at, 4), 0, 0])]);
}
