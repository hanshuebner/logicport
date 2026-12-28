// Simulated signals in place of the LogicPort, to try the program without a device.

import { SettingsError } from "./analyzer.js";
import { defaults } from "./decoders.js";
import { newProject } from "./project.js";

const SLOTS = 2048, CLOCK = 1e6, PERIOD = 2e-3, SLOWEST = 20e-6;
const split = m => [m >>> 0, Math.floor(m / 2 ** 32) & 3];
const random = () => Math.floor(Math.random() * 256);

// Level changes of a serial line, as [time, level].
function uart(text, bit) {
  const out = [];
  let t = 0;
  for (const c of text) {
    const byte = c.charCodeAt(0);
    [0, ...Array.from({ length: 8 }, (_, k) => byte >> k & 1), 1].forEach((level, i) => out.push([t + i * bit, level]));
    t += (c === " " || c === "\r" ? 24 : 10.5) * bit;
  }
  return out;
}

function spi(data, half) {
  const clk = [[0, 0]], mosi = [], cs = [[0, 0]];
  let t = half;
  for (const byte of data) {
    for (let k = 7; k >= 0; k--) {
      mosi.push([t, byte >> k & 1]);
      clk.push([t + half, 1], [t + 2 * half, 0]);
      t += 2 * half;
    }
    t += 2 * half;
  }
  cs.push([t + half, 1]);
  return [cs, clk, mosi];
}

function i2c(address, data, half) {
  const scl = [[0, 1]], sda = [[0, 1], [half, 0]]; // start condition
  let t = 2 * half;
  for (const byte of [address << 1, ...data]) {
    scl.push([t, 0]);
    for (let k = 8; k >= 0; k--) {
      sda.push([t + half / 2, k ? byte >> (k - 1) & 1 : 0]);
      scl.push([t + half, 1], [t + 2 * half, 0]);
      t += 2 * half;
    }
  }
  sda.push([t + half / 2, 0], [t + 2 * half, 1]);
  scl.push([t + half, 1]);
  return [sda, scl];
}

// Level changes of D10 to D23 in a repeating period: I2C, serial, SPI, and a sine.
function scene() {
  const events = [], add = (wire, changes, at) => { for (const [t, level] of changes) events.push([at + t, wire, level]); };
  add(12, uart("Hello LogicPort\r\n", 1 / 115200), 100e-6);
  for (let n = 0; n < 4; n++) i2c(0x50 + n, [n * 16, 0xA5, random()], 1.25e-6).forEach((c, i) => add(10 + i, c, 50e-6 + n * 480e-6));
  for (let n = 0; n < 8; n++) spi([0x9F, n, random(), 0xFF], 250e-9).forEach((c, i) => add(13 + i, c, 20e-6 + n * 240e-6));
  for (let n = 0; n < 500; n++) {
    const v = Math.round(127.5 + 120 * Math.sin(2 * Math.PI * n / 125));
    for (let k = 0; k < 8; k++) events.push([n * 4e-6, 16 + k, v >> k & 1]);
  }
  return events.sort((a, b) => a[0] - b[0]);
}

// A project with interpreters for the signals, which triggers on the selection of the SPI device.
export function demoProject() {
  const p = newProject(), wires = (from, n) => Array.from({ length: n }, (_, i) => from + i);
  const decoder = (name, kind, settings) => ({ name, decoder: kind, settings: { ...defaults(kind), ...settings } });
  p.name = "Demo";
  Object.assign(p.signals, { 10: "SDA", 11: "SCL", 12: "TXD", 13: "CS", 14: "SCK", 15: "MOSI" });
  p.groups = [{ name: "Counter", wires: wires(0, 10), format: "Decimal", style: "Bus" }, decoder("Flash", "spi", { enable: 13, clock: 14, data: 15 }),
    decoder("I2C", "i2c", { sda: 10, scl: 11 }), decoder("Console", "uart", { data: 12, baud: 115200, format: "ASCII" }), { name: "Sine", wires: wires(16, 8), format: "Decimal", style: "Analog" }];
  p.rows = [{ wire: 32 }, ...p.groups.map((_, group) => ({ group, expanded: group > 0 && group < 4 }))];
  p.sample.rate = 1e7;
  p.trigger.combine = "A";
  p.trigger.A.useEdge = true;
  p.trigger.A.edge[13] = "f";
  p.cursors.A = 0; p.cursors.B = 160;
  p.notes = "Simulated signals. Try the trigger: click into the columns Pattern A and Edge A, then press Space.";
  return p;
}

export class DemoAnalyzer {
  constructor() { this.demo = true; this.serial = "demo"; this.threshold = this.settings = null; this.events = scene(); }

  async open() {}
  async close() {}
  async stop() { this.settings = null; }

  // Endless runs of [lo, hi, samples] from time t0. D0 to D9 count, CLK1 is their clock.
  * runs(t0, dt, enabled) {
    const [enabledLo, enabledHi] = split(enabled), base = Math.floor(t0 / PERIOD) * PERIOD;
    let lo = 0xF << 10, hi = 0, n = 0, tick = 0;
    dt = Math.min(dt, SLOWEST); // at low sample rates the signals slow down as well, to remain visible
    const until = t => { const s = Math.floor((t - t0) / dt), k = s - n; if (s <= n) return null; n = s; return [(lo & enabledLo) >>> 0, hi & enabledHi, k]; };
    for (let cycle = 0; ; cycle++) for (const [t, wire, level] of this.events) {
      const at = base + cycle * PERIOD + t;
      for (let c; (c = base + tick / CLOCK / 2) <= at; tick++) {
        const run = until(c);
        if (run) yield run;
        hi = tick & 1;
        lo = lo & ~0x3FF | tick >> 1 & 0x3FF;
      }
      const run = until(at);
      if (run) yield run;
      lo = lo & ~(1 << wire) | level << wire;
    }
  }

  async start(s, immediate = false) {
    const state = s.mode === "state", rate = state ? CLOCK : +s.rate;
    if (!(rate >= 1e3 && rate <= 500e6)) throw new SettingsError(`no sample rate of ${rate} Hz`);
    if (!s.enabled) throw new SettingsError("no channel is enabled");
    const { combine } = s.trigger;
    this.settings = { ...s, state, dt: 1 / rate, immediate: immediate || combine === "immediate", level: s.trigger[combine === "B" || combine === "A then B" ? "B" : "A"] };
    this.t0 = this.started ? Math.random() * PERIOD : 0; // the first acquisition shows the start of the text
    this.started = true;
    this.deadline = performance.now() + 150;
    this.threshold = s.threshold ?? 1.4;
    this.capture = this.acquire(false);
  }

  acquire(forced) {
    const s = this.settings, t = s.level || {}, compress = s.compress ?? true, slots = compress ? SLOTS / 2 : SLOTS;
    const pre = Math.floor(slots * (s.pretrigger ?? 50) / 100), p = t.usePattern ? t.pattern : { mask: 0, value: 0 };
    const mask = split(p.mask), value = split(p.value), rising = split(t.rising || 0), falling = split(t.falling || 0);
    const matches = w => mask.every((m, i) => ((w[i] ^ value[i]) & m) === 0);
    const runs = [];
    let at = null, before = null, seen = 0;
    for (const [lo, hi, k] of this.runs(this.t0, s.dt, s.enabled)) {
      const now = [lo, hi], n = compress ? k : Math.min(k, SLOTS);
      seen += n;
      if (at === null && before && runs.length >= pre) {
        let hit = matches(now);
        if (t.useEdge) hit &&= now.some((w, i) => (~before[i] & w & rising[i]) | (before[i] & ~w & falling[i]));
        else if (t.usePattern) hit &&= !matches(before);
        if (hit || s.immediate || forced) at = runs.length;
      }
      runs.push([lo, hi, n]);
      before = now;
      if (at === null && runs.length > pre) runs.shift();
      if (at !== null && runs.length >= slots) break;
      if (seen * Math.min(s.dt, SLOWEST) > 20 * PERIOD) { if (at === null) return null; break; }
    }
    return { lo: runs.map(r => r[0]), hi: runs.map(r => r[1]), lengths: runs.map(r => r[2]), trigger: runs.slice(0, at).reduce((n, r) => n + r[2], 0),
      period: s.dt, state: s.state, enabled: String(s.enabled), time: Date.now() / 1000 };
  }

  async phase() {
    const left = this.deadline - performance.now();
    return !this.capture ? "trigger" : left <= 0 ? "done" : left < 70 ? "postfill" : "prefill";
  }

  async advance() { this.capture ||= this.acquire(true); this.deadline = 0; }
  async readout() { return this.capture; }
  async setThreshold(volts) { this.threshold = volts; }
  async lines() { return [2 ** 32 + 0xFFFFFF, 2 ** 34 - 1]; }
  async frequency(channel) { return [channel, Math.round((channel === 32 ? CLOCK : channel < 10 ? CLOCK / 2 ** (channel + 1) : 0) / 10) * 10]; }
}
