// The LogicPort over WebUSB: FTDI layer, FPGA configuration, registers, and the readout of its memory.

export const FILTER = { vendorId: 0x0403, productId: 0xDC48 };
const RESET = 0, SET_BAUD = 3, SET_LATENCY = 9, SET_BITMODE = 0x0B, READ_PINS = 0x0C;
const D0 = 1, DCLK = 2, NCONFIG = 4, NSTATUS = 8, CONF_DONE = 16;
const STALL_MS = 300;

export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const bytes = (v, n) => Array.from({ length: n }, (_, i) => Math.floor(v / 256 ** i) % 256);
export const number = d => d.reduce((s, x, i) => s + x * 256 ** i, 0);
const hex = d => [...d].map(x => x.toString(16).padStart(2, "0")).join(" ");

export class LogicPort {
  constructor(device) { this.dev = device; this.seq = null; }

  async open() {
    await this.dev.open();
    if (!this.dev.configuration) await this.dev.selectConfiguration(1);
    try { await this.dev.claimInterface(0); } catch (e) {
      await this.dev.close().catch(() => {});
      throw Object.assign(new Error("the LogicPort is in use by another program or window"), { code: "busy" });
    }
  }

  async close() { await this.dev.close(); }

  // ---- FTDI layer
  async ctl(request, value = 0) {
    const r = await this.dev.controlTransferOut({ requestType: "vendor", recipient: "device", request, value, index: 0 });
    if (r.status !== "ok") throw new Error(`USB request ${request}: ${r.status}`);
  }

  async pins() {
    const r = await this.dev.controlTransferIn({ requestType: "vendor", recipient: "device", request: READ_PINS, value: 0, index: 0 }, 1);
    return r.data.getUint8(0);
  }

  async purge() { await this.ctl(RESET, 1); await this.ctl(RESET, 2); }

  async out(data) {
    const r = await this.dev.transferOut(2, data instanceof Uint8Array ? data : new Uint8Array(data));
    if (r.status !== "ok" || r.bytesWritten !== data.length) throw new Error(`USB write: ${r.status}, ${r.bytesWritten} of ${data.length} bytes`);
  }

  // An FPGA without configuration takes no data. The FTDI chip then has to get rid of it,
  // which it does in bit mode with all pins as inputs, since a WebUSB transfer has no timeout.
  async outOrDrain(data) {
    const sent = this.out(data);
    let timer;
    const stalled = await Promise.race([sent.then(() => false), new Promise(r => { timer = setTimeout(r, STALL_MS, true); })]);
    clearTimeout(timer);
    if (!stalled) return;
    await this.ctl(SET_BITMODE, 0x0100);
    await sent;
    await this.ctl(SET_BITMODE, 0);
    throw new Error("the FPGA takes no data");
  }

  // Payload bytes; each packet of 64 bytes starts with two status bytes.
  async rawIn(ms, want = Infinity) {
    const end = performance.now() + ms, out = [];
    let n = 0;
    while (n < want && performance.now() < end) {
      const r = await this.dev.transferIn(1, 4096);
      if (r.status !== "ok") throw new Error(`USB read: ${r.status}`);
      const d = new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
      for (let i = 0; i < d.length; i += 64) { const p = d.subarray(i + 2, i + 64); out.push(p); n += p.length; }
    }
    const all = new Uint8Array(n);
    n = 0;
    for (const p of out) { all.set(p, n); n += p.length; }
    return all;
  }

  // ---- FPGA configuration, Cyclone passive serial
  async configure(image) {
    try { // a running FPGA accepts a new configuration after this write
      await this.start(1);
      await this.write(0, [0]);
    } catch { /* there was none */ }
    await this.ctl(RESET, 0);
    await this.purge();
    await this.ctl(SET_LATENCY, 2);
    await this.ctl(SET_BAUD, 0x4006);
    await this.ctl(SET_BITMODE, 0x0100 | D0 | DCLK | NCONFIG);
    try {
      await this.out([0]);
      await sleep(20);
      let pins = await this.pins();
      if (pins & (NSTATUS | CONF_DONE)) throw new Error(`the FPGA does not enter reset, pins ${pins.toString(16)}`);
      await this.out([NCONFIG]);
      await sleep(20);
      pins = await this.pins();
      if ((pins & (NSTATUS | CONF_DONE)) !== NSTATUS) throw new Error(`the FPGA is not ready for data, pins ${pins.toString(16)}`);
      const clocks = new Uint8Array(image.length * 16);
      for (let i = 0; i < image.length * 8; i++) {
        const bit = NCONFIG | image[i >> 3] >> (i & 7) & 1;
        clocks[2 * i] = bit;
        clocks[2 * i + 1] = bit | DCLK;
      }
      for (let i = 0; i < clocks.length; i += 32768) {
        await this.out(clocks.subarray(i, i + 32768));
        if (!(await this.pins() & NSTATUS)) throw new Error("the FPGA reports an error in its firmware");
      }
      await sleep(50);
      if (!(await this.pins() & CONF_DONE)) throw new Error("the FPGA did not accept its firmware");
    } finally {
      await this.ctl(SET_BITMODE, 0);
      await this.purge();
    }
  }

  // ---- registers

  // Flush the command parser of a configured FPGA and enable it.
  async start(attempts = 5) {
    await this.ctl(SET_BITMODE, 0);
    await this.ctl(SET_LATENCY, 2);
    // A program that was cut off can leave a reply unread. The FPGA takes no commands until it has sent all of it.
    for (let i = 0; i < 100 && (await this.rawIn(10)).length; i++);
    await this.purge();
    let error;
    for (let i = 0; i < attempts; i++) {
      this.seq = null;
      await this.outOrDrain(new Uint8Array(20000));
      await this.out([1]);
      await this.rawIn(50);
      try { await this.select(0x0010); return; } catch (e) { error = e; }
    }
    throw error;
  }

  // Send commands in one transfer, and check the reply to each; the last one may bring data.
  async commands(list, data = 0) {
    await this.out(list.flat());
    const want = 3 * list.length + data, r = await this.rawIn(1000, want);
    if (r.length !== want) throw new Error(`reply of ${r.length} bytes in place of ${want}`);
    list.forEach((c, i) => {
      const seq = r[3 * i + 1] << 8 | r[3 * i + 2];
      if (r[3 * i] !== c[0]) throw new Error(`wrong reply to ${hex(c.slice(0, 5))}: ${hex(r.subarray(3 * i, 3 * i + 8))}`);
      if (this.seq !== null && seq !== (this.seq + 1 & 0xFFFF)) throw new Error(`reply ${seq} follows ${this.seq}`);
      this.seq = seq;
    });
    return r.subarray(3 * list.length);
  }

  static select(bank) { return [0xC3, bank & 255, bank >> 8, 0, 0]; }
  static write(addr, data) { return [0xC1, addr & 255, addr >> 8, data.length - 1, 0, ...data]; }
  static read(addr, n) { return [0xC2, addr & 255, addr >> 8, n - 1 & 255, n - 1 >> 8]; }

  select(bank) { return this.commands([LogicPort.select(bank)]); }
  write(addr, data) { return this.commands([LogicPort.write(addr, data)]); }
  read(addr, n) { return this.commands([LogicPort.read(addr, n)], n); }
  bank(bank, regs) { return this.commands([LogicPort.select(bank), ...regs.map(([a, d]) => LogicPort.write(a, d))]); }

  // ---- sample memory, as runs {lo, hi, length, after}

  // Compressed memory: 2048 slots, each a sample or a repeat count.
  async readoutPacked(oldest) {
    let n = 2048;
    if ((await this.read(0x9000 | oldest, 1))[0] & 8) { oldest = oldest + 1 & 0x7FF; n--; } // a repeat of a sample that is gone
    const p = [];
    for (const plane of [1, 2, 3, 4, 9]) p.push(await this.read(plane << 12 | oldest, n));
    const runs = [];
    for (let i = 0; i < n; i++) {
      const word = (p[0][i] | p[1][i] << 8 | p[2][i] << 16 | p[3][i] << 24) >>> 0, f = p[4][i];
      if (f & 8) runs.at(-1).length += word + 1;
      else runs.push({ lo: word, hi: f >> 1 & 3, length: 1, after: f & 1 });
    }
    return runs;
  }

  // 500 MHz memory: 1024 slots of two samples.
  async readoutFast(oldest) {
    const p = [];
    for (let plane = 1; plane < 10; plane++) p.push(await this.read(plane << 12 | oldest, 1024));
    const runs = [];
    for (let i = 0; i < 1024; i++) for (const [k, shift] of [[0, 0], [4, 4]]) {
      const f = p[8][i] >> shift;
      runs.push({ lo: (p[k][i] | p[k + 1][i] << 8 | p[k + 2][i] << 16 | p[k + 3][i] << 24) >>> 0, hi: f >> 1 & 3, length: 1, after: f & 1 });
    }
    return runs;
  }
}
