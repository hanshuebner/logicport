#!/usr/bin/env node
// Command line for the Intronix LogicPort LA1034.

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { SettingsError } from "../web/static/analyzer.js";
import { NUM_WIRES, WIRES } from "../web/static/capture.js";
import * as P from "../web/static/project.js";
import { sleep } from "../web/static/logicport.js";
import { sigrokSession } from "../web/static/sigrok.js";
import { Failure, connect, keepFirmware } from "./device.js";
import { Names, decoder, expectation, frequency, lineFacts, onset, seconds, triggerLevel, warnings } from "./spec.js";

const EXIT = { pass: 0, captured: 0, ok: 0, fail: 1, usage: 2, "no-trigger": 3, busy: 4, missing: 5, firmware: 6, device: 7, "command-failed": 8 };
const HELP = `logicport - capture, decode and check signals with an Intronix LogicPort LA1034

  logicport firmware INSTALLER       take the firmware out of the vendor's installer; needed once
  logicport status                   which lines are high, low or toggling, and their frequency;
                                     of all lines, or those of --name and --channels
  logicport capture [options]        capture, and print JSON
  logicport check [options]          the same, and compare with every --expect
  logicport serve [--port 1034] [--save-dir DIR] [--no-browser]
                                     the graphical analyzer, for browsers without WebUSB

Signals are D0 to D31, CLK1 and CLK2, or names:
  -n, --name CS=D13,DATA=D0-D7       names; groups start with the lowest bit
Times in the result are seconds from the trigger, or clock cycles with --clock.

Capture:
  -r, --rate 100M                    1k to 500M samples per second in steps of 1, 2, 5; default 100M
  -c, --channels D0-D9,CLK1          record these too; named and used signals always are
  -t, --trigger CS=fall              SIGNAL=rise, fall, edge or a value; several with commas:
                                     "WR=rise,DATA=0x1F"; with a duration: "RESET=0 for >10ms"
      --then DATA=5                  a second trigger condition, after the first
      --timeout 5s                   longest wait for the trigger
      --before 5                     percent of the memory for the time before the trigger
      --settle 100ms                 longest time for filling that part
      --after 1s                     longest time to record after the trigger
      --threshold 1.4                volts
      --clock CLK1                   sample with this clock; --clock-edge falling
      --run COMMAND                  run this once the analyzer waits for the trigger
  -d, --decode NAME=TYPE:SETTINGS    spi:clock=D14,data=D15,enable=D13   i2c:sda=D10,scl=D11
                                     uart:data=D12,baud=115200           can, onewire, parallel, smartcard
  -e, --expect "NAME: 9F * 12h"      decoded values in a row, somewhere after the trigger; * is any value,
                                     ... any number of them, "text" its characters; ^ first: from the start
  -e, --expect "frequency(CLK1)=9.9M..10.1M"
                                     also duty, rises, falls, high, low, shortest (pulse), first (edge); =, < or >
  -o, --output FILE                  .json opens in the graphical analyzer, .sr in sigrok, .csv
  -i, --input FILE.json              look at a stored capture in place of a new one
      --limit 200                    decoded values to print per decoder
      --serial NUMBER                choose one of several LogicPorts
      --demo                         simulated signals, no device

The result is one JSON object on stdout, with "result" and the exit code:
  0 pass, captured   1 fail   2 usage   3 no-trigger   4 busy   5 missing (no device)
  6 firmware   7 device   8 command-failed (--run)
{"event":"armed"} on stderr tells that the analyzer waits for the trigger.
`;

const text = { type: "string" }, list = { type: "string", multiple: true }, flag = { type: "boolean" };
const OPTIONS = { name: { ...list, short: "n" }, rate: { ...text, short: "r" }, channels: { ...list, short: "c" }, trigger: { ...text, short: "t" }, then: text, timeout: text, before: text, settle: text, after: text,
  threshold: text, clock: text, "clock-edge": text, run: text, decode: { ...list, short: "d" }, expect: { ...list, short: "e" }, output: { ...list, short: "o" }, input: { ...text, short: "i" }, limit: text, serial: text, demo: flag,
  port: text, "save-dir": text, "no-browser": flag, help: { ...flag, short: "h" } };

// One line for each property, so that people can read it as well.
const plain = (k, v) => (typeof v === "number" && !Number.isFinite(v) ? undefined : v);
const print = o => new Promise(done => process.stdout.write(`{\n${Object.entries(o).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v, plain)}`).join(",\n")}\n}\n`, done));
const round = t => +t.toPrecision(7);
const mask = wires => [...new Set(wires)].reduce((m, w) => m + 2 ** w, 0);
const sayLine = (high, low, w) => { const h = Math.floor(high / 2 ** w) % 2, l = Math.floor(low / 2 ** w) % 2; return h && l ? "toggling" : h ? "high" : "low"; };

function execute(command) {
  return new Promise(done => {
    const c = spawn(command, { shell: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    for (const s of [c.stdout, c.stderr]) s.on("data", d => { out = (out + d).slice(-2000); });
    c.on("error", e => done({ exit: -1, output: e.message }));
    c.on("close", exit => done({ exit, output: out.trim() }));
  });
}

// The project and settings for the options.
function plan(o) {
  const names = new Names(o.name), p = P.newProject(), number = (x, def, what) => { const v = x === undefined ? def : +x; if (Number.isNaN(v)) throw new SettingsError(`${what} needs a number`); return v; };
  p.name = "Capture";
  Object.assign(p.cursors, { A: 0, B: null }); // decoders can start at the trigger, where cursor A is
  if (o.clock && (o.expect || []).some(e => /^\s*(frequency|high|low|shortest|first)\(/.test(e))) throw new SettingsError("with --clock there is no time, only duty, rises and falls can be measured");
  names.given.forEach(([n, w]) => { if (w.length === 1) p.signals[w[0]] = n; });
  const decoders = (o.decode || []).map(d => decoder(d, names));
  if (new Set(decoders.map(d => d.name)).size < decoders.length) throw new SettingsError("two decoders have the same name; use NAME=TYPE:...");
  const expected = (o.expect || []).map(e => expectation(e, names, decoders));
  const A = o.trigger && triggerLevel(o.trigger, names), B = o.then && triggerLevel(o.then, names);
  if (B && !A) throw new SettingsError("--then needs --trigger");
  const extra = (o.channels || []).flatMap(c => c.split(",")).flatMap(c => names.wires(c.trim()));
  let wires = [...names.given.flatMap(([, w]) => w), ...extra, ...decoders.flatMap(P.groupWires), ...expected.flatMap(e => e.wires), ...(A?.wires || []), ...(B?.wires || [])];
  if (!wires.length) wires = [...Array(NUM_WIRES).keys()];
  wires = [...new Set(wires)].sort((a, b) => a - b);
  p.groups = [...names.given.filter(([, w]) => w.length > 1).map(([name, w]) => ({ name, wires: w, format: "Hex", style: "Bus" })), ...decoders];
  p.rows = [...wires.map(wire => ({ wire })), ...p.groups.map((_, group) => ({ group, expanded: false }))];
  const clock = o.clock?.toUpperCase(), edge = o["clock-edge"] || "rising";
  if (clock && !["CLK1", "CLK2"].includes(clock)) throw new SettingsError("the clock is CLK1 or CLK2");
  if (!/^(rising|falling)$/.test(edge)) throw new SettingsError("the clock edge is rising or falling");
  const rate = frequency(o.rate || "100M"), pretrigger = number(o.before, 5, "--before"), threshold = number(o.threshold, 1.4, "--threshold");
  if (!(pretrigger >= 0 && pretrigger <= 100)) throw new SettingsError("--before is between 0 and 100");
  Object.assign(p.sample, { rate, threshold, pretrigger, mode: clock ? "state" : "timing", ...(clock && { clock, clockEdge: edge }) });
  const settings = { mode: p.sample.mode, rate, threshold, pretrigger, compress: true, enabled: mask(wires), inverted: 0, clock, clockEdge: edge, clockDelay: 0, clockRate: 1e7, qualifier: "off",
    trigger: { combine: B ? "A then B" : A ? "A" : "immediate", A: A?.level || {}, B: B?.level || {} } };
  return { names, project: p, decoders, expected, wires, settings, limits: { prefill: seconds(o.settle || "100ms"), trigger: seconds(o.timeout || "5s"), postfill: seconds(o.after || "1s") }, max: number(o.limit, 200, "--limit") };
}

async function acquire(o, q) {
  const dev = await connect(o), stop = () => dev.close().finally(() => process.exit(130));
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
  const waits = q.settings.trigger.combine !== "immediate";
  let command = null, ran = null, high = 0n, low = 0n;
  const armed = () => { process.stderr.write('{"event":"armed"}\n'); if (o.run) command = execute(o.run).then(r => { ran = r; return r; }); };
  try {
    await dev.start(q.settings);
    await dev.lines(); // forget what the lines did before
    let phase = "prefill", since = performance.now(), told = false;
    for (;;) {
      const now = await dev.phase(), t = performance.now();
      if (now !== phase) { phase = now; since = t; }
      if (!told && (phase !== "prefill" || !waits)) { told = true; armed(); }
      if (phase === "done") break;
      const [h, l] = await dev.lines();
      high |= BigInt(h); low |= BigInt(l);
      if (t - since > 1000 * q.limits[phase]) {
        if (phase === "trigger") {
          await dev.stop();
          return { result: "no-trigger", error: `no trigger within ${q.limits.trigger} s`, lines: Object.fromEntries(q.wires.map(w => [q.names.of(w), sayLine(Number(high), Number(low), w)])), command: command && await Promise.race([command, sleep(2000)]) };
        }
        await dev.advance(phase);
      }
      await sleep(2);
    }
    const capture = P.captureFromServer(await dev.readout());
    return { capture, command: command && await command, ran };
  } finally { process.off("SIGINT", stop); process.off("SIGTERM", stop); await dev.close(); }
}

async function write(file, cap, q, interp) {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".sr") await fs.writeFile(file, Buffer.from(await (await sigrokSession(cap)).arrayBuffer()));
  else if (ext === ".csv") await fs.writeFile(file, P.csv(cap, q.project, interp));
  else await fs.writeFile(file, JSON.stringify({ program: "logicport-web", project: q.project, view: { ref: 0, scale: Math.max(1e-3, cap.total / 1000) }, capture: P.packCapture(cap) }));
}

async function capture(o, checks) {
  const q = plan(o), interp = new P.Interpreter();
  if (checks && !q.expected.length) throw new SettingsError("check needs at least one --expect");
  if (!checks && q.expected.length) throw new SettingsError("--expect belongs to logicport check");
  for (const f of o.output || []) if (![".json", ".sr", ".csv"].includes(path.extname(f).toLowerCase())) throw new SettingsError(`"${f}" does not end in .json, .sr or .csv`);
  let cap, command = null;
  if (o.input) {
    const d = JSON.parse(await fs.readFile(o.input, "utf8"));
    if (!d.capture) throw new SettingsError(`${o.input} has no capture`);
    cap = P.unpackCapture(d.capture);
    if (!o.name && !o.channels && !o.decode) q.wires = q.wires.filter(w => !cap.missing.has(w));
  } else {
    const r = await acquire(o, q);
    if (r.result) return r;
    ({ capture: cap, command } = r);
  }
  // times are in seconds, or in cycles of an external clock
  const unit = cap.state ? 1 : cap.period, t = pos => round((pos - cap.trigger) * unit), lists = new Map(), decoded = {}, out = { result: "captured" };
  for (const g of q.decoders) {
    const e = interp.get(cap, q.project, g);
    if (e.error) throw new SettingsError(`${g.name}: ${e.error}`);
    lists.set(g, e.list);
    const after = e.list.filter(a => a.start >= onset(cap)), errors = after.filter(a => a.error).length;
    decoded[g.name] = { count: after.length, ...(errors && { errors }), values: after.slice(0, q.max).map(a => (a.error ? { t: t(a.start), error: a.title || a.text } : { t: t(a.start), text: a.text })) };
  }
  if (checks) {
    out.expected = q.expected.map(e => ({ expect: e.text, ...e.test(cap, lists) }));
    out.result = out.expected.every(e => e.ok) ? "pass" : "fail";
  }
  if (command) { out.command = command; if (command.exit) out.result = "command-failed"; }
  const w = warnings(cap, q.wires.filter(w => !cap.missing.has(w)), q.names);
  if (w.length) out.warnings = w;
  out.capture = { from: t(0), to: t(cap.total), samples: cap.total, ...(cap.state ? { clock: q.settings.clock, unit: "clock cycles" } : { rate: Math.round(1 / cap.period) }) };
  out.signals = Object.fromEntries(q.wires.filter(x => !cap.missing.has(x)).map(x => { const f = lineFacts(cap, x); return [q.names.of(x), f.rises + f.falls ? { rises: f.rises, falls: f.falls, first: round(f.first), shortest: Number.isNaN(f.shortest) ? undefined : round(f.shortest) } : cap.bit(cap.trigger, x) ? "high" : "low"]; }));
  if (q.decoders.length) out.decoded = decoded;
  for (const f of o.output || []) await write(f, cap, q, interp);
  if (o.output) out.files = o.output;
  return out;
}

async function status(o) {
  const names = new Names(o.name), dev = await connect(o);
  try {
    await dev.setThreshold(+(o.threshold ?? 1.4));
    await dev.lines();
    await sleep(300);
    const [high, low] = await dev.lines(), chosen = [...names.given.flatMap(([, w]) => w), ...(o.channels || []).flatMap(c => c.split(",")).flatMap(c => names.wires(c.trim()))], show = chosen.length ? [...new Set(chosen)] : [...Array(NUM_WIRES).keys()], frequencies = {};
    for (const w of show.filter(w => sayLine(high, low, w) === "toggling")) {
      // the first result after a change of the line can still contain the line before
      for (let i = 0, results = 0; i < 40 && results < 2; i++) {
        const got = await dev.frequency(w);
        if (got?.[0] === w && ++results === 2) frequencies[names.of(w)] = got[1]; else await sleep(30);
      }
    }
    return { result: "ok", serial: dev.serial, lines: Object.fromEntries(show.map(w => [names.of(w), sayLine(high, low, w)])), hertz: frequencies };
  } finally { await dev.close(); }
}

async function main() {
  let a;
  try { a = parseArgs({ options: OPTIONS, allowPositionals: true }); } catch (e) { throw new SettingsError(e.message); }
  const { values: o, positionals: [verb, ...rest] } = a;
  if (o.help || !verb) { process.stdout.write(HELP); process.exitCode = verb || o.help ? 0 : 2; return null; }
  if (rest.length && verb !== "firmware") throw new SettingsError(`"${rest[0]}" is not an option`);
  switch (verb) {
    case "capture": return capture(o, false);
    case "check": return capture(o, true);
    case "status": return status(o);
    case "firmware":
      if (!rest.length) throw new SettingsError("give the vendor's installer, LogicPort.ccf or the image files");
      try { return { result: "ok", images: await keepFirmware(rest) }; } catch (e) { throw e instanceof Failure ? e : new Failure("firmware", e.message); }
    case "serve": await serveIt(o); return null;
    default: throw new SettingsError(`there is no command "${verb}"; see logicport --help`);
  }
}

async function serveIt(o) {
  const { serve } = await import("./serve.js"), port = +(o.port ?? 1034);
  if (!(port > 0 && port < 65536)) throw new SettingsError("--port needs a number");
  await serve({ port, demo: o.demo, serial: o.serial, browser: !o["no-browser"], saveDir: path.resolve(o["save-dir"] || path.join(os.homedir(), "LogicPort")) });
}

let out;
try { out = await main(); } catch (e) {
  const result = e instanceof SettingsError ? "usage" : e instanceof Failure ? e.result : ["ENOENT", "EACCES", "EADDRINUSE", "EISDIR"].includes(e.code) || e instanceof SyntaxError ? "usage" : "device";
  out = { result, error: e.message };
}
if (out) { await print(out); process.exit(EXIT[out.result]); }
