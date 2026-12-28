// A worker which owns the LogicPort on WebUSB. It takes and sends the messages of web/server.py.

import { Analyzer, SettingsError } from "./analyzer.js";
import { DemoAnalyzer } from "./demo.js";
import { loadImage } from "./firmware.js";
import { FILTER, sleep } from "./logicport.js";

const POLL = 100, RETRY = 1500, MIN_INTERVAL = 20; // ms
const demo = location.search === "?demo"; // simulated signals
const queue = [];
let wake = () => {}, dev = null, job = null, phase = "idle", count = 0, high = 0, low = 0, freq = {}, turn = 0, polled = 0, state = "";
let monitor = { threshold: 1.4, channels: [] };

const arrived = ms => (queue.length ? null : new Promise(r => { const t = setTimeout(r, ms); wake = () => { clearTimeout(t); r(); }; }));
const status = () => postMessage({ t: "status", phase, count, high, low, freq });
const end = () => { job = null; phase = "idle"; status(); };
const setState = s => { const m = { t: "device", connected: false, error: "", serial: "", demo, ...s }, k = JSON.stringify(m); if (k !== state) { state = k; postMessage(m); } };

async function drop(error) {
  const d = dev;
  dev = null;
  end();
  await d?.close();
  setState({ error });
}

async function open() {
  if (demo) { dev = new DemoAnalyzer(); setState({ connected: true, serial: dev.serial }); return; }
  const d = (await navigator.usb.getDevices()).find(d => d.vendorId === FILTER.vendorId && d.productId === FILTER.productId);
  if (!d) { setState({ choose: true }); return; }
  if (!await loadImage(7)) { setState({ firmware: true }); return; }
  const a = new Analyzer(d, loadImage);
  try {
    await a.open();
    dev = a;
    freq = {};
    setState({ connected: true, serial: a.serial });
  } catch (e) { setState({ error: e.message }); }
}

async function begin() {
  await dev.start(job.settings, job.mode === "immediate");
  job.started = job.since = performance.now();
  phase = "prefill";
  polled = 0;
}

async function command(m) {
  if (m.t === "monitor") {
    monitor = { threshold: m.threshold, channels: m.channels };
    freq = Object.fromEntries(Object.entries(freq).filter(([c]) => m.channels.includes(+c)));
  } else if (m.t === "close") {
    await drop("");
    postMessage({ t: "closed" });
    close();
  } else if (!dev) {
    if (m.t === "run") postMessage({ t: "error", message: "The LogicPort is not connected." });
  } else if (m.t === "run") {
    job = { mode: m.mode, settings: m.settings, limits: m.limits || {} };
    await begin();
  } else if (m.t === "halt" && job) {
    await dev.stop();
    end();
  } else if (m.t === "advance" && job && (!m.phase || m.phase === phase)) await dev.advance(phase);
}

async function step() {
  await arrived(job ? 5 : 50);
  while (queue.length) await command(queue.shift());
  if (!dev) return;
  const now = performance.now();
  if (job) {
    const p = await dev.phase();
    if (p !== phase) { phase = p; job.since = now; }
    if (job.limits[p] && now - job.since > 1000 * job.limits[p]) await dev.advance(p);
    if (p === "done") {
      const capture = await dev.readout();
      postMessage({ t: "capture", capture, count: ++count });
      if (job.mode !== "recurring") { end(); return; }
      await sleep(Math.max(0, job.started + MIN_INTERVAL - performance.now()));
      while (queue.length) await command(queue.shift());
      if (job) await begin();
      return;
    }
  }
  if (now - polled < POLL) return;
  polled = now;
  if (!job && dev.threshold !== monitor.threshold) await dev.setThreshold(monitor.threshold);
  [high, low] = await dev.lines();
  if (monitor.channels.length) {
    const got = await dev.frequency(monitor.channels[turn % monitor.channels.length]);
    if (got) { turn++; if (monitor.channels.includes(got[0])) freq[got[0]] = got[1]; }
  }
  status();
}

onmessage = e => { queue.push(e.data); wake(); };
if (navigator.usb) navigator.usb.onconnect = () => wake();

for (;;) {
  try {
    if (!dev) await open();
    if (dev) await step();
    else { await arrived(RETRY); while (queue.length) await command(queue.shift()); }
  } catch (e) {
    if (e instanceof SettingsError) { end(); postMessage({ t: "error", message: e.message }); } else {
      console.warn(e);
      await drop(e.message);
      await sleep(300);
    }
  }
}
