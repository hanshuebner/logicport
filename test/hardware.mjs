// The command and the server with a LogicPort connected to tools/pico_counter:
// D0-D9 count, CLK1 is the 10 MHz clock, D25 is quiet. The firmware has to be loaded.
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../cli/logicport.js", import.meta.url)), PORT = 1098, M = 1023, sleep = ms => new Promise(r => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, info = "") => { failed += !ok; console.log(ok ? "ok  " : "FAIL", name, typeof info === "string" ? info : JSON.stringify(info)); };
const N = ["-n", "COUNT=D0-D9,CK=CLK1,QUIET=D25"];
function run(name, exit, ...args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", timeout: 20000 });
  let out = {};
  try { out = JSON.parse(r.stdout); } catch { /* shown below */ }
  check(name, r.status === exit, r.status === exit ? out.warnings || "" : r.stdout.slice(0, 600) + r.stderr.slice(-300));
  return out;
}

const s = run("status", 0, "status", ...N);
check("lines and clock frequency", s.lines?.QUIET === "low" && s.lines.D9 === "toggling" && Math.abs(s.hertz.CK - 1e7) < 2e4 && Math.abs(s.hertz.D0 - 5e6) < 1e4, s.hertz);
for (const rate of ["100M", "200M"]) run(`value at ${rate}`, 0, "check", ...N, "-r", rate, "-t", "COUNT=512", "-e", "frequency(CK)=9.9M..10.1M", "-e", "frequency(D3)=0.61M..0.64M", "-e", "rises(QUIET)=0", "-e", "first(D9)=0");
run("edge at 500M", 0, "check", "-r", "500M", "-t", "D9=rise", "-e", "duty(D0)=0.45..0.55");
run("second trigger and parallel decoder", 0, "check", ...N, "-t", "COUNT=100", "--then", "COUNT=105", "-d", "c=parallel:wires=COUNT,clock=CK,words=1,format=Decimal", "-e", "c: ^ 105 106 107");
run("duration", 0, "check", ...N, "-t", "D9=0 for >50us", "-e", "first(D9)=0..2us");
run("external clock", 0, "check", ...N, "--clock", "CLK1", "--threshold", "1.6", "-t", "COUNT=700", "-e", "rises(D0)=960..980");
const quiet = run("no trigger", 3, "capture", ...N, "-t", "QUIET=rise", "--timeout", "200ms");
check("a quiet line is reported as such", quiet.lines?.QUIET === "low", quiet.lines);
run("wrong expectation", 1, "check", ...N, "-t", "COUNT=5", "-e", "frequency(CK)<1M");

const holder = spawn(process.execPath, [CLI, "capture", "-t", "D25=rise", "--timeout", "10s"], { stdio: ["ignore", "ignore", "pipe"] });
await new Promise(r => holder.stderr.once("data", r));
run("busy", 4, "status", "-c", "D0");
holder.kill("SIGKILL"); await new Promise(r => holder.once("exit", r));
run("works after a killed program", 0, "capture", "-c", "D0");

// ---- the server
const server = spawn(process.execPath, [CLI, "serve", "--no-browser", "--port", PORT], { stdio: ["ignore", "pipe", "inherit"] });
await new Promise(r => server.stdout.once("data", r));
const base = `http://localhost:${PORT}`, messages = [], abort = new AbortController();
const stream = (await fetch(`${base}/events`, { signal: abort.signal })).body.pipeThrough(new TextDecoderStream());
(async () => { let text = ""; for await (const part of stream) { text += part; const all = text.split("\n\n"); text = all.pop(); messages.push(...all.map(x => JSON.parse(x.slice(6)))); } })().catch(() => {});
const until = async (kind, test = () => true) => { const end = performance.now() + 8000; for (;;) { while (messages.length) { const m = messages.shift(); if (m.t === kind && test(m)) return m; } if (performance.now() > end) throw new Error(`no ${kind}`); await sleep(2); } };
const send = m => fetch(`${base}/command`, { method: "POST", headers: { Origin: base }, body: JSON.stringify(m) });
try {
  await until("device", m => m.connected);
  await send({ t: "monitor", threshold: 1.4, channels: [32] });
  const f = await until("status", m => m.freq[32]);
  check("server: frequency", Math.abs(f.freq[32] - 1e7) < 2e4, f.freq);
  const settings = { mode: "timing", rate: 1e8, enabled: 0x1000003FF, threshold: 1.4, pretrigger: 50, compress: true, trigger: { combine: "A", A: { usePattern: true, pattern: { mask: M, value: 512, when: "entered" } }, B: {} } };
  await send({ t: "run", mode: "single", settings, limits: {} });
  const { capture: c } = await until("capture");
  let i = 0, at = 0;
  while (at + c.lengths[i] <= c.trigger) at += c.lengths[i++];
  check("server: single", (c.lo[i] & M) === 512 && (c.lo[i - 1] & M) !== 512);
  await until("status", m => m.phase === "idle");
  await send({ t: "run", mode: "recurring", settings, limits: {} });
  const t = performance.now();
  let n = 0;
  while (performance.now() - t < 2000) { await until("capture"); n++; }
  await send({ t: "halt" }); await until("status", m => m.phase === "idle");
  check("server: recurring", n > 20, `${(n / 2).toFixed(0)} per second`);
  await send({ t: "run", mode: "single", settings: { ...settings, rate: 123 }, limits: {} });
  check("server: bad settings", /123/.test((await until("error")).message));
  check("server: other origins are refused", (await fetch(`${base}/command`, { method: "POST", headers: { Origin: "http://evil.example" }, body: "{}" })).status === 403);
  abort.abort(); await sleep(3600);
  run("server frees the device without a browser", 0, "status", "-c", "D0");
} catch (e) { check("server test ran to its end", false, e.stack); }
server.kill("SIGTERM"); check("server ends", await Promise.race([new Promise(r => server.once("exit", () => r(true))), sleep(4000)]) === true);
console.log(failed ? `${failed} failed` : "hardware ok");
process.exit(failed ? 1 : 0);
