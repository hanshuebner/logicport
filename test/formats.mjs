// Firmware extraction, the registers of trigger levels against levels.json (values which worked on
// the hardware), and sigrok files. usage: node formats.mjs [INSTALLER FIRMWARE_DIR]
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { levelRegisters } from "../web/static/analyzer.js";
import { readImages } from "../web/static/firmware.js";
import { sigrokSession } from "../web/static/sigrok.js";
import { Capture } from "../web/static/capture.js";

const [installer, dir] = process.argv.slice(2);
if (installer) {
  const images = await readImages([{ name: "setup.exe", arrayBuffer: async () => { const b = fs.readFileSync(installer); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); } }]);
  for (let i = 0; i < 8; i++) assert.ok(fs.readFileSync(`${dir}/image${i}.bin`).equals(Buffer.from(images[i])), `image ${i}`);
  console.log("firmware ok");
}

const levels = [{}, { count: 7, consecutive: true }, { useEdge: true, rising: 2 ** 33, falling: 5, prequalify: true }];
for (const when of ["true", "false", "entered", "exited"]) levels.push({ usePattern: true, pattern: { mask: 2 ** 33 + 0xff, value: 2 ** 33 + 0xfff, when } });
levels.push({ useEdge: true, rising: 8, usePattern: true, pattern: { mask: 1, value: 1, when: "false" } });
for (const op of ["=", "!=", "<", ">", "in", "not in"]) levels.push({ useValue: true, value: { mask: 0x3_0000_ff00, op, low: 0x1200, high: 0x1_0000_3400 } });
for (const op of ["=", "<", ">", "in"]) for (const unit of ["s", "samples"]) levels.push({ usePattern: true, pattern: { mask: 1, value: 1 }, useDuration: true, duration: { op, unit, low: unit === "s" ? 1e-6 : 40, high: unit === "s" ? 2.5e-6 : 90 } });
const expected = JSON.parse(fs.readFileSync(new URL("levels.json", import.meta.url)));
assert.equal(expected.length, levels.length);
levels.forEach((t, i) => assert.deepEqual(levelRegisters(t, 1e8), expected[i], JSON.stringify(t)));
console.log(`${levels.length} trigger levels ok`);

const cap = new Capture({ lo: [0xdeadbeef, 1, 2], hi: [3, 0, 1], lengths: [1, 300000, 7], period: 1e-8 });
const file = `${process.env.TMPDIR || "/tmp"}/port-test-${process.pid}.sr`;
fs.writeFileSync(file, Buffer.from(await (await sigrokSession(cap)).arrayBuffer()));
try {
  const got = execFileSync("python3", ["-c", `import zipfile,sys
z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; d=z.read("logic-1-1"); assert d==bytes.fromhex("efbeadde03")+bytes([1,0,0,0,0])*300000+bytes([2,0,0,0,1])*7; print(z.read("metadata").decode().split("samplerate=")[1].split("\\n")[0])`, file]).toString().trim();
  assert.equal(got, "100000000 Hz");
} finally { fs.unlinkSync(file); }
console.log("sigrok session ok");
