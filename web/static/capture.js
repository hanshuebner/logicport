// A capture is a list of runs: a sample value and how many samples it lasted.

export const WIRES = [...Array(32).keys()].map(i => `D${i}`).concat("CLK1", "CLK2");
export const NUM_WIRES = 34;

export class Capture {
  // lo holds D0-D31, hi has CLK1 in bit 0 and CLK2 in bit 1.
  constructor({ lo, hi, lengths, period, trigger = 0, lost = null, state = false, time = null }) {
    this.lo = Uint32Array.from(lo);
    this.hi = Uint8Array.from(hi);
    this.period = period;
    this.trigger = trigger;
    this.state = state;
    this.time = time;
    this.missing = lost || new Set(); // wires which were not captured
    this.starts = new Float64Array(lengths.length + 1);
    for (let i = 0; i < lengths.length; i++) this.starts[i + 1] = this.starts[i] + lengths[i];
    this.runs = lengths.length;
    this.total = this.starts[this.runs];
    this.cache = new Map();
  }

  runAt(sample) {
    let a = 0, b = this.runs - 1;
    while (a < b) {
      const m = (a + b + 1) >> 1;
      if (this.starts[m] <= sample) a = m; else b = m - 1;
    }
    return a;
  }

  bitInRun(run, wire) {
    return wire < 32 ? (this.lo[run] >>> wire) & 1 : (this.hi[run] >>> (wire - 32)) & 1;
  }

  bit(sample, wire) {
    return this.bitInRun(this.runAt(sample), wire);
  }

  // The value of a group, wires[0] is the least significant bit.
  valueInRun(run, wires) {
    let v = 0n, low = 0;
    if (wires.length <= 31) {
      for (let i = 0; i < wires.length; i++) low |= this.bitInRun(run, wires[i]) << i;
      return low >>> 0;
    }
    for (let i = 0; i < wires.length; i++) if (this.bitInRun(run, wires[i])) v |= 1n << BigInt(i);
    return Number(v);
  }

  // Start samples of the stretches in which the wires keep their value.
  changes(wires) {
    const key = wires.join();
    let c = this.cache.get(key);
    if (c) return c;
    let lo = 0, hi = 0;
    for (const w of wires) if (w < 32) lo |= 1 << w; else hi |= 1 << (w - 32);
    lo >>>= 0;
    const runs = [];
    for (let i = 0; i < this.runs; i++)
      if (!i || ((this.lo[i] ^ this.lo[i - 1]) & lo) || ((this.hi[i] ^ this.hi[i - 1]) & hi)) runs.push(i);
    c = { runs: Uint32Array.from(runs), at: Float64Array.from(runs, r => this.starts[r]) };
    this.cache.set(key, c);
    return c;
  }

  // Transitions of a wire: positions, and the level from there on.
  edges(wire) {
    const key = "e" + wire;
    let e = this.cache.get(key);
    if (!e) {
      const c = this.changes([wire]);
      const at = [], level = [];
      for (let i = 1; i < c.runs.length; i++) { at.push(c.at[i]); level.push(this.bitInRun(c.runs[i], wire)); }
      e = { at, level, initial: this.runs ? this.bitInRun(0, wire) : 0 };
      this.cache.set(key, e);
    }
    return e;
  }
}

// The first index with a[i] >= x.
export function lowerBound(a, x) {
  let lo = 0, hi = a.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < x) lo = m + 1; else hi = m; }
  return lo;
}

// ---- formats

export const FORMATS = ["Binary", "Decimal", "Hex", "ASCII", "Signed"];

export function ascii(v) {
  if (v === 9) return "TB"; if (v === 10) return "LF"; if (v === 13) return "CR"; if (v === 32) return "SP";
  if ((v > 32 && v < 127) || (v >= 160 && v < 256)) return String.fromCharCode(v);
  return String(v).padStart(3, "0");
}

export function formatValue(v, bits, format) {
  switch (format) {
    case "Binary": return v.toString(2).padStart(bits, "0") + "b";
    case "Decimal": return v.toString();
    case "ASCII": return ascii(Number(v));
    case "Signed": {
      const b = BigInt(v);
      return (bits && b >> BigInt(bits - 1) & 1n ? b - (1n << BigInt(bits)) : b).toString();
    }
    default: return v.toString(16).toUpperCase().padStart(Math.ceil(bits / 4), "0") + "h";
  }
}

export function parseValue(text) {
  const t = String(text).trim();
  if (/^[0-9a-f]+h$/i.test(t)) return parseInt(t, 16);
  if (/^0x[0-9a-f]+$/i.test(t)) return parseInt(t.slice(2), 16);
  if (/^[01]+b$/i.test(t)) return parseInt(t, 2);
  if (/^\d+$/.test(t)) return parseInt(t, 10);
  return NaN;
}

const SI = [[1e9, "G"], [1e6, "M"], [1e3, "k"], [1, ""], [1e-3, "m"], [1e-6, "µ"], [1e-9, "n"], [1e-12, "p"]];

export function si(value, unit, digits = 6) {
  if (!isFinite(value)) return "N/A";
  if (value === 0) return "0 " + unit;
  const a = Math.abs(value);
  const [f, p] = SI.find(([f]) => a >= f * 0.9999999) || SI[SI.length - 1];
  return `${+(value / f).toPrecision(digits)} ${p}${unit}`;
}

export function parseTime(text) {
  const m = /^\s*([-+]?[\d.]+(?:e[-+]?\d+)?)\s*(ps|ns|us|µs|ms|s)?\s*$/i.exec(text);
  if (!m) return NaN;
  return parseFloat(m[1]) * { ps: 1e-12, ns: 1e-9, us: 1e-6, "µs": 1e-6, ms: 1e-3, s: 1 }[(m[2] || "s").toLowerCase()];
}
