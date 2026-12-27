// Import of the vendor software's project files (.LPF).

import { Capture, NUM_WIRES, si } from "./capture.js";
import { defaults } from "./decoders.js";

const FMT = ["Binary", "Decimal", "Hex", "ASCII", "Signed"];
const TYPES = ["frequency", "period", "interval", "rate", "transitions", "cycles", "duty", "nduty", "pwidth", "nwidth"];
const time = (x, unit) => (unit === "1" ? String(+x) : si(+x, "s"));
const CUR = ["A", "B", "C", "D", "E", "F"];
const bool = x => x === "True";

function interpreter(type, wires, p) {
  const w = wires.split(",").map(Number);
  const s = k => ({ ...defaults(k) });
  const sync = (o, q) => Object.assign(o, {
    enableActive: ["Active low", "Active high", "Not used"][+q[0]] || "Not used",
    order: bool(q[2]) ? "MSB first" : "LSB first", mode: defaults("spi").mode, glitch: bool(q[4]), glitchTime: +q[5],
    sync: ["Enable", "Cursor", "Clock break"][+q[6]], breakTime: +q[7], cursor: CUR[+q[8]] || "A", format: FMT[+q[9]],
    before: +q[11], after: +q[12], startBit: bool(q[15]),
  }, { mode: ["0: rising, idle low", "1: falling, idle low", "2: falling, idle high", "3: rising, idle high"][+q[3]] },
  bool(q[15]) ? { before: Math.max(0, q[11] - 1) } : {});
  switch (type) {
    case 0: return ["i2c", { ...s("i2c"), sda: w[0], scl: w[1], glitch: ["Off", "High speed (10 ns)", "Fast (50 ns)"][+p[0]] || "Off",
      format: FMT[+p[2]], commandFormat: FMT[+p[1]], commands: bool(p[3]), sync: ["Start condition", "Cursor"][+p[4]], cursor: CUR[+p[5]] }];
    case 1: return ["spi", sync({ ...s("spi"), data: w[0], clock: w[1], enable: w.length > 2 ? w[2] : null, bits: +p[1] }, p)];
    case 5: return ["parallel", sync({ ...s("parallel"), clock: w[0], enable: w[1], wires: w.slice(2).reverse(), words: +p[1] }, p)];
    case 2: return ["uart", { ...s("uart"), data: w[0], bits: +p[0], sense: bool(p[1]) ? "Positive" : "Negative",
      parity: ["None", "Odd", "Even", "Mark", "Space", "Ignore"][+p[2]], stop: String(+p[3] + 1), baud: +p[4], glitch: bool(p[5]),
      order: p[6] === "1" ? "LSB first" : "MSB first", format: FMT[+p[7]], sync: ["Frame break", "Cursor"][+p[9]], cursor: CUR[+p[10]] }];
    case 3: return ["smartcard", { ...s("smartcard"), data: w[0], convention: bool(p[1]) ? "Inverse" : "Direct", guard: String(+p[3] + 1),
      baud: +p[4], glitch: bool(p[5]), format: FMT[+p[7]], reportParity: bool(p[8]), sync: ["Frame break", "Cursor"][+p[9]], cursor: CUR[+p[10]] }];
    case 4: return ["can", { ...s("can"), data: w[0], baud: +p[0], dominant: ["Low", "High"][+p[1]], fieldFormat: FMT[+p[2]], format: FMT[+p[3]],
      samplePoint: +p[5] * 100, display: ["Interpreted", "Raw data", "Bit sequence"][+p[6]] }];
    case 6: return ["onewire", { ...s("onewire"), data: w[0], rate: bool(p[0]) ? "Overdrive" : "Standard", format: FMT[+p[1]],
      sync: ["Reset pulse", "Cursor"][+p[2]], cursor: CUR[+p[3]] }];
  }
  return null;
}

export function parseLPF(text) {
  const lines = text.split(/\r\n|\r|\n/);
  if (!lines[0].startsWith("Version\x11")) throw new Error("not a LogicPort project file");
  const all = {}, one = k => (all[k] ? all[k][0] : []);
  const lo = [], hi = [], lengths = [], missing = new Set();
  let notes = null;
  for (const line of lines) {
    if (notes !== null) { notes += "\n" + line; continue; }
    if (/^\s+[01U],/.test(line)) {
      const f = line.trim().split(",");
      let a = 0, h = 0;
      for (let i = 0; i < NUM_WIRES; i++) {
        if (f[i] === "U") missing.add(i);
        else if (f[i] === "1") { if (i < 32) a |= 1 << i; else h |= 1 << (i - 32); }
      }
      lo.push(a >>> 0); hi.push(h); lengths.push(+f[NUM_WIRES]);
      continue;
    }
    const f = line.split("\x11");
    if (f[0] === "NotesString/") { notes = f.slice(1).join("\x11"); continue; }
    (all[f[0]] ||= []).push(f.slice(1));
  }
  const sd = one("SampleData");
  let period = +one("AcquiredSamplePeriod")[0];
  const state = one("AcquiredSampleMode")[0] !== "1" && !bool(one("TimingMode")[0] || "True");
  if (state) period = 1 / +one("StateClockRate")[0];
  const capture = lengths.length ? new Capture({ lo, hi, lengths, period, trigger: +sd[2], lost: missing, state }) : null;

  const signals = one("Signals").slice(0, NUM_WIRES);
  const groups = [], place = []; // place: from their numbering of groups to ours
  for (const g of all.Group || []) {
    const base = { name: g[0], format: FMT[+g[2]] || "Hex" };
    const type = +g[9];
    const it = g[0] && g[9] !== "" && type >= 0 ? interpreter(type, g[6], g.slice(10)) : null;
    if (it) place.push(groups.push({ ...base, decoder: it[0], settings: it[1] }) - 1);
    else if (g[0] && g[6]) place.push(groups.push({ ...base, wires: g[6].split(",").map(Number), style: +g[8] ? "Analog" : "Bus" }) - 1);
    else place.push(-1);
  }
  const rows = [];
  (all.Row || []).forEach((r, i) => {
    if (r[2] !== "-1") return; // shown because its group is expanded
    if (r[6] !== "2") { rows.push({ wire: +r[0] }); return; }
    const g = groups[place[+r[0]]];
    if (!g) return;
    rows.push({ group: place[+r[0]], expanded: bool(r[1]) });
    const first = all.Row.find(c => +c[2] === i + 1 && c[6] === "1");
    if (first && g.wires?.length > 1) g.highestFirst = +first[0] === g.wires.at(-1);
  });
  const list = (key, n) => ((all[key] || []).find(x => x[0] === String(n)) || []).slice(1, NUM_WIRES + 1).map(Number);
  const level = i => {
    const p = list("Pattern", i), e = list("Edge", i), at = (k, d) => one(k)[i] ?? d;
    return {
      pattern: Array.from({ length: NUM_WIRES }, (_, w) => ["X", "0", "1"][p[w] || 0]),
      edge: Array.from({ length: NUM_WIRES }, (_, w) => ["", "r", "f", "b"][e[w] || 0]),
      useEdge: at("EdgeTerm") === "1", usePattern: at("PatternTerm") === "1",
      count: +(at("EdgeTerm") === "1" ? at("EdgeCount", 1) : at("PatternCount", 1)) || 1,
      consecutive: (at("EdgeTerm") === "1" ? at("EdgeCountMode") : at("PatternCountMode")) === "1",
      useValue: at("RangeTerm") === "1", valueGroup: groups[place[+at("RangeGroup", -1)]]?.name || "",
      valueOp: ["=", "!=", ">", "<", "in", "not in"][+at("RangeMode", 0)] || "=", valueLow: at("RangeLeft", "0"), valueHigh: at("RangeRight", "0"),
      useDuration: at("DurationTerm") === "1", durationOp: ["=", ">", "<", "in"][+at("DurationMode", 0)] || "=",
      durationUnit: at("DurationUnits") === "1" ? "samples" : "s",
      durationLow: time(at("DurationLeft", "1E-6"), at("DurationUnits")), durationHigh: time(at("DurationRight", "2E-6"), at("DurationUnits")),
      when: ["true", "false", "entered", "exited"][+at("PatternMode", 0)], prequalify: bool(at("Prequalify")),
    };
  };
  const cv = one("ControlValues");
  const type = one("MeasurementType"), left = one("MeasurementLeftTerm"), right = one("MeasurementRightTerm"), points = ["T", "R", ...CUR];
  const seconds = key => +one(key)[0] || 0;
  return {
    capture, signals, groups, rows, notes: (notes ?? "").replace(/\x11\/\s*$/, "").trim(),
    cursors: one("CursorOffsetSamples").map(x => +sd[2] + +x),
    view: { offset: seconds("ReferenceOffset"), division: seconds("ScaleFactor"), left: one("ReferencePosition")[0] === "0" },
    combine: ["immediate", "A", "B", "A or B", "A and B", "A then B"][+one("CombineMode")[0]] || "A",
    levels: [level(0), level(1)], threshold: +cv[3], pretrigger: +cv[2],
    measurements: [0, 1, 2, 3].map(i => ({ type: TYPES[+type[i]] || "interval", wire: Math.min(33, +cv[4 + i] || 0), x: points[+left[i]] || "A", y: points[+right[i]] || "B" })),
    tracks: Object.fromEntries(CUR.map((c, i) => [c, CUR[+one("CursorInterlock")[i]] || ""])),
    sample: {
      clockDelay: [-1, 0, 1][Math.min(2, +one("StateClockDelay")[0])] ?? 0,
      qualifier: bool(one("QualifyStateSampling")[0]) ? ["low", "high"][+one("QualifierPolarity")[0]] : "off",
      usePreLimit: seconds("PrefillTimeout") > 0, preLimit: seconds("PrefillTimeout") || 2,
      usePostLimit: seconds("PostfillTimeout") > 0, postLimit: seconds("PostfillTimeout") || 2,
    },
    inverted: one("InvertedChannelList").map(bool),
    state: !bool(one("TimingMode")[0] || "True"), clockRate: +one("StateClockRate")[0],
    clock: ["CLK1", "CLK2"][+one("StateClockSelect")[0]] || "CLK1", clockEdge: ["rising", "falling"][+one("StateClockPolarity")[0]] || "rising",
  };
}
