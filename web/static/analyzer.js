// The LogicPort with all of its acquisition settings. web/analyzer.py is its counterpart in the server.

import { LogicPort, bytes, number, sleep } from "./logicport.js";

const ALL = 2 ** 34 - 1, MAX_COUNT = 1 << 20;
const STATE_IMAGES = { "-1": 1, 0: 5, 1: 0 }; // sample point before, at and after the clock edge
const RATES = new Map([[500e6, [0, 0]]]);
for (const [code, top] of [[0x01, 200e6], [0x11, 100e6], [0x21, 10e6], [0x31, 1e6], [0x41, 1e5], [0x51, 1e4], [0x61, 1e3]]) {
  RATES.set(top, [code, 0]);
  if (code !== 0x01 && code !== 0x61) { RATES.set(top / 2, [code, 0x11]); RATES.set(top / 5, [code, 0x44]); }
}
const LEVELS = { immediate: 0, A: 1, B: 2, "A or B": 3, "A and B": 4, "A then B": 5 };
const FPGA_START = 400, THRESHOLD_SETTLE = 250; // ms from an upload to the first sample, and after a change

export class SettingsError extends Error {}

const IDLE_LEVEL = [[0x18, [0]], [0x19, [0]], [0x0E, [0, 0, 0, 0]], [0x0A, [0, 0, 0, 0]], [0x14, [0]], [0x16, [0]], [0x17, [0]]];

// Register values for one trigger level, in the order of writing.
export function levelRegisters(t, rate) {
  const regs = [], edge = !!t.useEdge;
  let terms = 0, mode = 0, mask = 0, value = 0;
  if (t.useValue) {
    const { mask: m, low: a, high: z, op } = t.value;
    const [low, high] = { "=": [a, a], "!=": [a, a], ">": [a + 1, 0], "<": [0, a - 1], in: [a, z], "not in": [a, z] }[op];
    if (low > high && op.includes("in")) throw new SettingsError("the lower value of a range is above the upper one");
    if (!(low >= 0 && low <= m && high >= 0 && high <= m)) throw new SettingsError("a trigger value can never be true for its group");
    terms |= { "=": 0x0C, in: 0x0C, "!=": 0x10, "not in": 0x10, ">": 0x04, "<": 0x08 }[op];
    regs.push([0x12, [1]], [0x1A, bytes(m, 5)], [0x1F, bytes(low, 5)], [0x24, bytes(high, 5)]);
  }
  if (t.usePattern) {
    const when = t.pattern.when || "true";
    mask = t.pattern.mask;
    value = Number(BigInt(t.pattern.value) & BigInt(mask));
    terms |= { true: 1, false: 2 }[when] || 0;
    mode = { true: 0, false: 0, entered: 1, exited: 2 }[when];
    if (edge && mode) throw new SettingsError("a pattern entered or exited cannot be combined with an edge");
  }
  if (edge) {
    if (!t.rising && !t.falling) throw new SettingsError("the edge term is on, but no edge is selected");
    mode = 3;
  }
  if (!edge && !terms && !mode) terms = 1; // always satisfied: a pattern without channels
  const count = +(t.count ?? 1);
  if (!(count >= 1 && count <= MAX_COUNT)) throw new SettingsError(`a trigger count is between 1 and ${MAX_COUNT}`);
  let low = 0, high = count - 1, reset = t.consecutive ? 1 : 0, kind = 1;
  if (t.useDuration) {
    const d = t.duration, samples = x => Math.max(1, Math.round(x * ((d.unit || "s") === "s" ? rate : 1)));
    const a = samples(d.low), z = d.op === "in" ? samples(d.high) : a;
    [low, high, kind] = { "=": [a - 1, a, 3], ">": [a, 0, 2], "<": [0, a - 1, 3], in: [a - 1, z, 3] }[d.op];
    reset = 1;
    if (!(low >= 0 && low < MAX_COUNT && high >= 0 && high < MAX_COUNT)) throw new SettingsError("a trigger duration is longer than 1048575 samples");
  }
  return [...regs, [0x00, bytes(mask, 5)], [0x05, bytes(value, 5)], [0x29, bytes(edge ? t.rising || 0 : 0, 5)], [0x2E, bytes(edge ? t.falling || 0 : 0, 5)],
    [0x18, [reset]], [0x19, [t.prequalify ? 1 : 0]], [0x0E, bytes(low, 4)], [0x0A, bytes(high, 4)], [0x14, [terms]], [0x16, [mode]], [0x17, [kind]]];
}

// The oldest run within the given number of newest slots; a repeated sample takes two.
function firstWithin(runs, slots) {
  let i = runs.length;
  while (i && slots >= (runs[i - 1].length > 1 ? 2 : 1)) { slots -= runs[i - 1].length > 1 ? 2 : 1; i--; }
  return Math.min(i, runs.length - 1);
}

// At 500 MHz the flag is off by up to 3 samples: look for the condition close to it.
export function locate(runs, nominal, trigger) {
  const word = r => BigInt(r.hi) << 32n | BigInt(r.lo), big = x => BigInt(x || 0);
  const becomesTrue = (t, i) => {
    if (t.useValue || t.useDuration || +(t.count ?? 1) > 1) return false;
    const before = word(runs[i - 1]), now = word(runs[i]), p = t.usePattern ? t.pattern : { mask: 0, value: 0 }, mask = big(p.mask), value = big(p.value) & mask;
    const inverse = ["false", "exited"].includes(p.when), is = ((now & mask) === value) !== inverse, was = ((before & mask) === value) !== inverse;
    return t.useEdge ? is && !!(~before & now & big(t.rising) | before & ~now & big(t.falling)) : is && !was;
  };
  const use = { A: "A", B: "B", "A or B": "AB", "A and B": "AB", "A then B": "B" }[trigger.combine];
  for (let d = 0; d < 4; d++) for (const i of [nominal - d, nominal + d])
    if (i > 0 && i < runs.length && [...use].some(k => becomesTrue(trigger[k], i))) return i;
  return nominal;
}

export class Analyzer {
  // images: gives the firmware image of a number.
  constructor(device, images) {
    this.lp = new LogicPort(device);
    this.images = images;
    this.serial = device.serialNumber;
    this.image = this.threshold = this.counter = this.settings = null;
  }

  async open() {
    await this.lp.open();
    try {
      try { await this.lp.start(1); this.image = await this.ident(); } catch { /* not configured yet */ }
      if (this.image === null) await this.load(7);
    } catch (e) { await this.close(); throw e; }
  }

  async ident() { await this.lp.select(0x0010); return (await this.lp.read(0x0F, 1))[0] & 7; }

  async load(n) {
    if (this.image === n) return;
    const image = await this.images(n);
    if (!image) throw new SettingsError(`firmware image ${n} is missing, load the firmware again`);
    this.image = null;
    await this.lp.configure(image);
    await this.lp.start();
    this.threshold = this.counter = null;
    await sleep(FPGA_START);
    this.image = await this.ident();
    if (this.image !== n) throw new Error(`the FPGA reports image ${this.image} after loading image ${n}`);
  }

  async setThreshold(volts) {
    if (!(volts >= -6 && volts <= 6)) throw new SettingsError("the threshold is between -6 and 6 V");
    if (volts === this.threshold) return;
    await this.lp.bank(0x0010, [[0x08, bytes(Math.round(482 + 70 * volts), 2)]]);
    this.threshold = volts;
    await sleep(THRESHOLD_SETTLE);
  }

  // Program all registers and start an acquisition.
  async start(s, immediate = false) {
    const state = s.mode === "state", rate = +s.rate;
    if (!state && !RATES.has(rate)) throw new SettingsError(`no sample rate of ${rate} Hz`);
    const fast = !state && rate === 500e6, combine = immediate ? "immediate" : s.trigger.combine, base = state ? +(s.clockRate || 1e6) : rate;
    const a = ["immediate", "B"].includes(combine) ? IDLE_LEVEL : levelRegisters(s.trigger.A, base);
    const z = ["immediate", "A"].includes(combine) ? IDLE_LEVEL : levelRegisters(s.trigger.B, base);
    const compress = (s.compress ?? true) && !fast, enabled = compress ? s.enabled ?? ALL : ALL;
    if (!enabled) throw new SettingsError("no channel is enabled");
    await this.load(state ? STATE_IMAGES[s.clockDelay || 0] : fast ? 6 : 7);
    const [slots, total, extra] = fast ? [1024, 1026, 20] : [2048, 2048, 16];
    const pre = Math.min(total - 1, Math.floor(slots * (s.pretrigger ?? 50) / 100) + extra);
    const clock = state ? (s.clock === "CLK2" ? 2 : 4) | (s.clockEdge === "falling" ? 1 : 0) | { off: 0x10, high: 0, low: 8 }[s.qualifier || "off"] : 0x14;
    if (!state) await this.lp.bank(0x2000, RATES.get(rate).map((v, i) => [i, [v]]));
    await this.lp.bank(0x0100, [[0, [clock]], [2, [0]], [3, bytes(enabled, 5)], [8, bytes(s.inverted || 0, 5)], [2, [compress ? 1 : 0]], [1, [0]]]);
    await this.stop();
    await this.lp.bank(0x0020, a);
    await this.lp.bank(0x0040, z);
    await this.setThreshold(+(s.threshold ?? 1.4));
    await this.lp.bank(0x0010, [[0x0D, [LEVELS[combine]]], [4, bytes(pre, 2)], [6, bytes(total - pre, 2)], [3, [1]], [2, [1]]]);
    this.short = this.wrapped = false;
    this.settings = { trigger: s.trigger, fast, enabled, compress, state, period: 1 / base, triggered: combine !== "immediate" };
  }

  // The current phase: prefill, trigger, postfill or done.
  async phase() {
    await this.lp.select(0x0010);
    const status = (await this.lp.read(0, 1))[0];
    if (this.short && this.settings.compress) { // has the memory been filled since the start?
      const written = await this.written();
      this.wrapped ||= written < this.lastWritten || written > 2048;
      this.lastWritten = written;
    }
    return status & 1 ? "done" : status & 0x20 ? "postfill" : status & 0x10 ? "trigger" : "prefill";
  }

  // Memory slots written since the start, modulo 4096.
  async written() { return 2048 - number(await this.lp.read(0x0A, 2)) & 0xFFF; }

  // End the given phase early, or the current one.
  async advance(phase = null) {
    const now = await this.phase();
    if (now === "done" || (phase && phase !== now)) return;
    if (now === "prefill") { this.lastWritten = await this.written(); this.short = true; this.wrapped = false; }
    await this.lp.write({ prefill: 0x0A, trigger: 0x0C, postfill: 0x0B }[now], [1]);
  }

  stop() { return this.lp.bank(0x0010, [[3, [0]], [2, [1]]]); }

  async readout() {
    const s = this.settings;
    let valid = null;
    if (this.short && s.compress) { await this.phase(); if (!this.wrapped) valid = Math.max(1, this.lastWritten - 1); }
    await this.lp.select(0x0200);
    const oldest = number(await this.lp.read(0, 2)) + 1;
    let runs = s.fast ? await this.lp.readoutFast(oldest & 0x3FF) : await this.lp.readoutPacked(oldest & 0x7FF);
    await this.stop();
    if (valid !== null) runs = runs.slice(firstWithin(runs, valid)); // older slots hold the previous acquisition
    let flagged = 0;
    for (const r of runs) { if (r.after) break; flagged += r.length; }
    let trigger = Math.max(0, flagged - (s.fast ? 24 : 7));
    if (s.fast && s.triggered) trigger = locate(runs, trigger, s.trigger);
    return { lo: runs.map(r => r.lo), hi: runs.map(r => r.hi), lengths: runs.map(r => r.length), trigger, period: s.period, state: s.state, enabled: String(s.enabled), time: Date.now() / 1000 };
  }

  // Channels seen high and seen low since the last call.
  async lines() {
    await this.lp.select(0x0010);
    const d = await this.lp.read(1, 9);
    return [number(d.subarray(0, 4)) + (d[8] >> 2 & 3) * 2 ** 32, number(d.subarray(4, 8)) + (d[8] & 3) * 2 ** 32];
  }

  // Select a channel for the counter; gives [channel, Hz] of the one before, once it is measured.
  async frequency(channel) {
    await this.lp.select(0x4000);
    if ((await this.lp.read(0, 1))[0] && this.counter !== null) return null;
    await this.lp.write(0, [channel]);
    const hz = number(await this.lp.read(1, 4)) * 10, done = this.counter;
    this.counter = channel;
    return done === null ? null : [done, hz];
  }

  async close() {
    try { await this.stop(); } catch { /* it is gone */ }
    try { await this.lp.close(); } catch { /* it is gone */ }
  }
}
