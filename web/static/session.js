// The loop that owns a LogicPort. It takes commands, runs acquisitions, and reports with messages:
// in the page's worker (device.js) and in the local server (cli/serve.js).

import { SettingsError } from "./analyzer.js";
import { sleep } from "./logicport.js";

const POLL = 100, RETRY = 1500, MIN_INTERVAL = 20; // ms

export class Session {
  // connect() gives an open analyzer, or an object {error} or other properties which tell what is missing.
  // wanted() tells whether anybody uses the device; send() takes the messages.
  constructor({ connect, send, wanted = () => true, demo = false }) {
    Object.assign(this, { connect, send, wanted, demo, dev: null, job: null, phase: "idle", count: 0, high: 0, low: 0, freq: {}, turn: 0, polled: 0, queue: [], closed: false });
    this.monitor = { threshold: 1.4, channels: [] };
    this.wake = () => {};
    this.state = { t: "device", connected: false, error: "", serial: "", demo };
  }

  command(m) { this.queue.push(m); this.wake(); }

  arrived(ms) { return this.queue.length ? null : new Promise(r => { const t = setTimeout(r, ms); this.wake = () => { clearTimeout(t); r(); }; }); }

  status() { this.send({ t: "status", phase: this.phase, count: this.count, high: this.high, low: this.low, freq: this.freq }); }

  end() { this.job = null; this.phase = "idle"; this.status(); }

  setState(s) {
    const m = { t: "device", connected: false, error: "", serial: "", demo: this.demo, ...s };
    if (JSON.stringify(m) !== JSON.stringify(this.state) || !this.told) { this.state = m; this.told = true; this.send(m); }
  }

  async drop(error) {
    const d = this.dev;
    this.dev = null;
    this.end();
    await d?.close();
    this.setState({ error });
  }

  async open() {
    try {
      const d = await this.connect();
      if (!d.start) { this.setState(d); return; }
      this.dev = d;
      this.freq = {};
      this.setState({ connected: true, serial: d.serial });
    } catch (e) { this.setState({ error: e.message }); }
  }

  async begin() {
    const { job } = this;
    await this.dev.start(job.settings, job.mode === "immediate");
    job.started = job.since = performance.now();
    this.phase = "prefill";
    this.polled = 0;
  }

  async take() { while (this.queue.length && !this.closed) await this.handle(this.queue.shift()); }

  async handle(m) {
    if (m.t === "monitor") {
      this.monitor = { threshold: m.threshold, channels: m.channels };
      this.freq = Object.fromEntries(Object.entries(this.freq).filter(([c]) => m.channels.includes(+c)));
    } else if (m.t === "close") {
      await this.drop("");
      this.closed = true;
    } else if (!this.dev) {
      if (m.t === "run") this.send({ t: "error", message: "The LogicPort is not connected." });
    } else if (m.t === "run") {
      this.job = { mode: m.mode, settings: m.settings, limits: m.limits || {} };
      await this.begin();
    } else if (m.t === "halt" && this.job) {
      await this.dev.stop();
      this.end();
    } else if (m.t === "advance" && this.job && (!m.phase || m.phase === this.phase)) await this.dev.advance(this.phase);
  }

  async step() {
    await this.arrived(this.job ? 5 : 50);
    await this.take();
    const { dev, job, monitor } = this;
    if (!dev) return;
    const now = performance.now();
    if (job) {
      const p = await dev.phase();
      if (p !== this.phase) { this.phase = p; job.since = now; }
      if (job.limits[p] && now - job.since > 1000 * job.limits[p]) await dev.advance(p);
      if (p === "done") {
        const capture = await dev.readout();
        this.send({ t: "capture", capture, count: ++this.count });
        if (job.mode !== "recurring") { this.end(); return; }
        await sleep(Math.max(0, job.started + MIN_INTERVAL - performance.now()));
        await this.take();
        if (this.job) await this.begin();
        return;
      }
    }
    if (now - this.polled < POLL) return;
    this.polled = now;
    if (!job && dev.threshold !== monitor.threshold) await dev.setThreshold(monitor.threshold);
    [this.high, this.low] = await dev.lines();
    if (monitor.channels.length) {
      const got = await dev.frequency(monitor.channels[this.turn % monitor.channels.length]);
      if (got) { this.turn++; if (monitor.channels.includes(got[0])) this.freq[got[0]] = got[1]; }
    }
    this.status();
  }

  async run() {
    while (!this.closed) try {
      if (!this.wanted()) {
        if (this.dev) await this.drop("");
        await this.arrived(200);
        await this.take();
        continue;
      }
      if (!this.dev) await this.open();
      if (this.dev) await this.step();
      else { await this.arrived(RETRY); await this.take(); }
    } catch (e) {
      if (e instanceof SettingsError) { this.end(); this.send({ t: "error", message: e.message }); } else {
        console.warn(e);
        await this.drop(e.message);
        await sleep(300);
      }
    }
  }
}
