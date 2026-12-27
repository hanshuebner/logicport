// The project: everything a user sets up, apart from the captured data.

import { NUM_WIRES, WIRES, Capture, parseValue, parseTime, formatValue } from "./capture.js";
import { DECODERS, defaults, wiresOf } from "./decoders.js";

export const CURSORS = ["A", "B", "C", "D", "E", "F"];
export const RATES = [1e3, 2e3, 5e3, 1e4, 2e4, 5e4, 1e5, 2e5, 5e5, 1e6, 2e6, 5e6, 1e7, 2e7, 5e7, 1e8, 2e8, 5e8];
export const COMBINATIONS = ["immediate", "A", "B", "A or B", "A and B", "A then B"];

const fill = (n, f) => Array.from({ length: n }, (_, i) => f(i));

export const newLevel = () => ({
  useEdge: false, edge: fill(NUM_WIRES, () => ""),
  usePattern: false, pattern: fill(NUM_WIRES, () => "X"), when: "true",
  useValue: false, valueGroup: "", valueOp: "=", valueLow: "0", valueHigh: "0",
  useDuration: false, durationOp: ">", durationLow: "1 µs", durationHigh: "2 µs", durationUnit: "s",
  count: 1, consecutive: false, prequalify: false,
});

export function newProject() {
  return {
    version: 1,
    name: "New",
    signals: fill(NUM_WIRES, i => (i < 32 ? `Data${i}` : `Clock${i - 31}`)),
    groups: [{ name: "Data[31..0]", wires: fill(32, i => i), format: "Hex", style: "Bus" }],
    rows: [{ wire: 32 }, { wire: 33 }, { group: 0, expanded: true }],
    sample: {
      mode: "timing", rate: 1e8, threshold: 1.4, pretrigger: 50, clock: "CLK1", clockEdge: "rising", clockDelay: 0,
      clockRate: 1e7, qualifier: "off", compress: true, onlyShown: true,
      preLimit: 1, usePreLimit: true, postLimit: 2, usePostLimit: true,
    },
    inverted: fill(NUM_WIRES, () => false),
    trigger: { combine: "immediate", A: newLevel(), B: newLevel() },
    cursors: { A: -100, B: 100, C: null, D: null, E: null, F: null },
    tracks: { A: "", B: "", C: "", D: "", E: "", F: "" },
    measurements: [
      { type: "frequency", wire: 32, x: "A", y: "B" }, { type: "interval", wire: 0, x: "A", y: "B" },
      { type: "transitions", wire: 0, x: "A", y: "B" }, { type: "duty", wire: 32, x: "A", y: "B" }],
    options: { snap: true, showSamples: false, graticule: true, showTrigger: true, relative: "trigger", stateAll: false,
      valueColumns: ["A", ""] },
    save: { on: false, kind: "project", name: "acquisition" },
    notes: "",
  };
}

// Take a stored project; anything it lacks gets its default.
export function loadProject(data) {
  const merge = (def, v) => {
    if (v === undefined || v === null && typeof def === "object" && def !== null) return def;
    if (Array.isArray(def) || typeof def !== "object" || def === null) return v;
    const out = { ...def };
    for (const k of Object.keys(def)) out[k] = merge(def[k], v[k]);
    return out;
  };
  if (typeof data !== "object" || !data || data.version !== 1) throw new Error("not a project of this program");
  const p = merge(newProject(), data);
  for (const c of CURSORS) p.cursors[c] = data.cursors?.[c] ?? null;
  p.groups = p.groups.filter(g => g.decoder ? DECODERS[g.decoder] : Array.isArray(g.wires))
    .map(g => (g.decoder ? { ...g, settings: { ...defaults(g.decoder), ...g.settings } } : g));
  p.rows = p.rows.filter(r => (r.group !== undefined ? p.groups[r.group] : r.wire >= 0 && r.wire < NUM_WIRES));
  return p;
}

// Bring the content of a vendor project into ours.
export function fromVendor(v, name) {
  const p = newProject();
  p.name = name;
  p.signals = v.signals.map((s, i) => s || WIRES[i]);
  p.groups = v.groups;
  p.rows = v.rows;
  p.notes = v.notes;
  p.measurements = v.measurements;
  p.tracks = v.tracks;
  Object.assign(p.sample, v.sample, { mode: v.state ? "state" : "timing", threshold: v.threshold, pretrigger: v.pretrigger,
    clock: v.clock, clockEdge: v.clockEdge, clockRate: v.clockRate || 1e7 });
  if (v.capture && !v.state) {
    const rate = Math.round(1 / v.capture.period);
    if (RATES.includes(rate)) p.sample.rate = rate;
  }
  v.inverted.forEach((x, i) => { if (i < NUM_WIRES) p.inverted[i] = x; });
  p.trigger = { combine: v.combine, A: { ...newLevel(), ...v.levels[0] }, B: { ...newLevel(), ...v.levels[1] } };
  if (v.capture) v.cursors.slice(0, 6).forEach((c, i) => { p.cursors[CURSORS[i]] = isFinite(c) ? c - v.capture.trigger : null; });
  return p;
}

export const groupWires = g => (g.decoder ? wiresOf(g.decoder, g.settings) : g.wires);

// The rows on display, with the wires of expanded groups.
export function displayRows(p) {
  const out = [];
  p.rows.forEach((r, row) => {
    if (r.group === undefined) { out.push({ kind: "wire", wire: r.wire, row, color: r.color }); return; }
    const group = p.groups[r.group];
    out.push({ kind: "group", group, index: r.group, row, expanded: r.expanded, height: r.height, color: r.color });
    if (r.expanded) for (const wire of group.highestFirst ? groupWires(group).toReversed() : groupWires(group)) out.push({ kind: "child", wire, row, color: r.color });
  });
  return out;
}

export function shownWires(p) {
  const s = new Set();
  for (const r of p.rows) for (const w of r.group !== undefined ? groupWires(p.groups[r.group]) : [r.wire]) s.add(+w);
  return s;
}

const mask = (n, f) => { let m = 0; for (let i = 0; i < n; i++) if (f(i)) m += 2 ** i; return m; };

export const usesLevel = (combine, l) => combine.split(" ").includes(l);

// The wires of a value term need an ascending order, so that the channels form the number.
export function valueTerm(p, t) {
  const g = p.groups.find(g => g.name === t.valueGroup && !g.decoder);
  if (!g) throw new Error("the value term needs a group");
  if (g.wires.some((w, i) => i && w <= g.wires[i - 1]))
    throw new Error(`the channels of ${g.name} are not in ascending order, which a value term needs`);
  const spread = text => {
    const v = parseValue(text);
    if (!(v >= 0) || v >= 2 ** g.wires.length) throw new Error(`"${text}" is not a value of ${g.name}`);
    return mask(g.wires.length, () => false) + g.wires.reduce((m, w, i) => m + (Math.floor(v / 2 ** i) % 2 ? 2 ** w : 0), 0);
  };
  const two = t.valueOp === "in" || t.valueOp === "not in";
  return { mask: g.wires.reduce((m, w) => m + 2 ** w, 0), op: t.valueOp, low: spread(t.valueLow), high: two ? spread(t.valueHigh) : 0 };
}

function levelSettings(p, t) {
  const out = { count: +t.count || 1, consecutive: t.consecutive, prequalify: t.prequalify };
  if (t.useEdge) {
    out.useEdge = true;
    out.rising = mask(NUM_WIRES, i => t.edge[i] === "r" || t.edge[i] === "b");
    out.falling = mask(NUM_WIRES, i => t.edge[i] === "f" || t.edge[i] === "b");
  }
  if (t.usePattern) {
    out.usePattern = true;
    out.pattern = { mask: mask(NUM_WIRES, i => t.pattern[i] !== "X"), value: mask(NUM_WIRES, i => t.pattern[i] === "1"), when: t.when };
  }
  if (t.useValue) { out.useValue = true; out.value = valueTerm(p, t); }
  if (t.useDuration) {
    const read = x => (t.durationUnit === "s" ? parseTime(x) : +x);
    const low = read(t.durationLow), high = read(t.durationHigh);
    if (!(low > 0) || (t.durationOp === "in" && !(high >= low))) throw new Error("the trigger duration is not valid");
    out.useDuration = true;
    out.duration = { op: t.durationOp, low, high: high || low, unit: t.durationUnit };
  }
  return out;
}

// What the server needs to start an acquisition.
export function acquisitionSettings(p) {
  const s = p.sample, wires = shownWires(p), used = l => usesLevel(p.trigger.combine, l);
  for (const l of ["A", "B"]) {
    if (!used(l)) continue;
    const t = p.trigger[l];
    for (let i = 0; i < NUM_WIRES; i++) if ((t.useEdge && t.edge[i]) || (t.usePattern && t.pattern[i] !== "X")) wires.add(i);
    if (t.useValue) p.groups.find(g => g.name === t.valueGroup)?.wires?.forEach(w => wires.add(w));
  }
  const limits = {};
  if (s.usePreLimit && s.preLimit > 0) limits.prefill = s.preLimit;
  if (s.usePostLimit && s.postLimit > 0) limits.postfill = s.postLimit;
  return {
    limits,
    settings: {
      mode: s.mode, rate: s.rate, clock: s.clock, clockEdge: s.clockEdge, clockDelay: s.clockDelay, clockRate: s.clockRate,
      qualifier: s.qualifier, compress: s.compress, enabled: mask(NUM_WIRES, i => !s.onlyShown || wires.has(i)),
      inverted: mask(NUM_WIRES, i => p.inverted[i]), threshold: s.threshold, pretrigger: s.pretrigger,
      trigger: { combine: p.trigger.combine, A: used("A") ? levelSettings(p, p.trigger.A) : {}, B: used("B") ? levelSettings(p, p.trigger.B) : {} },
    },
  };
}

// ---- captures

export function captureFromServer(c) {
  const enabled = BigInt(c.enabled), lost = new Set();
  for (let i = 0; i < NUM_WIRES; i++) if (!(enabled >> BigInt(i) & 1n)) lost.add(i);
  return new Capture({ ...c, lost });
}

export const packCapture = c => ({
  lo: [...c.lo], hi: [...c.hi], lengths: Array.from({ length: c.runs }, (_, i) => c.starts[i + 1] - c.starts[i]),
  period: c.period, trigger: c.trigger, state: c.state, time: c.time, lost: [...c.missing],
});

export const unpackCapture = d => new Capture({ ...d, lost: new Set(d.lost) });

// Data for setting up signals before the first acquisition.
export function sampleCapture() {
  const lo = [], hi = [], lengths = [];
  for (let i = 0; i < 2048; i++) {
    lo.push(((i >> 1) * 0x01010101 ^ (i >> 5) * 0x00110000) >>> 0);
    hi.push(i & 1);
    lengths.push(5);
  }
  return new Capture({ lo, hi, lengths, period: 1e-8, trigger: 5120 });
}

// ---- interpretations and tables

export class Interpreter {
  constructor() { this.cache = new Map(); }

  // Annotations of a group, sorted by start.
  get(cap, p, g) {
    const s = g.settings, uses = [s.sync, s.cursor].includes("Cursor") || s.sync === "Cursor";
    const at = c => (p.cursors[c] ?? 0) + cap.trigger;
    const key = JSON.stringify([g.decoder, s, uses ? at(s.cursor) : 0]);
    let e = this.cache.get(g.name);
    if (!e || e.cap !== cap || e.key !== key) {
      let list = [], error = "";
      if (wiresOf(g.decoder, s).some(w => cap.missing.has(+w))) error = "not captured";
      else try { list = DECODERS[g.decoder].decode(cap, s, at); } catch (x) { error = String(x.message || x); console.error(x); }
      e = { cap, key, list, error };
      this.cache.set(g.name, e);
    }
    return e;
  }
}

// The annotation at a position, or null.
export function annotationAt(list, pos) {
  let a = 0, b = list.length;
  while (a < b) { const m = (a + b) >> 1; if (list[m].start <= pos) a = m + 1; else b = m; }
  const x = list[a - 1];
  return x && pos < x.end ? x : null;
}

export function valueText(cap, p, interp, row, pos) {
  if (pos < 0 || pos >= cap.total) return "";
  if (row.kind !== "group") return cap.missing.has(row.wire) ? "–" : String(cap.bit(pos, row.wire));
  const g = row.group;
  if (g.decoder) return annotationAt(interp.get(cap, p, g).list, pos)?.text ?? "";
  if (g.wires.some(w => cap.missing.has(w))) return "–";
  return formatValue(cap.valueInRun(cap.runAt(pos), g.wires), g.wires.length, g.format);
}

// Positions at which anything on display changes.
export function statePositions(cap, p, interp) {
  const rows = displayRows(p), wires = [...shownWires(p)].filter(w => !cap.missing.has(w)).sort((a, b) => a - b);
  const s = new Set(cap.changes(wires).at);
  s.add(cap.trigger);
  for (const r of rows) {
    if (r.kind !== "group" || !r.group.decoder) continue;
    for (const a of interp.get(cap, p, r.group).list) {
      s.add(Math.max(0, Math.round(a.start)));
      if (a.end < cap.total) s.add(Math.round(a.end));
    }
  }
  return Float64Array.from(s).sort();
}

export function csv(cap, p, interp, { all = false, time = false, from = 0, to = cap.total, max = 1e6 } = {}) {
  const rows = displayRows(p), q = x => `"${String(x).replaceAll('"', '""')}"`;
  const head = [["SamplePeriod", "TriggerSample", "CompressedData"], [cap.period, cap.trigger, all ? 0 : -1],
    [time ? "Time" : "SampleNumber", ...rows.map(r => (r.kind === "group" ? r.group.name : p.signals[r.wire]))]];
  const lines = head.map(l => l.map(q).join());
  const add = at => lines.push([time ? ((at - cap.trigger) * cap.period).toPrecision(9) : at, ...rows.map(r => valueText(cap, p, interp, r, at))].map(q).join());
  if (all) {
    if (to - from > max) throw new Error(`${to - from} samples are too many for a list, export unique states`);
    for (let i = Math.ceil(from); i < to; i++) add(i);
  } else for (const at of statePositions(cap, p, interp)) if (at >= from && at < to) add(at);
  return lines.join("\r\n") + "\r\n";
}
