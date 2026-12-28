// The FPGA images: taken out of the vendor's installer, and kept in the browser.

export const NEEDED = [7, 6, 5]; // up to 200 MHz, 500 MHz, external clock
const NAME = "LogicPort.ccf", BLOCK = 2048;

export function crc32(data, crc = 0) {
  const t = crc32.table ||= Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? n >>> 1 ^ 0xEDB88320 : n >>> 1; return n; });
  let c = ~crc;
  for (let i = 0; i < data.length; i++) c = t[(c ^ data[i]) & 255] ^ c >>> 8;
  return ~c >>> 0;
}

// Deflate64: Deflate with a window of 64 KB and longer matches.
const steps = (codes, group, start) => {
  const base = [], extra = [];
  for (let i = 0, v = start; i < codes; i++) { const e = i < group * 2 ? 0 : Math.floor(i / group) - 1; base.push(v); extra.push(e); v += 1 << e; }
  return [base, extra];
};
const [LEN, LEN_X] = steps(28, 4, 3), [DIST, DIST_X] = steps(32, 2, 1);
LEN.push(3); LEN_X.push(16);
const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function huffman(lengths) {
  const count = new Uint16Array(16), at = new Uint16Array(16), symbols = new Uint16Array(lengths.length);
  for (const l of lengths) if (l) count[l]++;
  for (let i = 1; i < 16; i++) at[i] = at[i - 1] + count[i - 1];
  lengths.forEach((l, s) => { if (l) symbols[at[l]++] = s; });
  return { count, symbols };
}

export function inflate64(src, size) {
  const out = new Uint8Array(size);
  let n = 0, p = 0, hold = 0, have = 0, last;
  const bits = k => {
    let v = 0;
    for (let i = 0; i < k; i++) {
      if (!have) { if (p >= src.length) throw new Error("the compressed data ends early"); hold = src[p++]; have = 8; }
      v |= (hold & 1) << i; hold >>= 1; have--;
    }
    return v;
  };
  const symbol = ({ count, symbols }) => {
    let code = 0, first = 0, index = 0;
    for (let l = 1; l < 16; l++) {
      code |= bits(1);
      if (code - first < count[l]) return symbols[index + code - first];
      index += count[l]; first = first + count[l] << 1; code <<= 1;
    }
    throw new Error("the compressed data is damaged");
  };
  const fixed = [huffman(Array.from({ length: 288 }, (_, i) => (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8))), huffman(Array(32).fill(5))];
  do {
    last = bits(1);
    const type = bits(2);
    if (type === 0) {
      have = 0;
      const len = src[p] | src[p + 1] << 8;
      out.set(src.subarray(p + 4, p + 4 + len), n);
      p += 4 + len; n += len;
      continue;
    }
    if (type === 3) throw new Error("the compressed data is damaged");
    let [lit, dist] = fixed;
    if (type === 2) {
      const nl = bits(5) + 257, nd = bits(5) + 1, nc = bits(4) + 4, cl = Array(19).fill(0), l = [];
      for (let i = 0; i < nc; i++) cl[ORDER[i]] = bits(3);
      const h = huffman(cl);
      while (l.length < nl + nd) {
        const s = symbol(h);
        if (s < 16) l.push(s);
        else { const v = s === 16 ? l.at(-1) : 0; for (let k = s === 16 ? 3 + bits(2) : s === 17 ? 3 + bits(3) : 11 + bits(7); k; k--) l.push(v); }
      }
      lit = huffman(l.slice(0, nl)); dist = huffman(l.slice(nl, nl + nd));
    }
    for (let s; (s = symbol(lit)) !== 256;) {
      if (s < 256) { out[n++] = s; continue; }
      const len = LEN[s - 257] + bits(LEN_X[s - 257]), d = symbol(dist), from = n - DIST[d] - bits(DIST_X[d]);
      if (from < 0 || n + len > size) throw new Error("the compressed data is damaged");
      for (let i = 0; i < len; i++) out[n++] = out[from + i];
    }
  } while (!last);
  if (n !== size) throw new Error("the compressed data ends early");
  return out;
}

function find(d, text, from = 0) {
  const t = [...text].map(c => c.charCodeAt(0));
  for (let i = d.indexOf(t[0], from); i >= 0; i = d.indexOf(t[0], i + 1)) if (t.every((c, k) => d[i + k] === c)) return i;
  return -1;
}

// The installer holds records like those of a ZIP file, with their own magic.
function ccfFromInstaller(d) {
  const at = find(d, NAME);
  let p = at;
  while (p >= 0 && !(d[p] === 0x4C && d[p + 1] === 0x53 && d[p + 2] === 3 && d[p + 3] === 4)) p--;
  if (at < 0 || p < 0) throw new Error("this is not the LogicPort installer");
  const v = new DataView(d.buffer, d.byteOffset), crc = v.getUint32(p + 38, true), packed = v.getUint32(p + 42, true), size = v.getUint32(p + 46, true);
  if (size > 1 << 25) throw new Error("this version of the installer is not known");
  const out = inflate64(d.subarray(at + NAME.length, at + NAME.length + packed), size);
  if (crc32(out) !== crc) throw new Error("the installer is damaged");
  return out;
}

// The file has two bytes per clock. Returns packed images in transmission order.
export function imagesFromCcf(ccf) {
  const body = ccf.subarray(find(ccf, "\r\n") + 2), n = body.length >> 1, bits = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const lo = body[2 * i];
    if ((lo & 0xFE) !== 4 || body[2 * i + 1] !== (lo | 2)) throw new Error("this file has no FPGA images");
    bits[i] = lo & 1;
  }
  const starts = [];
  for (let i = 0, ones = 0; i < n; i++) {
    if (bits[i]) { ones++; continue; }
    if (ones >= 128 && [0, 1, 0, 1, 0, 1, 1, 0].every((b, k) => bits[i + k] === b)) starts.push(i - 128 - BLOCK);
    ones = 0;
  }
  if (starts.length !== 8) throw new Error(`found ${starts.length} FPGA images in place of 8`);
  return starts.map((a, k) => {
    const f = bits.slice(a, starts[k + 1] ?? n), first = f.slice(0, BLOCK), out = new Uint8Array(f.length >> 3);
    f.copyWithin(0, BLOCK, 2 * BLOCK); // the file swaps the first two blocks
    f.set(first, BLOCK);
    for (let i = 0; i < f.length; i++) out[i >> 3] |= f[i] << (i & 7);
    if ((out[21] | out[22] << 8 | out[23] << 16 | out[24] << 24) + 16 !== f.length) throw new Error(`FPGA image ${k} is damaged`);
    return out;
  });
}

// files: the installer, LogicPort.ccf, or image0.bin to image7.bin. Returns {number: image}.
export async function readImages(files) {
  const out = {};
  for (const f of files) {
    const d = new Uint8Array(await f.arrayBuffer()), m = /image([0-7])\.bin$/i.exec(f.name);
    if (m) {
      if (d.length < 60000 || d.length > 70000 || d[0] !== 255 || d[16] !== 0x6A) throw new Error(`${f.name} is not an FPGA image`);
      out[m[1]] = d;
    } else imagesFromCcf(d[0] === 0x4D && d[1] === 0x5A ? ccfFromInstaller(d) : d).forEach((x, i) => { out[i] = x; });
  }
  return out;
}

// ---- a small store in the browser, for images and the folder to save to

function store(mode, action) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("logicport", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("files");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const t = open.result.transaction("files", mode), r = action(t.objectStore("files"));
      t.oncomplete = () => { open.result.close(); resolve(r?.result); };
      t.onerror = t.onabort = () => reject(t.error);
    };
  });
}
export const stored = key => store("readonly", s => s.get(key));
export const keep = (key, value) => store("readwrite", s => s.put(value, key));

export const loadImage = n => stored(`image${n}`);
export async function keepImages(images) { for (const [n, d] of Object.entries(images)) await keep(`image${n}`, d); }
export async function missingImages() { const out = []; for (const n of NEEDED) if (!await loadImage(n)) out.push(n); return out; }
