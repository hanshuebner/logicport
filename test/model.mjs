// Tests of the capture model, measurements, trigger settings and stored projects.
import assert from "node:assert/strict";
import { Capture, parseValue, parseTime, si, formatValue } from "../web/static/capture.js";
import { measure } from "../web/static/measure.js";
import * as P from "../web/static/project.js";

// D0: high at 10-14, 20-29, 40-44
const cap = new Capture({ lo: [0, 1, 0, 1, 2, 1, 0], hi: [0, 0, 1, 0, 0, 0, 0], lengths: [10, 5, 5, 10, 10, 5, 55], period: 1e-6, trigger: 20 });
assert.equal(cap.total, 100);
assert.deepEqual(cap.edges(0), { at: [10, 15, 20, 30, 40, 45], level: [1, 0, 1, 0, 1, 0], initial: 0 });
assert.equal(cap.runAt(14.9), 1);
assert.equal(measure("transitions", cap, 0, 0, 100), 6);
assert.equal(measure("transitions", cap, 0, 30, 10), 3); // the edge at the start is behind
assert.equal(measure("cycles", cap, 0, 0, 29), 1);
assert.equal(measure("duty", cap, 0, 0, 100), 0.5); // 15 of the 30 samples between the first and last rising edge
assert.equal(measure("pwidth", cap, 0, 0, 100), 20 / 3);
assert.equal(measure("nwidth", cap, 0, 0, 100), 7.5);
assert.ok(Number.isNaN(measure("duty", cap, 0, 0, 12)));
assert.equal(measure("interval", cap, 0, 30, 10), -20);

assert.equal(parseValue("50h"), 80); assert.equal(parseValue("0x1F"), 31); assert.equal(parseValue("101b"), 5); assert.ok(Number.isNaN(parseValue("zz")));
assert.ok(Math.abs(parseTime("10 µs") - 1e-5) < 1e-12); assert.equal(si(1.25e-7, "s"), "125 ns");
assert.equal(formatValue(255, 8, "Signed"), "-1"); assert.equal(formatValue(5, 12, "Hex"), "005h");

const p = P.newProject();
p.groups.push({ name: "Hi", wires: [8, 9, 10, 11], format: "Hex", style: "Bus" });
const a = p.trigger.A;
p.trigger.combine = "A then B";
Object.assign(a, { useEdge: true, usePattern: true, useValue: true, valueGroup: "Hi", valueLow: "5", valueOp: ">" });
a.edge[33] = "b"; a.pattern[3] = "1"; a.pattern[4] = "0";
const { settings, limits } = P.acquisitionSettings(p);
assert.deepEqual(limits, { prefill: 1, postfill: 2 });
assert.equal(settings.trigger.A.rising, 2 ** 33);
assert.deepEqual(settings.trigger.A.pattern, { mask: 24, value: 8, when: "true" });
assert.deepEqual(settings.trigger.A.value, { mask: 0xf00, op: ">", low: 0x500, high: 0 });
assert.equal(settings.enabled, 2 ** 34 - 1);
p.rows = [{ wire: 5 }];
assert.equal(P.acquisitionSettings(p).settings.enabled, 2 ** 33 + 32 + 24 + 0xf00);
a.valueLow = "16";
assert.throws(() => P.acquisitionSettings(p), /not a value/);
p.groups[1].wires = [9, 8];
assert.throws(() => P.acquisitionSettings(p), /ascending/);

const stored = JSON.parse(JSON.stringify(P.newProject()));
stored.cursors.C = 7;
delete stored.sample.preLimit;
const back = P.loadProject(stored);
assert.equal(back.cursors.C, 7); assert.equal(back.cursors.D, null); assert.equal(back.sample.preLimit, 1);
assert.throws(() => P.loadProject({ a: 1 }));
const again = P.unpackCapture(JSON.parse(JSON.stringify(P.packCapture(cap))));
assert.deepEqual([...again.starts], [...cap.starts]);

const q = P.newProject();
q.rows = [{ wire: 0 }, { wire: 32 }];
const lines = P.csv(cap, q, new P.Interpreter()).trim().split("\r\n");
assert.equal(lines[2], '"SampleNumber","Data0","Clock1"');
assert.deepEqual(lines.slice(3), ['"0","0","0"', '"10","1","0"', '"15","0","1"', '"20","1","0"', '"30","0","0"', '"40","1","0"', '"45","0","0"']);
assert.equal(P.csv(cap, q, new P.Interpreter(), { all: true }).trim().split("\r\n").length, 103);
console.log("model ok");
