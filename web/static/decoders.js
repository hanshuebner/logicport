// Protocol interpreters. Each takes a capture, its settings and a function giving the sample
// position of a cursor, and returns annotations {start, end, text, title, error}, ends exclusive.

import { formatValue, lowerBound } from "./capture.js";

const PARITY = ["None", "Odd", "Even", "Mark", "Space", "Ignore"];
const F = ["Hex", "Decimal", "Binary", "ASCII", "Signed"];

const wire = (key, label, optional) => ({ key, label, type: "wire", optional });
const pick = (key, label, options, def) => ({ key, label, type: "select", options, def });
const num = (key, label, def, min, max) => ({ key, label, type: "number", def, min, max });
const flag = (key, label, def) => ({ key, label, type: "check", def });
const time = (key, label, def) => ({ key, label, type: "time", def });
const CURSOR = pick("cursor", "Synchronise at cursor", ["A", "B", "C", "D", "E", "F"], "A");

// Data level at the sample points of a wire, walking forward.
class Reader {
  constructor(cap, w) {
    const e = cap.edges(w);
    this.at = e.at; this.level = e.level; this.initial = e.initial; this.i = 0;
  }
  // The level at a position; positions may go in any order.
  get(pos) {
    const i = lowerBound(this.at, pos + 1e-9);
    return i ? this.level[i - 1] : this.initial;
  }
  // Index of the first edge at or after a position.
  next(pos) { return lowerBound(this.at, pos); }
}

// Edges of a wire without pulses shorter than min samples.
function filteredEdges(cap, w, min) {
  const e = cap.edges(w);
  if (!(min > 1)) return e;
  const at = [], level = [];
  for (let i = 0; i < e.at.length; i++) {
    const end = i + 1 < e.at.length ? e.at[i + 1] : Infinity;
    const cur = at.length ? level[level.length - 1] : e.initial;
    if (end - e.at[i] < min) continue;
    if (e.level[i] !== cur) { at.push(e.at[i]); level.push(e.level[i]); }
  }
  return { at, level, initial: e.initial };
}

// ---- asynchronous serial, also used for smart cards

function serialFrames(cap, o) {
  // o: wire, baud, bits, msbFirst, invert, parity, stop, glitch, sync position or null
  const bit = 1 / o.baud / cap.period;
  const r = new Reader(cap, o.wire);
  const idle = o.invert ? 0 : 1;
  const frameBits = 1 + o.bits + (o.parity === "None" ? 0 : 1) + o.stop;
  const out = [];
  if (!(bit >= 1)) return out;
  const val = p => r.get(p) ^ (idle ? 0 : 1);
  let i = o.sync === null ? 0 : r.next(o.sync);
  let needBreak = false;
  while (i < r.at.length) {
    const t = r.at[i];
    if (needBreak) { // a period of a whole frame without transitions
      const prev = i ? r.at[i - 1] : 0;
      if (t - prev < frameBits * bit) { i++; continue; }
      needBreak = false;
    }
    if (r.level[i] === idle) { i++; continue; }
    if (o.glitch && val(t + bit / 2) !== 0) { i++; continue; }
    if (t + (frameBits - 0.5) * bit > cap.total) break;
    let v = 0, ones = 0;
    for (let b = 0; b < o.bits; b++) {
      const d = val(t + (1.5 + b) * bit) ^ (o.dataInvert ? 1 : 0);
      ones += d;
      v += d * 2 ** (o.msbFirst ? o.bits - 1 - b : b);
    }
    let error = "";
    let n = 1 + o.bits;
    if (o.parity !== "None") {
      const p = val(t + (n + 0.5) * bit) ^ (o.dataInvert ? 1 : 0);
      n++;
      if ((o.parity === "Odd" && !((ones + p) & 1)) || (o.parity === "Even" && (ones + p) & 1) ||
          (o.parity === "Mark" && !p) || (o.parity === "Space" && p)) error = "PE";
    }
    for (let s = 0; s < o.stop; s++) if (val(t + (n + s + 0.5) * bit) !== 1) error = o.stopError;
    const end = t + (n + o.stop) * bit;
    out.push({ start: t, end, value: v, error });
    if (error === o.stopError) needBreak = true;
    // the next start bit comes half a bit before the end at the earliest
    i = r.next(end - bit / 2);
  }
  return out;
}

const serialText = (f, bits, format) => ({
  start: f.start, end: f.end, value: f.value, error: !!f.error,
  text: f.error || formatValue(f.value, bits, format),
  title: { PE: "Parity error", FR: "Framing error", GE: "Guard time error" }[f.error] || "",
});

const uart = {
  name: "Async serial / RS232",
  settings: [wire("data", "Signal"), num("baud", "Baud rate", 9600, 1, 25e6), num("bits", "Data bits", 8, 4, 16),
    pick("parity", "Parity", PARITY, "None"), pick("stop", "Stop bits", ["1", "2"], "1"),
    pick("sense", "Logic sense", ["Positive", "Negative"], "Positive"), pick("order", "Order", ["LSB first", "MSB first"], "LSB first"),
    flag("glitch", "Glitch filter", true), pick("sync", "Frame synchronisation", ["Frame break", "Cursor"], "Frame break"), CURSOR,
    pick("format", "Data format", F, "ASCII")],
  decode(cap, s, cursor) {
    return serialFrames(cap, {
      wire: s.data, baud: s.baud, bits: s.bits, parity: s.parity, stop: +s.stop, invert: s.sense === "Negative",
      msbFirst: s.order === "MSB first", glitch: s.glitch, sync: s.sync === "Cursor" ? cursor(s.cursor) : null, stopError: "FR",
    }).map(f => serialText(f, s.bits, s.format));
  },
};

const smartcard = {
  name: "Smart card / ISO 7816-3",
  settings: [wire("data", "Signal"), num("baud", "Baud rate", 9600, 1, 25e6), pick("convention", "Convention", ["Direct", "Inverse"], "Direct"),
    pick("guard", "Guard bits", ["1", "2"], "2"), flag("reportParity", "Report parity errors", true), flag("glitch", "Glitch filter", true),
    pick("sync", "Frame synchronisation", ["Frame break", "Cursor"], "Frame break"), CURSOR, pick("format", "Data format", F, "Hex")],
  decode(cap, s, cursor) {
    const inverse = s.convention === "Inverse";
    return serialFrames(cap, {
      wire: s.data, baud: s.baud, bits: 8, parity: "Even", stop: +s.guard, invert: false, dataInvert: inverse,
      msbFirst: inverse, glitch: s.glitch, sync: s.sync === "Cursor" ? cursor(s.cursor) : null, stopError: "GE",
    }).map(f => {
      if (f.error === "PE" && !s.reportParity) f.error = "";
      return serialText(f, 8, s.format);
    });
  },
};

// ---- synchronous serial and parallel

const MODES = ["0: rising, idle low", "1: falling, idle low", "2: falling, idle high", "3: rising, idle high"];

function shiftWords(cap, s, cursor, wires, count) {
  const width = wires.length, bits = width * count;
  const mode = +s.mode[0];
  const active = mode === 0 || mode === 3 ? 1 : 0;
  const min = s.glitch ? s.glitchTime / cap.period : 0;
  const clk = filteredEdges(cap, s.clock, min);
  const data = wires.map(w => new Reader(cap, w));
  const useEnable = s.enableActive !== "Not used" && s.enable !== null && s.enable !== undefined && s.enable !== "";
  const en = useEnable ? new Reader(cap, s.enable) : null;
  const enLevel = s.enableActive === "Active high" ? 1 : 0;
  const breakLen = s.breakTime / cap.period;
  const out = [];
  let synced = false, words = [], start = 0, prev = -Infinity, enI = 0, cursorDone = false;
  let skip = 0, needStart = false;
  const begin = () => { words = []; needStart = !!s.startBit; if (!needStart) skip += s.before; };
  const frame = () => { synced = true; skip = 0; begin(); };
  const cur = s.sync === "Cursor" ? cursor(s.cursor) : 0;
  for (let i = 0; i < clk.at.length; i++) {
    const t = clk.at[i];
    if (en) { // the enable signal entered its active state since the last clock edge
      let entered = false;
      while (enI < en.at.length && en.at[enI] <= t) { if (en.level[enI] === enLevel) entered = true; enI++; }
      if (entered && s.sync === "Enable") frame();
    }
    if (s.sync === "Clock break" && t - (i ? clk.at[i - 1] : 0) >= breakLen) frame();
    if (s.sync === "Cursor" && !cursorDone && t >= cur) { // the cursor marks the first data bit
      cursorDone = true; frame();
      if (s.startBit) needStart = false;
    }
    if (clk.level[i] !== active || !synced) continue;
    if (en && en.get(t - 1) !== enLevel && en.get(t) !== enLevel) continue;
    const before = prev;
    prev = t;
    if (skip > 0) { skip--; continue; }
    // the data is valid up to the clock edge
    let v = 0;
    for (let k = 0; k < width; k++) v += data[k].get(Math.max(0, t - 1)) * 2 ** k;
    if (needStart) {
      if ((v & 1) !== (s.startLevel === "1" ? 1 : 0)) continue;
      needStart = false; skip = s.before;
      continue;
    }
    if (!words.length) start = t;
    words.push(v);
    if (words.length < count) continue;
    let value = 0n;
    for (const x of s.order === "LSB first" ? [...words].reverse() : words) value = value << BigInt(width) | BigInt(x);
    const n = bits <= 53 ? Number(value) : value;
    const half = isFinite(before) ? (t - before) / 2 : 1;
    const end = i + 1 < clk.at.length ? Math.min(clk.at[i + 1], t + 2 * half) : t + half;
    out.push({ start, end: Math.max(end, t + 1), value: n, text: formatValue(n, bits, s.format), title: "" });
    skip = s.after;
    begin();
  }
  return out;
}

const SYNC = [pick("enableActive", "Enable is", ["Active low", "Active high", "Not used"], "Active low"),
  pick("order", "Order", ["MSB first", "LSB first"], "MSB first"), pick("mode", "Clock mode", MODES, MODES[0]),
  pick("sync", "Frame synchronisation", ["Enable", "Clock break", "Cursor"], "Enable"), time("breakTime", "Clock break", 10e-6), CURSOR,
  num("before", "Skip before", 0, 0, 999), num("after", "Skip after", 0, 0, 999),
  flag("startBit", "Search for a start bit", false), pick("startLevel", "Start bit level", ["0", "1"], "0"),
  flag("glitch", "Glitch filter", false), time("glitchTime", "Shortest clock pulse", 1e-6), pick("format", "Data format", F, "Hex")];

const spi = {
  name: "Sync serial / SPI",
  settings: [wire("data", "Data"), wire("clock", "Clock"), wire("enable", "Enable", true), num("bits", "Bits per value", 8, 1, 96), ...SYNC],
  decode: (cap, s, cursor) => shiftWords(cap, { ...s }, cursor, [s.data], s.bits),
};

const parallel = {
  name: "Sync parallel / Quad SPI",
  settings: [{ key: "wires", label: "Data, lowest bit first", type: "wires" }, wire("clock", "Clock"), wire("enable", "Enable", true),
    num("words", "Words per value", 2, 1, 96), ...SYNC],
  decode: (cap, s, cursor) => shiftWords(cap, { ...s, startBit: false }, cursor, s.wires, s.words),
};

// ---- I2C

const i2c = {
  name: "I²C",
  settings: [wire("sda", "SDA"), wire("scl", "SCL"), pick("glitch", "Glitch filter", ["Off", "Fast (50 ns)", "High speed (10 ns)"], "Off"),
    flag("commands", "Interpret command bytes", true), pick("sync", "Frame synchronisation", ["Start condition", "Cursor"], "Start condition"), CURSOR,
    pick("format", "Data format", F, "Hex"), pick("commandFormat", "Command format", F, "Hex")],
  decode(cap, s, cursor) {
    const min = { Off: 0, "Fast (50 ns)": 50e-9, "High speed (10 ns)": 10e-9 }[s.glitch] / cap.period;
    const sda = filteredEdges(cap, s.sda, min), scl = filteredEdges(cap, s.scl, min);
    const ev = [];
    let a = 0, b = 0, d = sda.initial, c = scl.initial;
    while (a < sda.at.length || b < scl.at.length) {
      const ta = a < sda.at.length ? sda.at[a] : Infinity, tb = b < scl.at.length ? scl.at[b] : Infinity;
      if (tb <= ta) {
        // data changing together with the clock belongs to the clock's low phase
        if (scl.level[b] === 0) { c = 0; ev.push([tb, "fall", d]); b++; if (ta === tb) { d = sda.level[a]; a++; } }
        else { if (ta === tb) { d = sda.level[a]; a++; } c = 1; ev.push([tb, "rise", d]); b++; }
      } else {
        d = sda.level[a]; a++;
        if (c) ev.push([ta, d ? "stop" : "start", d]);
      }
    }
    const out = [];
    let active = false, first = false, bits = 0, v = 0, t0 = 0, ten = 0, repeated = false, pendingRise = 0;
    if (s.sync === "Cursor") active = true;
    const from = s.sync === "Cursor" ? cursor(s.cursor) : -1;
    const command = (v, end) => {
      const rw = v & 1, adr = v >> 1, f = x => formatValue(x, 7, s.commandFormat);
      if (v === 0) return ["GC", "General call"];
      if (v === 1) return ["SB", "Start byte"];
      if (adr === 1) return ["CB", "CBUS transaction"];
      if (adr === 2 || adr === 3) return ["RV", "Reserved value"];
      if (adr >> 2 === 1) return ["HS", "High speed mode"];
      if (adr >> 3 === 15) {
        if (adr >> 2 === 30) { ten = 1; return [(rw ? "Rt:" : "Wt:") + formatValue(adr & 3, 3, s.commandFormat), `${rw ? "Read" : "Write"}, upper bits of a 10 bit address`]; }
        return ["RV", "Reserved value"];
      }
      return [(rw ? "R:" : "W:") + f(adr), `${rw ? "Read from" : "Write to"} address ${f(adr)}`];
    };
    for (const [t, kind, level] of ev) {
      if (t < from) continue;
      if (kind === "start") {
        out.push({ start: t, end: t, mark: true, text: active && bits <= 1 && repeated ? "Sr" : "S", title: active && repeated ? "Repeated start" : "Start" });
        active = true; first = true; repeated = true; bits = 0; v = 0; ten = 0;
      } else if (kind === "stop") {
        if (active) out.push({ start: t, end: t, mark: true, text: "P", title: "Stop" });
        if (s.sync !== "Cursor") active = false;
        repeated = false; bits = 0; v = 0; first = false;
      } else if (!active) continue;
      else if (kind === "rise") {
        if (bits === 0) t0 = t;
        pendingRise = t;
        if (bits < 8) v = v * 2 + level;
        else out.push({ start: t, end: t, ack: true, text: level ? "N" : "A", title: level ? "Not acknowledged" : "Acknowledged" });
        bits++;
      } else if (kind === "fall") {
        if (bits === 8) {
          const [text, title] = first && s.commands ? command(v) : [formatValue(v, 8, s.format), ten === 2 ? "Lower address byte" : ""];
          out.push({ start: t0, end: t, text, title, value: v, command: first });
          if (ten) ten++;
          first = false;
        } else if (bits >= 9) {
          const l = out[out.length - 1];
          if (l && l.ack) l.end = t;
          bits = 0; v = 0;
        }
      }
    }
    // marks extend to the next annotation, for a few samples at most
    for (let i = 0; i < out.length; i++) {
      if (!(out[i].end > out[i].start)) {
        const next = i + 1 < out.length ? out[i + 1].start : cap.total;
        const ref = out.find(x => x.ack && x.end > x.start);
        out[i].end = Math.max(out[i].start + 1, Math.min(next, out[i].start + (ref ? ref.end - ref.start : next - out[i].start)));
      }
    }
    return out;
  },
};

// ---- CAN

function crc15(bits) {
  let c = 0;
  for (const b of bits) { const x = b ^ (c >> 14 & 1); c = (c << 1) & 0x7fff; if (x) c ^= 0x4599; }
  return c;
}

const can = {
  name: "CAN",
  settings: [wire("data", "Signal"), num("baud", "Bit rate", 125000, 1, 20e6), pick("dominant", "Dominant level", ["Low", "High"], "Low"),
    num("samplePoint", "Sample point (%)", 75, 50, 90), pick("display", "Display", ["Interpreted", "Raw data", "Bit sequence"], "Interpreted"),
    pick("fieldFormat", "Field format", F, "Hex"), pick("format", "Data format", F, "Hex")],
  decode(cap, s) {
    const bit = 1 / s.baud / cap.period, sp = s.samplePoint / 100;
    const e = filteredEdges(cap, s.data, bit * 0.25);
    const r = { at: e.at, get: p => { const i = lowerBound(e.at, p + 1e-9); return i ? e.level[i - 1] : e.initial; } };
    const rec = s.dominant === "Low" ? 1 : 0;
    const lv = p => (r.get(p) === rec ? 1 : 0);
    const out = [];
    const ff = (v, n) => formatValue(v, n, s.fieldFormat), df = v => formatValue(v, 8, s.format);
    if (!(bit >= 2)) return out;
    let i = 0, idleFrom = 0;
    // wait for 11 recessive bits, or the start of the capture being recessive
    const findStart = from => {
      for (let k = lowerBound(e.at, from); k < e.at.length; k++) {
        const prev = k ? e.at[k - 1] : 0;
        if (e.level[k] !== rec && e.at[k] - Math.max(prev, 0) >= bit * (from === idleFrom && k === lowerBound(e.at, from) && from > 0 ? 2.5 : 10)) return k;
        if (e.level[k] !== rec && !k) return k;
      }
      return -1;
    };
    let from = 0;
    for (;;) {
      i = findStart(from);
      if (i < 0) break;
      let t = e.at[i], k = i + 1; // t is the start of the current bit
      const readBit = () => { // samples a bit, resynchronising to transitions into dominant
        const v = lv(t + sp * bit);
        const b = { t, v };
        let next = t + bit;
        while (k < e.at.length && e.at[k] < next - bit * 0.5) k++;
        if (k < e.at.length && Math.abs(e.at[k] - next) < bit * 0.5) { next = e.at[k]; k++; }
        t = next; b.end = next;
        return b;
      };
      let same = 0, last = -1, seq = 0, error = null, ended = false;
      const raw = [], plain = [];
      const get = stuffed => {
        if (t + bit * 0.9 > cap.total) { ended = true; return null; }
        if (stuffed && same === 5) {
          const b = readBit();
          if (b.v === last) { error = { t: b.t, text: "SE", title: "Bit stuffing error" }; return null; }
          raw.push({ ...b, stuff: true }); last = b.v; same = 1;
        }
        const b = readBit();
        if (b.v === last) same++; else { same = 1; last = b.v; }
        raw.push(b); b.seq = ++seq;
        if (stuffed) plain.push(b.v);
        return b;
      };
      const field = (n, stuffed = true) => {
        let v = 0, start = null, end = 0;
        const got = [];
        for (let j = 0; j < n; j++) {
          const b = get(stuffed);
          if (!b) { if (got.length && error) ann.push({ start, end, text: got.join(""), title: "Incomplete field" }); return null; }
          if (start === null) start = b.t;
          end = b.end; v = v * 2 + b.v; got.push(b.v);
        }
        return { v, start, end };
      };
      const ann = [];
      const frame = () => {
        const sof = field(1); if (!sof) return;
        const id = field(11); if (!id) return;
        const rtr = field(1); if (!rtr) return;
        const ide = field(1); if (!ide) return;
        let idv = id.v, n = 11, remote = rtr.v;
        let end = ide.end;
        if (ide.v) {
          const ext = field(18); if (!ext) return;
          const r2 = field(1); if (!r2) return;
          if (!field(1)) return;
          idv = id.v * 2 ** 18 + ext.v; n = 29; remote = r2.v; end = r2.end;
        }
        const r0 = field(1); if (!r0) return;
        ann.push({ start: sof.start, end, text: `${remote ? "R" : "D"}:${ff(idv, n)}`, title: `${remote ? "Remote transmit request" : "Data frame"}, ID ${ff(idv, n)}`, value: idv });
        const dlc = field(4); if (!dlc) return;
        ann.push({ start: r0.start, end: dlc.end, text: `L:${ff(dlc.v, 4)}`, title: "Data length code", value: dlc.v });
        for (let j = 0; j < (remote ? 0 : Math.min(8, dlc.v)); j++) {
          const d = field(8); if (!d) return;
          ann.push({ start: d.start, end: d.end, text: df(d.v), title: `Data byte ${j}`, value: d.v });
        }
        const calc = crc15(plain);
        const crc = field(15); if (!crc) return;
        if (same === 5) { const b = readBit(); if (b.v === last) { error = { t: b.t, text: "SE", title: "Bit stuffing error" }; return; } raw.push({ ...b, stuff: true }); last = b.v; same = 1; }
        ann.push(calc === crc.v ? { start: crc.start, end: crc.end, text: `C:${ff(crc.v, 15)}`, title: "Checksum", value: crc.v }
          : { start: crc.start, end: crc.end, text: `CE:${ff(calc, 15)} (${ff(crc.v, 15)})`, title: "Checksum error, calculated (reported)", error: true });
        const cd = field(1, false); if (!cd) return;
        if (!cd.v) { error = { t: cd.start, text: "FE:CD", title: "Checksum delimiter invalid" }; return; }
        const ack = field(1, false); if (!ack) return;
        ann.push({ start: ack.start, end: ack.end, text: ack.v ? "N" : "A", title: ack.v ? "Not acknowledged" : "Acknowledged" });
        const ad = field(1, false); if (!ad) return;
        if (!ad.v) { error = { t: ad.start, text: "FE:AD", title: "Acknowledge delimiter invalid" }; return; }
        const eof = field(7, false); if (!eof) return;
        if (eof.v !== 127) { error = { t: eof.start, text: "FE:EF", title: "End of frame invalid" }; return; }
        ann.push({ start: eof.start, end: eof.end, text: "EF", title: "End of frame" });
        const im = field(3, false); if (!im) return;
        ann.push({ start: im.start, end: im.end, text: "IM", title: "Intermission" });
      };
      frame();
      if (error) {
        // the error lasts until eight recessive bits end the error frame
        let q = lowerBound(e.at, error.t);
        let end = cap.total;
        for (; q <= e.at.length; q++) {
          const a = q ? e.at[q - 1] : 0, b = q < e.at.length ? e.at[q] : cap.total;
          if (b > error.t && lv((Math.max(a, error.t) + b) / 2) && b - Math.max(a, error.t) >= 8 * bit) { end = Math.max(a, error.t) + 8 * bit; break; }
        }
        ann.push({ start: error.t, end, text: error.text, title: error.title, error: true });
        t = end;
      }
      if (s.display === "Interpreted") out.push(...ann);
      else for (const b of raw) out.push({ start: b.t, end: b.end, text: b.stuff ? "S" : s.display === "Raw data" ? String(b.v) : String(b.seq), title: b.stuff ? "Stuffed bit" : "", error: false });
      from = t - bit * 0.4; idleFrom = from;
      if (ended || from >= cap.total) break;
      // frames may follow each other directly after the intermission
      const kn = lowerBound(e.at, from);
      if (kn >= e.at.length) break;
    }
    return out;
  },
};

// ---- 1-Wire

const onewire = {
  name: "1-Wire",
  settings: [wire("data", "Signal"), pick("rate", "Data rate", ["Standard", "Overdrive"], "Standard"),
    pick("sync", "Frame synchronisation", ["Reset pulse", "Cursor"], "Reset pulse"), CURSOR, pick("format", "Data format", F, "Hex")],
  decode(cap, s, cursor) {
    const u = 1e-6 / cap.period, fast = s.rate === "Overdrive";
    const reset = (fast ? 40 : 400) * u, sample = (fast ? 2 : 15) * u, presenceMax = (fast ? 40 : 320) * u;
    const e = cap.edges(s.data), r = new Reader(cap, s.data);
    const out = [];
    const cur = s.sync === "Cursor" ? cursor(s.cursor) : -1;
    let synced = false, bits = 0, v = 0, t0 = 0, presence = false, lastSlot = 0;
    for (let i = 0; i < e.at.length; i++) {
      if (e.level[i]) continue;
      const t = e.at[i], up = i + 1 < e.at.length ? e.at[i + 1] : cap.total, low = up - t;
      if (s.sync === "Cursor" && !synced && t >= cur) synced = true;
      if (low >= reset) {
        out.push({ start: t, end: up, text: "RESET", title: `Reset pulse, ${(low / u).toFixed(1)} µs` });
        synced = true; bits = 0; v = 0; presence = up;
        continue;
      }
      if (!synced) continue;
      if (presence !== false) {
        if (t - presence < (fast ? 8 : 70) * u && low > (fast ? 6 : 50) * u && low < presenceMax) {
          out.push({ start: t, end: up, text: "PRESENCE", title: "Presence pulse" });
          presence = false;
          continue;
        }
        presence = false;
      }
      if (!bits) t0 = t;
      v += r.get(t + sample) * 2 ** bits;
      lastSlot = Math.max(up, t + (fast ? 6 : 60) * u);
      if (++bits === 8) {
        out.push({ start: t0, end: lastSlot, value: v, text: formatValue(v, 8, s.format), title: "" });
        bits = 0; v = 0;
      }
    }
    return out;
  },
};

export const DECODERS = { i2c, spi, uart, can, onewire, parallel, smartcard };

export function defaults(type) {
  const s = {};
  let w = 0;
  for (const f of DECODERS[type].settings) {
    if (f.type === "wire") s[f.key] = w++;
    else if (f.type === "wires") { s[f.key] = [0, 1, 2, 3]; w = 4; }
    else s[f.key] = f.def;
  }
  return s;
}

export function wiresOf(type, s) {
  const out = [];
  for (const f of DECODERS[type].settings) {
    if (f.type === "wire" && s[f.key] !== null && s[f.key] !== "" && s[f.key] !== undefined &&
        !(f.key === "enable" && s.enableActive === "Not used")) out.push(s[f.key]);
    if (f.type === "wires") out.push(...s[f.key]);
  }
  return [...new Set(out)];
}
