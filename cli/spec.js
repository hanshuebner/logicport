// What to capture and what to expect, from the texts of the command line.

import { WIRES, parseTime, parseValue, si } from "../web/static/capture.js";
import { DECODERS, defaults } from "../web/static/decoders.js";
import { SettingsError } from "../web/static/analyzer.js";

const bad = m => { throw new SettingsError(m); };
const sum = (wires, f = () => true) => wires.reduce((m, w, i) => m + (f(i) ? 2 ** w : 0), 0);

export function frequency(text) {
  const m = /^([\d.]+)\s*([kMG]?)(Hz)?$/i.exec(text);
  return m ? +m[1] * { "": 1, k: 1e3, m: 1e6, g: 1e9 }[m[2].toLowerCase()] : bad(`"${text}" is not a frequency`);
}
export const seconds = text => { const t = parseTime(text); return t >= 0 ? +t.toPrecision(12) : bad(`"${text}" is not a time, such as 10us or 2s`); };

export class Names {
  // names: "CS=D13,DATA=D0-D7", lowest bit first
  constructor(names = []) {
    this.map = new Map(WIRES.map((w, i) => [w, [i]]));
    this.given = [];
    for (const part of names.flatMap(n => n.split(","))) {
      const m = /^([\w.\/#+-]+)=(.+)$/.exec(part.trim()) || bad(`"${part}" is not NAME=CONTACT`);
      const wires = m[2].split("+").flatMap(x => this.range(x));
      this.map.set(m[1], wires);
      this.given.push([m[1], wires]);
    }
  }
  range(text) {
    const m = /^(D\d+)-(D\d+)$/i.exec(text);
    if (!m) return this.wires(text);
    const [a, b] = [this.wire(m[1]), this.wire(m[2])], step = a <= b ? 1 : -1;
    return Array.from({ length: Math.abs(b - a) + 1 }, (_, i) => a + i * step);
  }
  wires(text) { return this.map.get(text) || this.map.get(text.toUpperCase()) || (/^D\d+-D\d+$/i.test(text) ? this.range(text) : bad(`there is no signal "${text}"`)); }
  wire(text) { const w = this.wires(text); return w.length === 1 ? w[0] : bad(`"${text}" has more than one line`); }
  of(wire) { return this.given.find(([, w]) => w.length === 1 && w[0] === wire)?.[0] || WIRES[wire]; }
}

const EDGES = { rise: "r", rising: "r", fall: "f", falling: "f", edge: "b", any: "b" };

// "CS=fall", "DATA=0x1F,WR=0", "RESET=0 for >10ms"
export function triggerLevel(text, names) {
  const [, terms, duration] = /^(.*?)(?:\s+for\s+(.+))?$/.exec(text.trim());
  const level = {}, wires = new Set();
  let mask = 0, value = 0;
  for (const term of terms.split(",")) {
    const m = /^\s*([^=]+?)\s*=\s*(\S+)\s*$/.exec(term) || bad(`"${term}" is not SIGNAL=VALUE, SIGNAL=rise, SIGNAL=fall or SIGNAL=edge`);
    const on = names.wires(m[1]), edge = EDGES[m[2].toLowerCase()];
    on.forEach(w => wires.add(w));
    if (edge) {
      level.useEdge = true;
      if (edge !== "f") level.rising = (level.rising || 0) + sum(on);
      if (edge !== "r") level.falling = (level.falling || 0) + sum(on);
    } else {
      const v = parseValue(m[2]);
      if (!(v >= 0 && v < 2 ** on.length)) bad(`"${m[2]}" is not a value of ${m[1]}`);
      if (on.some(w => Math.floor(mask / 2 ** w) % 2)) bad(`${m[1]} has two values`);
      mask += sum(on);
      value += sum(on, i => Math.floor(v / 2 ** i) % 2);
    }
  }
  if (mask) { level.usePattern = true; level.pattern = { mask, value, when: level.useEdge || duration ? "true" : "entered" }; }
  if (duration) {
    if (level.useEdge) bad("a duration needs values, not edges");
    const m = /^([<>])\s*(.+)$/.exec(duration), r = /^(.+)\.\.(.+)$/.exec(duration);
    if (!m && !r) bad(`"${duration}" is not a duration, such as >10us, <1ms or 5us..10us`);
    level.useDuration = true;
    level.duration = m ? { op: m[1], low: seconds(m[2]), unit: "s" } : { op: "in", low: seconds(r[1]), high: seconds(r[2]), unit: "s" };
  }
  return { level, wires: [...wires] };
}

// "NAME=TYPE:key=value,..." as a group of a project
export function decoder(text, names) {
  const m = /^(?:([\w-]+)=)?(\w+)(?::(.*))?$/.exec(text.trim()) || bad(`"${text}" is not NAME=TYPE:setting=value,...`);
  const [, name = m[2], type, rest = ""] = m, d = DECODERS[type] || bad(`there is no decoder "${type}", but ${Object.keys(DECODERS).join(", ")}`);
  const settings = defaults(type), set = new Set();
  for (const f of d.settings) if (f.optional) settings[f.key] = null;
  for (const part of rest.split(",").filter(Boolean)) {
    const p = /^\s*(\w+)\s*=\s*(.*?)\s*$/.exec(part), f = p && d.settings.find(f => f.key.toLowerCase() === p[1].toLowerCase());
    if (!f) bad(`"${part}" is not a setting of ${type}; there are ${d.settings.map(f => f.key).join(", ")}`);
    const v = p[2];
    set.add(f.key);
    if (f.type === "wire") settings[f.key] = names.wire(v);
    else if (f.type === "wires") settings[f.key] = v.split("+").flatMap(x => names.wires(x));
    else if (f.type === "select") settings[f.key] = f.options.find(o => o.toLowerCase() === v.toLowerCase()) ?? f.options.find(o => o.toLowerCase().startsWith(v.toLowerCase())) ?? bad(`${f.key} is one of: ${f.options.join(" | ")}`);
    else if (f.type === "check") settings[f.key] = /^(1|yes|true|on)$/i.test(v);
    else if (f.type === "time") settings[f.key] = seconds(v);
    else { const n = +v; if (!(n >= f.min && n <= f.max)) bad(`${f.key} is between ${f.min} and ${f.max}`); settings[f.key] = n; }
  }
  for (const f of d.settings) if (f.type.startsWith("wire") && !f.optional && !set.has(f.key)) bad(`${type} needs the setting ${f.key}`);
  if ("enableActive" in settings && settings.enable === null) {
    settings.enableActive = "Not used";
    if (!set.has("sync")) settings.sync = type === "parallel" ? "Cursor" : "Clock break"; // cursor A is at the trigger
  }
  return { name, decoder: type, settings };
}

// ---- expectations

const NUMBER = /^(0x[0-9a-f]+|[0-9a-f]+h|[01]+b)$/i;

function tokens(text) {
  const out = [];
  for (const m of text.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)) {
    if (m[1] !== undefined) for (const c of m[1].replace(/\\([nrt0\\"])/g, (_, x) => ({ n: "\n", r: "\r", t: "\t", 0: "\0" })[x] ?? x)) out.push({ value: c.charCodeAt(0) });
    else if (m[2] === "*") out.push({ any: true });
    else if (m[2] === "...") out.push({ gap: true });
    else out.push(NUMBER.test(m[2]) ? { text: m[2], value: parseValue(m[2]) } : { text: m[2] });
  }
  return out;
}

const fits = (t, a) => t.any || (t.text !== undefined && (a.text === t.text || (/h$/.test(a.text) && a.text.replace(/^0+(?=.*[0-9A-F]h)/, "") === `${t.text.toUpperCase().replace(/^0+(?=.)/, "")}h`))) || (t.value !== undefined && !a.command && !a.error && a.value !== undefined && Number(a.value) === t.value);

function matchFrom(ts, list, i) {
  for (let k = 0; k < ts.length; k++) {
    if (ts[k].gap) { const rest = ts.slice(k + 1); for (let j = i; j <= list.length; j++) if (matchFrom(rest, list, j)) return true; return false; }
    if (i >= list.length || !fits(ts[k], list[i])) return false;
    i++;
  }
  return true;
}

const MEASURES = {
  frequency: ["Hz", w => (w.rises > 1 ? (w.rises - 1) / (w.lastRise - w.firstRise) : NaN)], duty: ["", w => w.duty], rises: ["", w => w.rises], falls: ["", w => w.falls],
  high: ["s", w => w.high], low: ["s", w => w.low], shortest: ["s", w => w.shortest], first: ["s", w => w.first],
};

// Lines that switch together can differ by a sample or two, so what triggers can come just before the trigger.
export const onset = cap => cap.trigger - (cap.state ? 0 : cap.period < 3e-9 ? 3 : 2);

// Facts on one line after the trigger; times are in seconds.
export function lineFacts(cap, wire) {
  const { at, level, initial } = cap.edges(wire), T = onset(cap), unit = cap.state ? 1 : cap.period, t = x => Math.max(0, x - cap.trigger) * unit;
  const f = { rises: 0, falls: 0, first: NaN, high: NaN, low: NaN, shortest: NaN, duty: NaN }, widths = [[], []];
  let highTime = 0;
  for (let i = 0; i < at.length; i++) {
    if (at[i] < T) continue;
    if (level[i]) { f.rises++; f.firstRise ??= t(at[i]); f.lastRise = t(at[i]); } else f.falls++;
    if (Number.isNaN(f.first)) f.first = t(at[i]);
    if (i + 1 < at.length) widths[level[i]].push(at[i + 1] - at[i]);
  }
  for (let i = -1; i < at.length; i++) if (i < 0 ? initial : level[i]) highTime += Math.max(0, (at[i + 1] ?? cap.total) - Math.max(T, i < 0 ? 0 : at[i]));
  f.duty = highTime / (cap.total - T);
  const min = a => (a.length ? a.reduce((x, y) => Math.min(x, y)) * unit : NaN);
  f.high = min(widths[1]); f.low = min(widths[0]); f.shortest = min([...widths[0], ...widths[1]]);
  return f;
}

// "flash: 9F * 12", "^" starts at the first value, or "frequency(CLK1)=9.9M..10.1M"
export function expectation(text, names, groups) {
  const m = /^\s*(\w+)\(([^)]+)\)\s*(=|<|>)\s*(.+?)\s*$/.exec(text);
  if (m) {
    const [unit, measure] = MEASURES[m[1]] || bad(`there is no measurement "${m[1]}", but ${Object.keys(MEASURES).join(", ")}`), wire = names.wire(m[2]);
    const read = x => { const v = unit === "Hz" ? frequency(x) : unit === "s" ? seconds(x) : +x; return Number.isNaN(v) ? bad(`"${x}" is not a number`) : v; };
    const r = m[3] === "=" ? m[4].split("..") : null, [low, high] = r ? [read(r[0]), read(r[1] ?? r[0])] : m[3] === "<" ? [-Infinity, read(m[4])] : [read(m[4]), Infinity];
    return { text, wires: [wire], test: cap => { const v = measure(lineFacts(cap, wire)); return { ok: v >= low && v <= high, got: Number.isNaN(v) ? "nothing to measure" : unit ? si(v, unit) : +v.toPrecision(6) }; } };
  }
  const d = /^\s*([\w-]+)\s*:\s*(\^)?\s*(.*)$/.exec(text) || bad(`"${text}" is not DECODER: VALUES or MEASUREMENT(SIGNAL)=RANGE`);
  const group = groups.find(g => g.name === d[1]) || bad(`there is no decoder named "${d[1]}"`), ts = tokens(d[3]);
  if (!ts.length) bad(`"${text}" expects nothing`);
  return { text, group, wires: [], test: (cap, lists) => {
    const list = lists.get(group).filter(a => a.start >= onset(cap)), last = d[2] ? 0 : list.length;
    for (let i = 0; i <= last; i++) if (matchFrom(ts, list, i)) return { ok: true };
    return { ok: false, got: list.length ? list.slice(0, Math.max(16, ts.length + 4)).map(a => a.text).join(" ") : "nothing decoded after the trigger" };
  } };
}

// Signs of trouble with the signals, not with what they say.
export function warnings(cap, wires, names) {
  const out = [];
  for (const w of wires) {
    const { at } = cap.edges(w), widths = at.slice(1).map((x, i) => x - at[i]);
    if (widths.length < 20) continue;
    const sorted = widths.toSorted((a, b) => a - b), typical = sorted[sorted.length >> 1], name = names.of(w);
    if (cap.state) continue;
    if (sorted[Math.floor(sorted.length * 0.1)] < 2) { out.push(`${name} has pulses of a single sample: use a higher sample rate`); continue; }
    const regular = widths.filter(x => Math.abs(x - typical) <= Math.max(1, typical * 0.25)).length / widths.length;
    const short = widths.filter(x => x < typical * 0.5).length;
    if (regular > 0.9 && short) out.push(`${name} is a clock with ${short} glitch${short > 1 ? "es" : ""}: shortest pulse ${si(sorted[0] * cap.period, "s", 3)}, usual ${si(typical * cap.period, "s", 3)}; check the ground wires and crosstalk`);
  }
  return out;
}
