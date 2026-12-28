// The command line with demo signals.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WIRES, Capture } from "../web/static/capture.js";
import { Names, decoder, expectation, triggerLevel, warnings } from "../cli/spec.js";

const CLI = fileURLToPath(new URL("../cli/logicport.js", import.meta.url)), dir = fs.mkdtempSync(path.join(os.tmpdir(), "logicport-"));
const run = (exit, ...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", timeout: 15000 });
  assert.equal(r.status, exit, `${args.join(" ")}\n${r.stdout}${r.stderr}`);
  return { ...JSON.parse(r.stdout), armed: r.stderr.includes('{"event":"armed"}') };
};
const FLASH = ["--demo", "-r", "20M", "-n", "CS=D13,SCK=D14,MOSI=D15", "-t", "CS=fall", "-d", "flash=spi:clock=SCK,data=MOSI,enable=CS"];
try {
  let r = run(0, "check", ...FLASH, "-e", "flash: ^ 9F * * FF", "-e", "flash: 0x9f ... FFh", "-e", "frequency(CLK1)=0.99M..1.01M", "-e", "falls(CS)>0", "-o", `${dir}/a.json`, "-o", `${dir}/a.sr`, "-o", `${dir}/a.csv`);
  assert.equal(r.result, "pass"); assert.ok(r.armed); assert.equal(r.signals.CS.first, 0); assert.equal(r.decoded.flash.values[0].text, "9Fh");
  assert.ok(["a.sr", "a.csv", "a.json"].every(f => fs.statSync(`${dir}/${f}`).size > 500));
  r = run(1, "check", ...FLASH, "-e", "flash: 9F 77");
  assert.equal(r.result, "fail"); assert.match(r.expected[0].got, /^9Fh /);
  r = run(0, "check", "-i", `${dir}/a.json`, ...FLASH.slice(3), "-e", "flash: FF");
  assert.ok(!r.armed);
  run(1, "check", "-i", `${dir}/a.json`, "-e", "frequency(CLK1)<0.5M");
  r = run(3, "capture", "--demo", "-t", "D25=rise", "--timeout", "200ms", "--run", "echo out; exit 4");
  assert.equal(r.result, "no-trigger"); assert.deepEqual(r.command, { exit: 4, output: "out" }); assert.ok(r.armed);
  r = run(8, "capture", ...FLASH, "--run", "exit 3");
  assert.equal(r.command.exit, 3);
  for (const bad of [["capture", "-t", "D99=1"], ["check", ...FLASH], ["capture", "--rate", "123"], ["capture", "--demo", "--rate", "3M"], ["capture", "-d", "spi:clock=D1"], ["nothing"], ["capture", "--nothing"], ["capture", "-o", "x.txt"], ["check", "--clock", "CLK1", "-e", "frequency(D0)>1"], ["check", "-i", "/nonexistent.json", "-e", "rises(D0)>0"]])
    assert.equal(run(2, ...bad).result, "usage");
  assert.equal(run(0, "status", "--demo", "-n", "CK=CLK1").hertz.CK, 1e6);

  const names = new Names(["CS=D13,DATA=D0-D7", "D9=D9"]);
  assert.deepEqual(names.wires("DATA"), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(names.given.map(g => g[0]), ["CS", "DATA", "D9"]);
  assert.deepEqual(names.wires("D3-D1"), [3, 2, 1]);
  assert.deepEqual(triggerLevel("CS=fall,DATA=0x81", names).level, { useEdge: true, falling: 8192, usePattern: true, pattern: { mask: 255, value: 129, when: "true" } });
  assert.deepEqual(triggerLevel("CLK2=1 for 5us..10us", names).level, { usePattern: true, pattern: { mask: 2 ** 33, value: 2 ** 33, when: "true" }, useDuration: true, duration: { op: "in", low: 5e-6, high: 10e-6, unit: "s" } });
  for (const t of ["CS", "DATA=256", "CS=0,CS=1", "CS=fall for >1us", "CS=0 for 5"]) assert.throws(() => triggerLevel(t, names), t);
  const g = decoder("con=uart:data=D12,baud=115200,parity=even", names), ann = text => [...text].map((c, i) => ({ start: i, end: i + 1, value: c.charCodeAt(0), text: c }));
  assert.equal(g.settings.parity, "Even");
  const test = (e, text) => expectation(e, names, [g]).test({ trigger: 0 }, new Map([[g, ann(text)]])).ok;
  assert.ok(test('con: "ell"', "Hello")); assert.ok(test('con: ^ "H" ... "o"', "Hello")); assert.ok(!test('con: ^ "e"', "Hello")); assert.ok(test("con: 0x48 65h", "Hello")); assert.ok(!test('con: "lo" *', "Hello"));

  const clock = glitch => { const lengths = Array(200).fill(10); if (glitch) lengths.splice(50, 1, 3, 1, 6); return new Capture({ lo: lengths.map((_, i) => i & 1), hi: lengths.map(() => 0), lengths, period: 5e-9 }); };
  assert.deepEqual(warnings(clock(false), [0], names), []);
  assert.match(warnings(clock(true), [0], names)[0], /^D0 is a clock with 2 glitches: shortest pulse 5 ns, usual 50 ns/);
  assert.equal(WIRES.length, 34);
  console.log("command line ok");
} finally { fs.rmSync(dir, { recursive: true }); }
