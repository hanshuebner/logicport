// The application: state, server connection, menus, the signal table.

import { WIRES, formatValue, parseValue, si } from "./capture.js";
import { demoProject } from "./demo.js";
import { DECODERS } from "./decoders.js";
import * as dialogs from "./dialogs.js";
import { missingImages, stored } from "./firmware.js";
import { FILTER } from "./logicport.js";
import { parseLPF } from "./lpf.js";
import { MEASUREMENTS, formatMeasurement, measure } from "./measure.js";
import * as P from "./project.js";
import { sigrokSession } from "./sigrok.js";
import { StateList } from "./statelist.js";
import { ask, check, closeMenus, download, el, menu, select, toast } from "./ui.js";
import { CURSOR_COLORS, WaveView, rowHeight } from "./wave.js";

const $ = id => document.getElementById(id);
const NARROW = matchMedia("(max-width: 860px)"); // the table then has the columns signal, pattern, edge and used cursors
const { CURSORS } = P;
const PROBES = ["#15191a", "#8a5a33", "#e0352b", "#f08a24", "#f0d52c", "#2fae4a", "#3a78e8", "#a44fd6"];
const PROBE_TRACES = ["#c9d2cd", "#c98f5e", "#ff6b60", "#ffa64d", "#f2dd4e", "#53e07c", "#75a5ff", "#cf86f5"];
const CONTACTS = ["#e8ecea", "#9dbcf5", "#f0e06a", "#8fd6a1"];
const SCHEMES = { phosphor: "Green phosphor", probe: "Probe colours", light: "Light" };
const COLORS = { "": "Default", "#53e07c": "Green", "#75a5ff": "Blue", "#ff6b60": "Red", "#ffa64d": "Orange", "#f2dd4e": "Yellow", "#cf86f5": "Violet", "#2ed3d9": "Cyan" };
const PHASES = { idle: "Ready", prefill: "Filling before trigger", trigger: "Waiting for trigger", postfill: "Filling after trigger", done: "Reading" };
const PAT = { X: "1", 1: "0", 0: "X" }, EDGE = { "": "r", r: "f", f: "b", b: "" }, EDGE_SIGN = { "": "", r: "↑", f: "↓", b: "↕" };
const DEMO = new URLSearchParams(location.search).has("demo"), SESSION = DEMO ? "demoSession" : "session";
const load = (key, def) => { try { return JSON.parse(localStorage.getItem(key)) ?? def; } catch { return def; } };

const app = window.app = {
  project: P.newProject(), cap: P.sampleCapture(), interp: new P.Interpreter(), view: { ref: 0, scale: 1 },
  status: { phase: "idle", count: 0, high: 0, low: 0, freq: {} }, device: { connected: false, error: "" },
  scheme: localStorage.scheme || "phosphor", tab: "waves", real: false, undo: [], redo: [],

  probeColor: w => PROBE_TRACES[w % 8],
  chip: w => el("span", { class: "chip", style: { "--probe": "" }, title: `Contact ${WIRES[w]}` }, WIRES[w]),

  // Colours of a probe lead: channels follow the resistor code, clocks are white, ground (null) is gray.
  leadColors: w => (w === null ? { wire: "#8b9290", contact: "#15191a" }
    : w >= 32 ? { wire: "#ffffff", contact: CONTACTS[w === 32 ? 1 : 3] } : { wire: PROBES[w % 8], contact: CONTACTS[w >> 3] }),

  // ---- changes

  // Change a copy of the project, so that a refused change leaves no trace, and earlier states can come back.
  edit(change) {
    const next = structuredClone(this.project);
    change(next);
    this.undo.push(this.project);
    if (this.undo.length > 100) this.undo.shift();
    this.redo = [];
    this.setProject(next);
  },

  step(from, to) {
    const p = from.pop();
    if (!p) return;
    to.push(this.project);
    this.setProject(p);
  },

  setProject(p) {
    this.project = p;
    this.showControls();
    this.buildRows();
    this.viewChanged();
    this.monitor();
    this.edited();
  },

  edited() { clearTimeout(this.saveTimer); this.saveTimer = setTimeout(() => this.keep(), 400); },

  keep() {
    try { localStorage[SESSION] = JSON.stringify(this.content()); } catch { /* the storage is full or off */ }
  },

  content() { return { program: "logicport-web", project: this.project, view: this.view, capture: this.real ? P.packCapture(this.cap) : null }; },

  restore(d, name) {
    const project = P.loadProject(d.project);
    if (name) project.name = name;
    this.cap = d.capture ? P.unpackCapture(d.capture) : P.sampleCapture();
    this.real = !!d.capture;
    this.view = { ref: +d.view?.ref || 0, scale: +d.view?.scale || 1 };
    this.setProject(project);
  },

  viewChanged() {
    this.wave.redraw();
    this.showValues();
    this.showMeasurements();
    $("span").textContent = `${si(this.cap.total, "samples", 4)}, ${si(this.cap.total * this.cap.period, "s", 4)}`;
    if (this.tab === "states") this.states.draw();
    this.edited();
  },

  cursorsChanged() { this.viewChanged(); },

  removeGroup(i) {
    this.edit(p => {
      const name = p.groups[i].name;
      p.groups.splice(i, 1);
      p.rows = p.rows.filter(r => r.group !== i).map(r => (r.group > i ? { ...r, group: r.group - 1 } : r));
      for (const l of ["A", "B"]) if (p.trigger[l].valueGroup === name) p.trigger[l].valueGroup = "";
    });
  },

  // ---- acquisition

  run(mode) {
    let s;
    try { s = P.acquisitionSettings(this.project); } catch (e) { toast(`Trigger: ${e.message}.`, true); return; }
    this.send({ t: "run", mode, ...s });
  },

  halt() { this.send({ t: "halt" }); },
  advance() { if (this.busy) this.send({ t: "advance", phase: this.status.phase }); else this.run("immediate"); },
  get busy() { return this.status.phase !== "idle"; },

  monitor() {
    const channels = [...new Set(this.project.measurements.filter(m => MEASUREMENTS[m.type].hardware).map(m => m.wire))];
    const m = { t: "monitor", threshold: this.project.sample.threshold, channels }, key = JSON.stringify(m);
    if (key !== this.monitored && (this.worker || this.events?.readyState === 1)) { this.send(m); this.monitored = key; }
  },

  send(m) {
    if (this.worker) this.worker.postMessage(m);
    else if (this.events?.readyState === 1) { // one after the other, to keep their order
      const failed = () => toast("The server did not take a command.", true);
      this.sending = (this.sending || Promise.resolve()).then(() => fetch("command", { method: "POST", body: JSON.stringify(m) })).then(r => { if (!r.ok) failed(); }, failed);
    }
    else toast("There is no connection to the LogicPort.", true);
  },

  // The LogicPort is reached through `logicport serve` if that serves the page, or by the browser itself.
  // The address ?demo starts with simulated signals.
  async connect() {
    this.server = await fetch("server.json").then(r => r.ok, () => false);
    const link = DEMO ? "demo" : localStorage.link;
    this.openLink(link === "demo" || link === "usb" ? link : this.server ? "server" : "usb");
  },

  openLink(link) { this.link = link; if (link === "server") this.connectServer(); else this.connectWorker(); },

  connectServer() {
    const es = this.events = new EventSource("events");
    es.onopen = () => { this.monitored = ""; this.monitor(); };
    es.onmessage = e => this.receive(JSON.parse(e.data));
    es.onerror = () => {
      if (this.events !== es) return;
      this.offline("server not running");
      if (es.readyState === EventSource.CLOSED) setTimeout(() => { if (this.events === es) this.connectServer(); }, 1500);
    };
  },

  connectWorker() {
    const demo = this.link === "demo";
    if (!demo && !navigator.usb) { this.offline(isSecureContext ? "this browser cannot use USB, Chrome and Edge can" : "USB needs a page from https or localhost"); return; }
    const w = this.worker = new Worker(demo ? "device.js?demo" : "device.js", { type: "module" });
    w.onmessage = e => { if (e.data.t === "closed") w.done(); else if (this.worker === w) this.receive(e.data); };
    w.onerror = e => { this.offline(e.message || "the USB worker failed"); };
    this.monitored = "";
    this.monitor();
  },

  offline(error) {
    this.device = { connected: false, error };
    this.status = { ...this.status, phase: "idle" };
    this.showDevice();
  },

  async setLink(link) {
    localStorage.link = link;
    if (DEMO) history.replaceState(null, "", location.pathname);
    const w = this.worker, es = this.events;
    this.worker = this.events = null;
    this.offline("");
    if (w) await new Promise(done => { w.done = done; w.postMessage({ t: "close" }); setTimeout(done, 3000); });
    es?.close();
    this.openLink(link);
  },

  async chooseDevice() {
    try { await navigator.usb.requestDevice({ filters: [FILTER] }); } catch (e) { if (e.name !== "NotFoundError") toast(e.message, true); return; }
    if (this.link !== "usb") await this.setLink("usb");
    if ((await missingImages()).length) dialogs.firmware(this); else this.worker.postMessage({ t: "wake" });
  },

  deviceClick(b) {
    const d = this.device, r = b.getBoundingClientRect();
    if (d.choose) { this.chooseDevice(); return; }
    if (d.firmware) { dialogs.firmware(this); return; }
    const { link } = this, usb = link === "usb";
    const items = [navigator.usb && { label: usb ? "Choose the LogicPort…" : "Connect the LogicPort over USB…", action: () => this.chooseDevice() }, usb && navigator.usb && { label: "Load the firmware…", action: () => dialogs.firmware(this) }, navigator.usb && "-",
      this.server && { label: "Connect through the server", checked: link === "server", action: () => link === "server" || this.setLink("server") },
      this.server && navigator.usb && { label: "Connect from the browser", checked: usb, action: () => usb || this.setLink("usb") }, this.demoItem()].filter(Boolean);
    menu(items, r.left, r.bottom + 2);
  },

  demoItem() { return { label: "Demo signals", checked: this.link === "demo", action: () => this.link === "demo" || this.setLink("demo") }; },

  // Store an acquisition: the server writes it to its folder, the browser to one the user chose.
  store(content) {
    const { kind, name } = this.project.save;
    if (!this.worker) { this.send({ t: "save", kind, name, content }); return; }
    this.storing = (this.storing || Promise.resolve()).then(async () => {
      const dir = await stored("folder");
      if (!dir || await dir.queryPermission({ mode: "readwrite" }) !== "granted") throw new Error("choose the folder again in Save on acquisition");
      const base = name.replace(/[^\p{L}\p{N}_. -]/gu, "_").replace(/^[. ]+|[. ]+$/g, "").slice(0, 100) || "acquisition", ext = kind === "csv" ? ".csv" : ".json";
      for (let n = 1; ; n++) {
        const file = `${base}-${String(n).padStart(4, "0")}${ext}`;
        const used = await dir.getFileHandle(file).then(() => true, e => { if (e.name === "NotFoundError") return false; if (e.name === "TypeMismatchError") return true; throw e; });
        if (used) continue;
        const w = await (await dir.getFileHandle(file, { create: true })).createWritable();
        await w.write(content);
        await w.close();
        toast(`Saved ${dir.name}/${file}`);
        return;
      }
    }).catch(e => toast(`Saving failed: ${e.message}.`, true));
  },

  receive(m) {
    switch (m.t) {
      case "device": this.device = m; this.showDevice(); if (m.demo && this.runAtStart) { this.runAtStart = false; this.run("single"); } break;
      case "status": this.status = m; this.showStatus(); break;
      case "error": toast(m.message[0].toUpperCase() + m.message.slice(1) + (m.message.endsWith(".") ? "" : "."), true); break;
      case "saved": toast(`Saved ${m.path}`); break;
      case "capture": this.capture(P.captureFromServer(m.capture)); break;
    }
  },

  capture(cap) {
    const k = this.cap.period / cap.period, first = !this.real, p = this.project;
    if (k !== 1) { // keep times
      for (const c of CURSORS) if (p.cursors[c] !== null) p.cursors[c] = Math.round(p.cursors[c] * k);
      this.view = { ref: this.view.ref * k, scale: this.view.scale * k };
    }
    this.cap = cap;
    this.real = true;
    if (first) this.wave.zoomAll();
    this.wave.setView(this.view.ref);
    if (p.save.on) this.store(p.save.kind === "csv" ? P.csv(cap, p, this.interp) : JSON.stringify(this.content()));
  },

  // ---- files

  async open(file) {
    try {
      const name = file.name.replace(/\.(lpf|json|logicport)+$/i, "").replace(/\.logicport$/i, "");
      if (/\.lpf$/i.test(file.name)) {
        const v = parseLPF(new TextDecoder("latin1").decode(await file.arrayBuffer()));
        this.cap = v.capture || P.sampleCapture();
        this.real = !!v.capture;
        this.setProject(P.fromVendor(v, name));
        // a division of the vendor's grid is 124 pixels wide
        const scale = v.view.division / this.cap.period / 124;
        if (v.capture && scale) this.wave.setView(v.view.offset + (v.view.left ? (this.wave.width / 2 - 80) * scale : 0), scale); else this.wave.zoomAll();
      } else this.restore(JSON.parse(await file.text()), name);
      this.undo = []; this.redo = [];
    } catch (e) { toast(`${file.name} could not be opened: ${e.message}.`, true); }
  },

  save() { download(`${this.project.name}.logicport.json`, JSON.stringify(this.content()), "application/json"); },
  saveAs() { ask("Save as", "Name", this.project.name, v => { if (!v.trim()) throw new Error("Enter a name."); this.edit(p => { p.name = v.trim(); }); this.save(); }); },
  newProject() { this.undo.push(this.project); this.cap = P.sampleCapture(); this.real = false; this.view = { ref: 0, scale: 1 }; this.setProject(P.newProject()); },

  async export(o) {
    const { cap, project: p } = this, name = p.name;
    if (o.kind === "png") { this.wave.image().toBlob(b => download(`${name}.png`, b)); return; }
    if (o.kind === "sr") {
      download(`${name}.sr`, await sigrokSession(cap));
      return;
    }
    let from = 0, to = cap.total;
    if (o.range === "view") { from = Math.max(0, this.wave.toSample(0)); to = Math.min(to, this.wave.toSample(this.wave.width)); }
    if (o.range === "cursors") {
      const { A, B } = p.cursors;
      if (A === null || B === null) throw new Error("Place cursors A and B first.");
      from = cap.trigger + Math.min(A, B); to = cap.trigger + Math.max(A, B) + 1;
    }
    download(`${name}.csv`, P.csv(cap, p, this.interp, { ...o, from, to }), "text/csv");
  },

  // ---- positions

  position(name) { return this.cap.trigger + (name === "T" ? 0 : name === "R" ? this.view.ref : this.project.cursors[name] ?? NaN); },

  jump(name) {
    const at = this.position(name);
    if (isNaN(at)) toast(`Cursor ${name} is not shown. Right click in the waveforms to place it.`); else this.wave.goTo(at);
  },

  nextTransition(dir, row, from = this.cap.trigger + this.view.ref) {
    this.wave.layout();
    const at = this.wave.transition(from, dir, row);
    if (at === null) toast("No more transitions in this direction."); else this.wave.goTo(at);
  },

  waveMenu(e, sample, row) {
    const p = this.project, inside = sample >= 0 && sample < this.cap.total;
    menu([
      ...CURSORS.map(c => ({ label: `Place cursor ${c}`, color: CURSOR_COLORS[c], disabled: !inside, action: () => { this.wave.moveCursor(c, sample); this.buildRows(); } })), "-",
      { label: "Centre here", disabled: !inside, action: () => this.wave.goTo(sample) },
      row && { label: "Next transition of this signal", action: () => this.nextTransition(1, row, sample) },
      row && { label: "Previous transition of this signal", action: () => this.nextTransition(-1, row, sample) },
      row && row.kind !== "group" && { label: "Measure this signal", items: p.measurements.map((m, i) => ({ label: `${"ABCD"[i]}: ${MEASUREMENTS[m.type].name}`, disabled: !MEASUREMENTS[m.type].channel, action: () => this.edit(q => { q.measurements[i].wire = row.wire; }) })) },
      row && "-", ...(row ? [{ label: "Signal", items: this.rowItems(row) }] : this.addItems()), "-",
      { label: "Zoom to all data", key: "0", action: () => this.wave.zoomAll() },
      ...this.cursorItems(),
    ], e.clientX, e.clientY);
  },

  cursorItems() {
    const p = this.project;
    return [
      { label: "Show cursors", items: CURSORS.map(c => ({ label: `Cursor ${c}`, color: p.cursors[c] === null ? "transparent" : CURSOR_COLORS[c], checked: p.cursors[c] !== null,
        action: () => this.edit(q => { q.cursors[c] = q.cursors[c] === null ? Math.round(this.view.ref) : null; }) })) },
      { label: "Cursor tracking", items: [...CURSORS.map(c => ({ label: `${c} tracks ${p.tracks[c] || "none"}`, items: ["", ...CURSORS.filter(x => x !== c)].map(t => ({ label: t || "None", checked: p.tracks[c] === t, action: () => this.edit(q => { q.tracks[c] = t; }) })) })),
        "-", { label: "Interlock all", action: () => this.edit(q => CURSORS.forEach((c, i) => { q.tracks[c] = CURSORS[(i + 1) % 6]; })) }, { label: "Release all", action: () => this.edit(q => CURSORS.forEach(c => { q.tracks[c] = ""; })) }] },
      this.option("Cursors snap to transitions", "snap"),
    ];
  },

  option(label, key, on = true, off = false) {
    const v = this.project.options[key] === on;
    return { label, checked: v, action: () => this.edit(p => { p.options[key] = v ? off : on; }) };
  },

  rowItems(row) {
    const g = row.kind === "group" ? row.group : null, r = row.row, set = f => () => this.edit(p => f(p.rows[r], p));
    return [
      g && { label: g.decoder ? "Edit interpreter…" : "Edit group…", action: () => (g.decoder ? dialogs.editInterpreter : dialogs.editGroup)(this, row.index) },
      g && !g.decoder && { label: "Format", items: ["Hex", "Decimal", "Signed", "Binary", "ASCII"].map(f => ({ label: f, checked: g.format === f, action: () => this.edit(p => { p.groups[row.index].format = f; }) })) },
      g && !g.decoder && { label: "Analog waveform", checked: g.style === "Analog", action: () => this.edit(p => { p.groups[row.index].style = g.style === "Analog" ? "Bus" : "Analog"; }) },
      g && { label: row.expanded ? "Collapse" : "Expand", action: set(x => { x.expanded = !x.expanded; }) },
      !g && { label: "Rename…", action: () => ask("Signal name", WIRES[row.wire], this.project.signals[row.wire], v => this.edit(p => { p.signals[row.wire] = v.trim() || WIRES[row.wire]; })) },
      { label: "Colour", items: Object.entries(COLORS).map(([c, n]) => ({ label: n, color: c || "transparent", action: set(x => { x.color = c || undefined; }) })) },
      row.kind !== "child" && "-",
      row.kind !== "child" && { label: "Remove from display", key: "", action: () => this.edit(p => p.rows.splice(r, 1)) },
      "-", ...this.addItems(),
    ].filter(Boolean);
  },

  addItems() {
    return [
      { label: "Add rows…", action: () => dialogs.addRows(this) },
      { label: "New group…", action: () => dialogs.editGroup(this) },
      { label: "New interpreter", items: Object.entries(DECODERS).map(([k, d]) => ({ label: d.name, action: () => dialogs.editInterpreter(this, null, k) })) },
    ];
  },

  // ---- the table at the left

  buildRows() {
    const p = this.project, levels = ["A", "B"].filter(l => p.trigger.combine === "immediate" ? l === "A" : P.usesLevel(p.trigger.combine, l)), cols = p.options.valueColumns, narrow = NARROW.matches;
    const width = this.nameWidth ||= load("nameWidth", narrow ? 96 : 150);
    const widths = [width, ...(narrow ? [] : [66, 46]), ...levels.flatMap(() => (narrow ? [50, 40] : [58, 44])), ...cols.filter(c => c || !narrow).map(c => (c ? (narrow ? 86 : 96) : 62))];
    document.documentElement.classList.toggle("narrow", narrow);
    document.documentElement.style.setProperty("--columns", widths.map(w => w + "px").join(" "));
    document.documentElement.style.setProperty("--left", widths.reduce((a, b) => a + b) + "px");
    const places = [["", "–"], ["R", "Reference"], ["T", "Trigger"], ...CURSORS.map(c => [c, `Cursor ${c}`])];
    const grip = el("button", { class: "grip", tabIndex: -1, "aria-label": "Column width", style: { left: width + "px" } });
    grip.onpointerdown = e => { const x = e.clientX - this.nameWidth; grip.setPointerCapture(e.pointerId); grip.onpointermove = m => { this.nameWidth = Math.max(70, Math.min(420, m.clientX - x)); localStorage.nameWidth = this.nameWidth; const at = grip.style; this.sizeColumns(); at.left = this.nameWidth + "px"; }; };
    grip.onpointerup = () => { grip.onpointermove = null; this.wave.resize(); };
    this.widths = widths;
    $("corner").replaceChildren(el("div", {}, "Signal"), el("div", {}, "Wire"), el("div", {}, "Status"),
      ...levels.flatMap(l => [el("div", {}, `Pattern ${l}`), el("div", {}, `Edge ${l}`)]),
      ...cols.map((c, i) => el("div", { class: c ? "" : "unused" }, select(places, c, v => this.edit(q => { q.options.valueColumns[i] = v; }), { "aria-label": "Values at", style: { color: CURSOR_COLORS[c] || "" } }))), grip);
    const rows = P.displayRows(p);
    this.cells = { status: [], values: [] };
    const nodes = rows.map(r => this.rowNode(r, levels, cols));
    if (!nodes.length) nodes.push(el("div", { class: "empty" }, "No rows. ", el("button", { onclick: () => dialogs.addRows(this) }, "Add rows…")));
    $("rows").replaceChildren(...nodes);
    this.showStatus();
  },

  // In a frame with the attribute data-fit, the frame becomes as high as the signals need.
  fitFrame() {
    let frame = null;
    try { frame = window.frameElement; } catch { /* of another site */ }
    if (!frame || !("fit" in frame.dataset)) return;
    const fit = () => {
      if (this.tab !== "waves") return;
      const rows = [...$("rows").children].reduce((h, r) => h + r.getBoundingClientRect().height, 0);
      frame.style.height = `${Math.ceil(Math.max(420, Math.min(1000, innerHeight - $("scroller").clientHeight + rows)))}px`;
    };
    const sizes = new ResizeObserver(fit), watch = () => { sizes.disconnect(); for (const n of [$("tools"), $("top"), ...$("rows").children]) sizes.observe(n); fit(); };
    new MutationObserver(watch).observe($("rows"), { childList: true });
    watch();
  },

  sizeColumns() {
    this.widths[0] = this.nameWidth;
    document.documentElement.style.setProperty("--columns", this.widths.map(w => w + "px").join(" "));
    document.documentElement.style.setProperty("--left", this.widths.reduce((a, b) => a + b) + "px");
  },

  rowNode(r, levels, cols) {
    const p = this.project, g = r.kind === "group" ? r.group : null, node = el("div", { class: `rowline ${r.kind}`, style: { height: rowHeight(r) + "px" } });
    node.dataset.row = r.row;
    const name = el("div", { class: "name", title: g ? g.name : `${p.signals[r.wire]} (${WIRES[r.wire]})` },
      g && el("button", { class: "twist", "aria-label": r.expanded ? "Collapse" : "Expand", onclick: () => this.edit(q => { q.rows[r.row].expanded = !r.expanded; }) }, r.expanded ? "▾" : "▸"), el("span", {}, g ? g.name : p.signals[r.wire]));
    name.addEventListener("dblclick", e => { if (!e.target.closest("button")) this.rowItems(r).find(x => x.label.endsWith("…")).action(); });
    this.dragRow(name, r, node);
    node.append(name);
    if (g) node.append(el("div", { title: P.groupWires(g).map(w => WIRES[w]).join(" ") }, g.decoder ? "" : `${g.wires.length} bit`), el("div"));
    else {
      const chip = this.chip(r.wire), colors = this.leadColors(r.wire);
      chip.style.setProperty("--probe", colors.wire);
      chip.style.background = colors.contact;
      const status = el("div", { class: "status", title: "T toggles, H high, L low" });
      this.cells.status.push([r.wire, status]);
      node.append(el("div", {}, chip), status);
    }
    for (const l of levels) {
      const t = p.trigger[l];
      if (!g) {
        const pv = t.pattern[r.wire], ev = t.edge[r.wire];
        node.append(
          el("button", { class: "cell" + (pv !== "X" && t.usePattern ? " set" : ""), title: "Pattern: X any, 1, 0", onclick: e => this.setTerm(l, "pattern", r.wire, e.shiftKey ? "X" : PAT[pv]) }, pv),
          el("button", { class: "cell" + (ev && t.useEdge ? " set" : ""), title: "Edge: rising, falling, both", onclick: e => this.setTerm(l, "edge", r.wire, e.shiftKey ? "" : EDGE[ev]) }, EDGE_SIGN[ev] || "·"));
      } else if (g.decoder) node.append(el("div"), el("div"));
      else {
        const bits = g.wires.map(w => t.pattern[w]), set = bits.every(b => b !== "X");
        const text = bits.every(b => b === "X") ? "X" : set ? formatValue(bits.reduce((s, b, i) => s + (b === "1" ? 2 ** i : 0), 0), bits.length, g.format) : "mixed";
        node.append(el("button", { class: "cell" + (text !== "X" && t.usePattern ? " set" : ""), title: "Pattern value of the group", onclick: () => ask(`Pattern ${l} for ${g.name}`, "Value, such as 1Fh, 31 or 11111b; X for any", text === "mixed" ? "" : text, v => this.setGroupPattern(l, g, v)) }, text), el("div"));
      }
    }
    for (const c of cols) {
      const cell = el("div", { class: c ? "value" : "value unused" });
      this.cells.values.push([c, r, cell]);
      node.append(cell);
    }
    if (g?.style === "Analog" && !g.decoder) {
      const size = el("button", { class: "size", tabIndex: -1, "aria-label": "Row height" });
      size.onpointerdown = e => {
        const y = e.clientY, h = rowHeight(r);
        size.setPointerCapture(e.pointerId);
        size.onpointermove = m => { p.rows[r.row].height = Math.max(24, Math.min(400, h + m.clientY - y)); node.style.height = p.rows[r.row].height + "px"; this.wave.redraw(); };
      };
      size.onpointerup = () => { size.onpointermove = null; this.edited(); };
      node.append(size);
    }
    node.addEventListener("contextmenu", e => { e.preventDefault(); menu(this.rowItems(r), e.clientX, e.clientY); });
    return node;
  },

  // Setting a pattern or an edge turns its term on, and the trigger if there was none.
  setTerm(l, kind, wire, value) {
    this.edit(p => {
      const t = p.trigger[l];
      t[kind][wire] = value;
      this.adjustTerms(p, l);
    });
  },

  adjustTerms(p, l) {
    const t = p.trigger[l];
    t.useEdge = t.edge.some(Boolean);
    t.usePattern = t.pattern.some(x => x !== "X");
    if (t.useEdge && ["entered", "exited"].includes(t.when)) t.when = "true";
    if (t.useEdge) t.useDuration = false;
    if (p.trigger.combine === "immediate" && (t.useEdge || t.usePattern)) p.trigger.combine = l;
    if (p.trigger.combine === l && !t.useEdge && !t.usePattern && !t.useValue) p.trigger.combine = "immediate";
  },

  setGroupPattern(l, g, text) {
    const any = /^\s*x*\s*$/i.test(text), v = any ? 0 : parseValue(text);
    if (!(v >= 0 && v < 2 ** g.wires.length)) throw new Error(`Enter a value of ${g.wires.length} bits.`);
    this.edit(p => {
      g.wires.forEach((w, i) => { p.trigger[l].pattern[w] = any ? "X" : String(Math.floor(v / 2 ** i) % 2); });
      this.adjustTerms(p, l);
    });
  },

  dragRow(name, r, node) {
    name.addEventListener("pointerdown", e => {
      if (e.button || e.target.closest("button")) return;
      const y0 = e.clientY;
      let target = null;
      const clear = () => document.querySelectorAll(".rowline.before, .rowline.after").forEach(n => n.classList.remove("before", "after"));
      const move = m => {
        if (Math.abs(m.clientY - y0) < 5) return;
        node.classList.add("hot");
        clear();
        const over = document.elementFromPoint(e.clientX, m.clientY)?.closest(".rowline");
        if (!over) { target = null; return; }
        const at = +over.dataset.row, lines = [...document.querySelectorAll(`.rowline[data-row="${at}"]`)], a = lines[0].getBoundingClientRect(), z = lines.at(-1).getBoundingClientRect();
        const after = m.clientY > (a.top + z.bottom) / 2;
        target = at + (after ? 1 : 0);
        (after ? lines.at(-1) : lines[0]).classList.add(after ? "after" : "before");
      };
      const up = () => {
        name.removeEventListener("pointermove", move);
        node.classList.remove("hot");
        clear();
        if (target !== null && target !== r.row && target !== r.row + 1) this.edit(p => { const [x] = p.rows.splice(r.row, 1); p.rows.splice(target > r.row ? target - 1 : target, 0, x); });
      };
      name.setPointerCapture(e.pointerId);
      name.addEventListener("pointermove", move);
      name.addEventListener("pointerup", up, { once: true });
      name.addEventListener("pointercancel", () => { target = null; up(); }, { once: true });
    });
  },

  // ---- showing state

  showValues() {
    for (const [c, r, cell] of this.cells?.values || []) cell.textContent = c && !isNaN(this.position(c)) ? P.valueText(this.cap, this.project, this.interp, r, Math.floor(this.position(c))) : "";
  },

  showStatus() {
    const { high, low, phase, count } = this.status, on = (m, w) => Math.floor(m / 2 ** w) % 2 === 1;
    for (const [w, cell] of this.cells?.status || []) {
      const s = !this.device.connected ? "" : on(high, w) ? (on(low, w) ? "T" : "H") : on(low, w) ? "L" : "";
      if (cell.textContent !== s) { cell.textContent = s; cell.className = `status ${s}`; }
    }
    $("single").disabled = $("recurring").disabled = this.busy || !this.device.connected;
    $("halt").disabled = !this.busy;
    $("advance").disabled = !this.device.connected;
    if (!this.statusCells) return;
    this.statusCells.phase.classList.toggle("busy", this.busy);
    this.statusCells.phase.firstChild.textContent = PHASES[phase] || phase;
    this.statusCells.count.textContent = count ? `Acquisition ${count}` : "No acquisition yet";
    this.showMeasurements();
  },

  showDevice() {
    const d = this.device, n = $("device");
    n.className = d.connected ? "ok" : d.choose || d.firmware ? "ask" : "";
    n.textContent = d.connected ? (d.demo ? "Demo signals" : `LogicPort ${d.serial || ""}`) : d.choose ? "Connect the LogicPort…" : d.firmware ? "Load the firmware…" : `Not connected${d.error ? ": " + d.error : ""}`;
    this.showStatus();
  },

  showMeasurements() {
    if (!this.statusCells) return;
    const { cap, project: p } = this;
    p.measurements.forEach((m, i) => {
      const d = MEASUREMENTS[m.type], x = d.range ? this.position(m.x) : 0, y = d.range ? this.position(m.y) : 0;
      let v;
      if (d.hardware) v = this.status.freq?.[m.wire];
      else if (isNaN(x) || isNaN(y) || (d.channel && cap.missing.has(m.wire))) v = NaN;
      else v = measure(m.type, cap, m.wire, x, y);
      const text = !d.hardware && isNaN(v) ? "N/A" : formatMeasurement(m.type, v, cap.period, p.options.showSamples);
      const [label, value] = this.statusCells.measures[i];
      label.textContent = `${d.channel ? WIRES[m.wire] + " " : ""}${d.name}${d.range ? ` ${m.x}→${m.y}` : ""}`;
      value.textContent = text;
    });
  },

  triggerText() {
    const { trigger: t, signals } = this.project;
    if (t.combine === "immediate") return "None, store at once";
    const one = l => {
      const x = t[l], parts = [];
      if (x.useEdge) { const e = x.edge.map((v, i) => v && signals[i] + EDGE_SIGN[v]).filter(Boolean); parts.push(e.length > 2 ? `${e.length} edges` : e.join(" or ")); }
      if (x.usePattern) { const e = x.pattern.map((v, i) => v !== "X" && `${signals[i]}=${v}`).filter(Boolean); parts.push(e.length > 2 ? `pattern of ${e.length}` : e.join(" ")); }
      if (x.useValue) parts.push(`${x.valueGroup} ${x.valueOp} ${x.valueLow}${x.valueOp.includes("in") ? "–" + x.valueHigh : ""}`);
      if (x.useDuration) parts.push(`${x.durationOp} ${x.durationLow}`);
      return parts.join(", ") + (x.count > 1 && !x.useDuration ? ` ×${x.count}` : "");
    };
    return t.combine.split(" ").map(w => (w === "A" || w === "B" ? one(w) : w)).join(" ");
  },

  showControls() {
    const p = this.project, s = p.sample, state = s.mode === "state";
    $("rate").replaceChildren(...[...P.RATES].reverse().map(r => el("option", { value: r, selected: r === s.rate }, si(r, "Hz"))));
    if (state) $("rate").replaceChildren(el("option", {}, `${s.clock} ${s.clockEdge === "rising" ? "↑" : "↓"}`));
    $("rate").disabled = state;
    $("threshold").value = s.threshold.toFixed(2);
    $("thresholdRange").value = s.threshold;
    $("pretrigger").value = s.pretrigger;
    $("pretriggerOut").textContent = `${s.pretrigger} %`;
    $("triggerText").textContent = this.triggerText();
    $("title").textContent = p.name;
    document.title = `${p.name} – LogicPort`;
    if ($("notes").firstChild.value !== p.notes) $("notes").firstChild.value = p.notes;
  },

  setScheme(s) { this.scheme = localStorage.scheme = s; document.documentElement.dataset.scheme = s; this.wave?.redraw(); },

  setTab(t) {
    this.tab = t;
    for (const b of $("tabs").children) b.setAttribute("aria-selected", b.dataset.tab === t);
    for (const s of ["waves", "states", "notes"]) $(s).hidden = s !== t;
    this.states.box.hidden = t !== "states";
    if (t === "states") this.states.draw();
    this.wave.redraw();
  },

  menus() {
    const p = this.project, o = p.options, busy = this.busy, off = !this.device.connected;
    return {
      File: [{ label: "New", action: () => this.newProject() }, { label: "Open…", key: "⌘O", action: () => $("file").click() }, "-",
        { label: "Save", key: "⌘S", action: () => this.save() }, { label: "Save as…", action: () => this.saveAs() }, "-",
        { label: "Export data…", key: "⌘E", action: () => dialogs.exportData(this) }, { label: "Print…", action: () => print() }],
      Edit: [{ label: "Undo", key: "⌘Z", disabled: !this.undo.length, action: () => this.step(this.undo, this.redo) }, { label: "Redo", key: "⇧⌘Z", disabled: !this.redo.length, action: () => this.step(this.redo, this.undo) }, "-",
        { label: "Add rows…", action: () => dialogs.addRows(this) }, { label: "Remove all rows", action: () => this.edit(q => { q.rows = []; }) }],
      Options: [{ label: "Colour scheme", items: Object.entries(SCHEMES).map(([k, n]) => ({ label: n, checked: this.scheme === k, action: () => this.setScheme(k) })) }, "-",
        this.option("Show time", "showSamples", false, true), this.option("Show samples", "showSamples"), "-",
        this.option("Scale relative to the trigger", "relative", "trigger", "reference"), this.option("Scale relative to the reference", "relative", "reference", "trigger"), "-",
        this.option("Grid", "graticule"), this.option("Show the trigger", "showTrigger"), this.option("State list with all samples", "stateAll"), "-", ...this.cursorItems()],
      Setup: [{ label: "Signal names and logic sense…", action: () => dialogs.signalNames(this) }, { label: "Groups…", action: () => dialogs.manageGroups(this, false) }, { label: "Interpreters…", action: () => dialogs.manageGroups(this, true) },
        { label: "Measurements…", action: () => dialogs.measurements(this) }, "-", { label: "Sample mode…", key: "M", action: () => dialogs.sampleMode(this) }, { label: "Trigger…", key: "G", action: () => dialogs.triggerSetup(this) }],
      Acquisition: [{ label: "Single", key: "Space", disabled: busy || off, action: () => this.run("single") }, { label: "Recurring", key: "R", disabled: busy || off, action: () => this.run("recurring") },
        { label: busy ? "Trigger now" : "Store at once", key: "I", disabled: off, action: () => this.advance() }, { label: "Stop", key: "Esc", disabled: !busy, action: () => this.halt() }, "-", { label: "Save on acquisition…", checked: p.save.on, action: () => dialogs.saveOnAcquisition(this) }, "-", this.demoItem()],
      View: [{ label: "Zoom in", key: "+", action: () => this.wave.zoom(0.5) }, { label: "Zoom out", key: "−", action: () => this.wave.zoom(2) }, { label: "Zoom to all data", key: "0", action: () => this.wave.zoomAll() }, "-",
        { label: "Go to the trigger", key: "T", action: () => this.jump("T") }, ...CURSORS.filter(c => p.cursors[c] !== null).map(c => ({ label: `Go to cursor ${c}`, key: c, color: CURSOR_COLORS[c], action: () => this.jump(c) })), "-",
        { label: "Next transition", key: "N", action: () => this.nextTransition(1) }, { label: "Previous transition", key: "P", action: () => this.nextTransition(-1) }],
      Help: [{ label: "Connector pinout", key: "H", action: () => dialogs.pinout(this) }, { label: "Keys and pointer", key: "?", action: () => dialogs.shortcuts() }],
    };
  },

  key(e) {
    if (e.target.matches("textarea, input:not([type=range]):not([type=checkbox]), select") || document.querySelector("dialog[open]")) return;
    const k = e.key, mod = e.metaKey || e.ctrlKey, w = this.wave;
    const step = () => { w.moving = null; this.repeat = e.repeat ? Math.min(12, (this.repeat || 1) * 1.08) : 1; return Math.max(1, 10 * w.view.scale) * this.repeat; };
    let f;
    if (mod) f = { s: () => this.save(), o: () => $("file").click(), e: () => dialogs.exportData(this), z: () => (e.shiftKey ? this.step(this.redo, this.undo) : this.step(this.undo, this.redo)) }[k.toLowerCase()];
    else f = {
      " ": () => !this.busy && this.run("single"), r: () => !this.busy && this.run("recurring"), i: () => this.advance(), Escape: () => { closeMenus(); if (this.busy) this.halt(); },
      n: () => this.nextTransition(1), p: () => this.nextTransition(-1), t: () => this.jump("T"), "+": () => w.zoom(0.5), "=": () => w.zoom(0.5), "-": () => w.zoom(2), 0: () => w.zoomAll(),
      ArrowLeft: () => w.setView(this.view.ref - step()), ArrowRight: () => w.setView(this.view.ref + step()),
      ArrowUp: () => (this.tab === "states" ? this.states.scroll(-1) : w.scroller.scrollBy(0, -24)), ArrowDown: () => (this.tab === "states" ? this.states.scroll(1) : w.scroller.scrollBy(0, 24)),
      PageUp: () => (this.tab === "states" ? this.states.scroll(-20) : w.setView(this.view.ref - w.width * 0.4 * this.view.scale)), PageDown: () => (this.tab === "states" ? this.states.scroll(20) : w.setView(this.view.ref + w.width * 0.4 * this.view.scale)),
      Home: () => w.goTo(0), End: () => w.goTo(this.cap.total), m: () => dialogs.sampleMode(this), g: () => dialogs.triggerSetup(this), h: () => dialogs.pinout(this), "?": () => dialogs.shortcuts(),
      ...Object.fromEntries(CURSORS.map(c => [c.toLowerCase(), () => this.jump(c)])),
    }[k.length === 1 ? k.toLowerCase() : k];
    if (f) { e.preventDefault(); f(); }
  },

  start() {
    document.documentElement.dataset.scheme = this.scheme;
    this.wave = new WaveView(this, { scroller: $("scroller"), canvas: $("wave"), ruler: $("ruler"), overview: $("overview"), tip: $("tip") });
    const box = $("states");
    this.states = new StateList(this, { box, head: box.querySelector("thead"), body: box.querySelector("tbody"), bar: box.querySelector(".bar") });

    const bar = document.querySelector(".menubar");
    let current = null;
    const show = (b, name) => { [...bar.children].forEach(x => x.classList.toggle("open", x === b)); current = name; const r = b.getBoundingClientRect(); menu(this.menus()[name], r.left, r.bottom + 2); };
    for (const name of Object.keys(this.menus())) {
      const b = el("button", { role: "menuitem", onclick: () => { if (current === name) closeMenus(); else show(b, name); }, onpointerenter: () => { if (current && current !== name) show(b, name); } }, name);
      bar.append(b);
    }
    document.addEventListener("menusclosed", () => { if (!document.querySelector(".menu")) { current = null; [...bar.children].forEach(x => x.classList.remove("open")); } });

    // The page has its own menus; the free area below the signals offers to add some.
    document.addEventListener("contextmenu", e => {
      if (!e.defaultPrevented && e.target.closest("#scroller")) menu(this.addItems(), e.clientX, e.clientY);
      e.preventDefault();
    });

    const click = { single: () => this.run("single"), recurring: () => this.run("recurring"), advance: () => this.advance(), halt: () => this.halt(), triggerButton: () => dialogs.triggerSetup(this), pinout: () => dialogs.pinout(this),
      zoomIn: () => this.wave.zoom(0.5), zoomOut: () => this.wave.zoom(2), zoomAll: () => this.wave.zoomAll() };
    for (const [id, f] of Object.entries(click)) $(id).onclick = e => { f(); if (e.detail) $(id).blur(); };
    const sample = (id, key, f = x => x) => $(id).addEventListener("change", e => { const v = f(+e.target.value); if (isFinite(v)) this.edit(p => { p.sample[key] = v; }); else this.showControls(); });
    const volts = v => Math.max(-6, Math.min(6, v));
    sample("rate", "rate"); sample("threshold", "threshold", volts); sample("thresholdRange", "threshold", volts); sample("pretrigger", "pretrigger");
    $("thresholdRange").oninput = e => { $("threshold").value = (+e.target.value).toFixed(2); };
    $("pretrigger").oninput = e => { $("pretriggerOut").textContent = `${e.target.value} %`; };
    for (const b of $("tabs").children) b.onclick = () => this.setTab(b.dataset.tab);
    $("notes").firstChild.oninput = e => { this.project.notes = e.target.value; this.edited(); };
    $("file").onchange = e => { if (e.target.files[0]) this.open(e.target.files[0]); e.target.value = ""; };
    addEventListener("dragover", e => e.preventDefault());
    addEventListener("drop", e => { e.preventDefault(); if (e.dataTransfer.files[0]) this.open(e.dataTransfer.files[0]); });
    NARROW.addEventListener("change", () => { this.nameWidth = 0; this.buildRows(); this.wave.resize(); });
    addEventListener("keydown", e => this.key(e));
    addEventListener("pagehide", () => this.keep());

    const phase = el("div", { id: "phase" }, el("b")), count = el("span");
    phase.append(count);
    const measures = this.project.measurements.map((_, i) => {
      const label = el("span"), value = el("b");
      const b = el("button", { title: "Choose this measurement", onclick: e => { const r = b.getBoundingClientRect(); this.measureMenu(i, r); } }, label, value);
      return [label, value, b];
    });
    this.statusCells = { phase, count, measures };
    $("status").append(phase, ...measures.map(m => m[2]));

    $("device").onclick = e => this.deviceClick(e.currentTarget);
    this.setTab("waves");
    const old = load(SESSION, null);
    let restored = false;
    if (old) try { this.restore(old); restored = true; } catch (e) { console.error(e); }
    if (!restored) { this.setProject(DEMO ? demoProject() : this.project); requestAnimationFrame(() => this.wave.setView(DEMO ? 150 : 0, 1)); }
    this.runAtStart = DEMO && !restored;
    this.fitFrame();
    this.showDevice();
    this.connect();
  },

  measureMenu(i, r) {
    const m = this.project.measurements[i], d = MEASUREMENTS[m.type], set = (k, v) => () => this.edit(p => { p.measurements[i][k] = v; });
    const points = key => ["T", "R", ...CURSORS].map(c => ({ label: { T: "Trigger", R: "Reference" }[c] || `Cursor ${c}`, checked: m[key] === c, action: set(key, c) }));
    menu([...Object.entries(MEASUREMENTS).map(([k, x]) => ({ label: x.name, checked: m.type === k, action: set("type", k) })), "-",
      d.channel && { label: "Channel", items: WIRES.map((w, k) => ({ label: `${w}  ${this.project.signals[k]}`, checked: m.wire === k, action: set("wire", k) })) },
      d.range && { label: "From", items: points("x") }, d.range && { label: "To", items: points("y") }], r.left, r.top - 400);
  },
};

app.start();
