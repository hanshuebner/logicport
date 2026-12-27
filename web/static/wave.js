// The waveform window: drawing on canvas, scrolling, zooming and cursors.

import { WIRES, formatValue, lowerBound, si } from "./capture.js";
import { CURSORS, displayRows, groupWires } from "./project.js";
import { formatLength } from "./measure.js";

export const CURSOR_COLORS = { A: "#ff5a52", B: "#5b9dff", C: "#e86bff", D: "#ff9f2e", E: "#2ed3d9", F: "#f2dc3d" };
export const ROW_HEIGHT = 24;
export const rowHeight = r => (r.kind === "group" ? r.height || (r.group.style === "Analog" ? 72 : ROW_HEIGHT) : ROW_HEIGHT);

const RULER = 44, GRAB = 6;
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

export function tickStep(min) {
  const p = 10 ** Math.floor(Math.log10(min));
  return [1, 2, 5, 10].map(f => f * p).find(s => s >= min * 0.999999);
}

export class WaveView {
  constructor(app, dom) {
    Object.assign(this, { app }, dom); // scroller, canvas, ruler, overview, tip
    this.width = this.height = 0;
    this.hover = null;
    this.drag = null;
    this.glide = 0;
    this.frame = 0;
    new ResizeObserver(() => this.resize()).observe(this.canvas.parentElement);
    new ResizeObserver(() => this.redraw()).observe(this.overview);
    this.scroller.addEventListener("scroll", () => this.redraw());
    this.listen();
  }

  resize() {
    const box = this.canvas.parentElement.getBoundingClientRect();
    this.width = Math.max(50, Math.floor(box.width));
    this.height = this.scroller.clientHeight;
    this.redraw();
  }

  redraw() {
    if (!this.frame) this.frame = requestAnimationFrame(() => { this.frame = 0; this.draw(); });
  }

  // ---- positions

  get view() { return this.app.view; }
  get centre() { return this.app.cap.trigger + this.view.ref; }
  toSample(x) { return this.centre + (x - this.width / 2) * this.view.scale; }
  toX(sample) { return (sample - this.centre) / this.view.scale + this.width / 2; }

  setView(ref, scale = this.view.scale) {
    const c = this.app.cap, v = this.view;
    v.scale = clamp(scale, 0.01, Math.max(1, c.total * 4 / this.width));
    v.ref = clamp(ref, -c.trigger, c.total - c.trigger);
    this.app.viewChanged();
  }

  zoom(factor, x = this.width / 2) {
    const at = this.toSample(x), before = this.view.scale;
    const scale = clamp(before * factor, 0.01, Math.max(1, this.app.cap.total * 4 / this.width));
    this.setView(at - (x - this.width / 2) * scale - this.app.cap.trigger, scale);
  }

  zoomAll() {
    const c = this.app.cap;
    this.setView(c.total / 2 - c.trigger, c.total / this.width * 1.04);
  }

  // Let the view run to a position.
  goTo(sample) {
    const from = this.view.ref, to = sample - this.app.cap.trigger, t0 = performance.now();
    this.glide = 0;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches || Math.abs(to - from) / this.view.scale > 20 * this.width) {
      this.setView(to);
      return;
    }
    const id = this.moving = {};
    const step = t => {
      if (this.moving !== id) return;
      const k = clamp((t - t0) / 180, 0, 1);
      this.setView(k === 1 ? to : from + (to - from) * (1 - (1 - k) ** 3));
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  // The next transition in a direction, on one row or on any.
  transition(from, dir, row = null) {
    const rows = row ? [row] : this.rows;
    let best = null;
    for (const at of rows.map(r => this.edgesOf(r))) {
      let i = lowerBound(at, from);
      if (dir > 0) { while (i < at.length && at[i] <= from + 1e-6) i++; } else i--;
      const p = at[i];
      if (p !== undefined && p > 0 && (best === null || (dir > 0 ? p < best : p > best))) best = p;
    }
    return best;
  }

  edgesOf(row) {
    const { cap, project, interp } = this.app;
    if (row.kind !== "group") return cap.missing.has(row.wire) ? [] : cap.edges(row.wire).at;
    if (row.group.decoder) return interp.get(cap, project, row.group).list.map(a => a.start);
    return cap.changes(row.group.wires).at;
  }

  nearest(sample, row) {
    const lo = this.toSample(0), hi = this.toSample(this.width);
    let best = null;
    for (const dir of [-1, 1]) {
      const p = this.transition(dir < 0 ? sample + 1e-3 : sample - 1e-3, dir, row);
      if (p !== null && p >= lo && p <= hi && (best === null || Math.abs(p - sample) < Math.abs(best - sample))) best = p;
    }
    return best;
  }

  // ---- rows

  layout() {
    this.rows = displayRows(this.app.project);
    let y = 0;
    for (const r of this.rows) { r.top = y; r.h = rowHeight(r); y += r.h; }
    this.contentHeight = y;
  }

  rowAt(y) {
    const at = y + this.scroller.scrollTop;
    return this.rows.find(r => at >= r.top && at < r.top + r.h) || null;
  }

  // ---- drawing

  prepare(canvas, w, h, style = true) {
    const d = devicePixelRatio || 1, W = Math.round(w * d), H = Math.round(h * d);
    if (canvas.width !== W || canvas.height !== H) {
      canvas.width = W; canvas.height = H;
      if (style) { canvas.style.width = w + "px"; canvas.style.height = h + "px"; }
    }
    const g = canvas.getContext("2d");
    g.setTransform(d, 0, 0, d, 0, 0);
    g.clearRect(0, 0, w, h);
    return g;
  }

  draw() {
    if (!this.app.cap || !this.width) return;
    const css = getComputedStyle(document.documentElement), color = n => css.getPropertyValue(n).trim();
    this.colors = { bg: color("--wave-bg"), stripe: color("--wave-stripe"), trace: color("--trace"), grid: color("--grid"), text: color("--wave-text"),
      dim: color("--wave-dim"), fill: color("--trace-fill"), outside: color("--outside"), error: color("--error"), decoded: color("--decoded"), trigger: color("--trigger") };
    this.font = `12px ${color("--mono")}`;
    this.layout();
    if (this.canvas.offsetParent) {
      this.drawWaves(this.prepare(this.canvas, this.width, this.height));
      this.drawRuler(this.prepare(this.ruler, this.width, RULER));
    }
    this.drawOverview();
  }

  ticks() {
    const { cap, project, view } = this.app, o = project.options;
    const unit = o.showSamples ? 1 : cap.period;
    const origin = o.relative === "trigger" ? cap.trigger : this.centre;
    let step = tickStep(110 * view.scale * unit);
    if (step < unit) step = unit;
    const first = Math.ceil((this.toSample(0) - origin) * unit / step - 1e-9), last = Math.floor((this.toSample(this.width) - origin) * unit / step + 1e-9);
    const out = [];
    for (let i = first; i <= last && out.length < 200; i++) out.push({ x: this.toX(origin + i * step / unit), value: i * step });
    return { list: out, width: step / unit / view.scale, unit: o.showSamples ? "" : "s", origin: o.relative === "trigger" ? "T" : "R" };
  }

  drawWaves(g) {
    const { cap, project } = this.app, c = this.colors, o = project.options, W = this.width, H = this.height, top0 = this.scroller.scrollTop;
    g.fillStyle = c.bg;
    g.fillRect(0, 0, W, H);
    this.rows.forEach((r, i) => {
      const y = r.top - top0;
      if (i % 2 === 0 && y < H && y + r.h > 0) { g.fillStyle = c.stripe; g.fillRect(0, y, W, r.h); }
    });
    if (o.graticule) {
      g.strokeStyle = c.grid;
      g.beginPath();
      const t = this.ticks();
      for (const { x } of t.list) { const X = Math.round(x) + 0.5; g.moveTo(X, 0); g.lineTo(X, H); }
      g.stroke();
    }
    g.fillStyle = c.outside;
    const a = this.toX(0), b = this.toX(cap.total);
    if (a > 0) g.fillRect(0, 0, Math.min(a, W), H);
    if (b < W) g.fillRect(Math.max(b, 0), 0, W - Math.max(b, 0), H);

    g.font = this.font;
    g.textBaseline = "middle";
    for (const r of this.rows) {
      const y = r.top - top0;
      if (y > H || y + r.h < 0) continue;
      g.lineWidth = 1.25;
      const color = r.color || (this.app.scheme === "probe" && r.kind !== "group" ? this.app.probeColor(r.wire) : c.trace);
      if (r.kind !== "group") this.drawWire(g, r.wire, y, r.h, color);
      else if (r.group.decoder) this.drawAnnotations(g, r, y, color);
      else if (r.group.wires.some(w => cap.missing.has(w))) this.note(g, "not captured", y, r.h);
      else if (r.group.style === "Analog") this.drawAnalog(g, r, y, color);
      else this.drawBus(g, r, y, color);
    }
    this.drawHover(g, top0);
    this.drawLines(g, H);
  }

  drawLines(g, H) {
    const { cap, project } = this.app;
    const line = (sample, color, dash) => {
      const x = Math.round(this.toX(sample)) + 0.5;
      if (x < 0 || x > this.width) return;
      g.strokeStyle = color; g.lineWidth = 1; g.setLineDash(dash);
      g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke();
      g.setLineDash([]);
    };
    if (project.options.showTrigger) line(cap.trigger, this.colors.trigger, [2, 3]);
    for (const k of CURSORS) if (project.cursors[k] !== null) line(cap.trigger + project.cursors[k], CURSOR_COLORS[k], []);
    if (this.drag?.snap != null) {
      g.fillStyle = CURSOR_COLORS[this.drag.cursor];
      const x = this.toX(this.drag.snap);
      g.globalAlpha = 0.35; g.fillRect(x - 2, 0, 4, H); g.globalAlpha = 1;
    }
  }

  note(g, text, y, h) { g.fillStyle = this.colors.dim; g.textAlign = "left"; g.fillText(text, 8, y + h / 2); }

  drawWire(g, wire, y, h, color) {
    const { cap } = this.app;
    if (cap.missing.has(wire)) { this.note(g, "not captured", y, h); return; }
    const e = cap.edges(wire), hi = Math.round(y + 5) + 0.5, lo = Math.round(y + h - 4) - 0.5;
    const from = Math.max(0, this.toSample(-2)), to = Math.min(cap.total, this.toSample(this.width + 2));
    if (from >= to) return;
    let i = lowerBound(e.at, from), level = i ? e.level[i - 1] : e.initial, x = this.toX(from);
    g.beginPath();
    g.moveTo(x, level ? hi : lo);
    const fills = [];
    for (; i < e.at.length && e.at[i] < to; i++) {
      const nx = this.toX(e.at[i]);
      if (level) fills.push([x, nx - x]);
      g.lineTo(nx, level ? hi : lo);
      level = e.level[i];
      g.lineTo(nx, level ? hi : lo);
      x = nx;
    }
    const end = this.toX(to);
    if (level) fills.push([x, end - x]);
    g.lineTo(end, level ? hi : lo);
    g.fillStyle = color; g.globalAlpha = 0.13;
    for (const [fx, w] of fills) g.fillRect(fx, hi, w, lo - hi);
    g.globalAlpha = 1;
    g.strokeStyle = color; g.stroke();
  }

  drawBus(g, r, y, color) {
    const { cap } = this.app, { wires, format } = r.group, c = cap.changes(wires), n = c.at.length;
    const top = Math.round(y + 4) + 0.5, bottom = Math.round(y + r.h - 4) + 0.5, mid = (top + bottom) / 2;
    const from = this.toSample(-2), to = this.toSample(this.width + 2);
    g.strokeStyle = g.fillStyle = color;
    g.textAlign = "center";
    let dense = null;
    const flush = () => { if (dense) { g.globalAlpha = 0.45; g.fillRect(dense[0], top, dense[1] - dense[0], bottom - top); g.globalAlpha = 1; dense = null; } };
    g.beginPath();
    const labels = [];
    for (let i = Math.max(0, lowerBound(c.at, from) - 1); i < n && c.at[i] < to; i++) {
      const a = this.toX(c.at[i]), b = this.toX(i + 1 < n ? c.at[i + 1] : cap.total), w = b - a;
      if (w < 3) { if (dense) dense[1] = b; else dense = [a, b]; continue; }
      flush();
      const s = Math.min(3, w / 3);
      g.moveTo(a, mid); g.lineTo(a + s, top); g.lineTo(b - s, top); g.lineTo(b, mid); g.lineTo(b - s, bottom); g.lineTo(a + s, bottom); g.lineTo(a, mid);
      if (w > 12) labels.push([a, b, i]);
    }
    flush();
    g.stroke();
    g.fillStyle = this.colors.text;
    for (const [a, b, i] of labels) this.label(g, formatValue(cap.valueInRun(c.runs[i], wires), wires.length, format), a, b, mid);
  }

  // A text between two edges, in the part that is visible.
  label(g, text, a, b, y) {
    a = Math.max(a, 0); b = Math.min(b, this.width);
    if (g.measureText(text).width + 6 <= b - a) { g.fillText(text, (a + b) / 2, y + 0.5); return true; }
    return false;
  }

  drawAnalog(g, r, y, color) {
    const { cap } = this.app, { wires, format } = r.group, c = cap.changes(wires), n = c.at.length;
    const signed = format === "Signed", span = 2 ** wires.length;
    const Y = v => y + r.h - 5 - (signed && v >= span / 2 ? v - span / 2 : signed ? v + span / 2 : v) / Math.max(1, span - 1) * (r.h - 10);
    const from = this.toSample(-2), to = this.toSample(this.width + 2);
    g.beginPath();
    let started = false;
    for (let i = Math.max(0, lowerBound(c.at, from) - 1); i < n && c.at[i] < to; i++) {
      const x = this.toX(c.at[i]), v = Y(cap.valueInRun(c.runs[i], wires));
      if (started) g.lineTo(x, v); else g.moveTo(x, v);
      started = true;
      g.lineTo(this.toX(i + 1 < n ? c.at[i + 1] : cap.total), v);
    }
    g.strokeStyle = color; g.stroke();
  }

  drawAnnotations(g, r, y, color) {
    const { cap, project, interp } = this.app, { list, error } = interp.get(cap, project, r.group);
    if (error) { this.note(g, error, y, r.h); return; }
    const top = y + 4, h = r.h - 7, from = this.toSample(-2), to = this.toSample(this.width + 2);
    let a = 0, b = list.length;
    while (a < b) { const m = (a + b) >> 1; if (list[m].end < from) a = m + 1; else b = m; }
    g.textAlign = "center";
    let last = -Infinity;
    for (let i = a; i < list.length && list[i].start < to; i++) {
      const s = list[i], x0 = this.toX(s.start), x1 = this.toX(s.end), w = Math.max(1, x1 - x0);
      if (x1 - last < 0.7 && !s.error) continue; // drawn over by its neighbour
      last = x1;
      const edge = s.error ? this.colors.error : r.color || this.colors.decoded;
      g.fillStyle = edge; g.globalAlpha = w < 4 ? 0.8 : 0.24;
      g.beginPath(); g.roundRect(x0 + (w > 4 ? 0.75 : 0), top, w > 4 ? w - 1.5 : w, h, w > 8 ? 3 : 0); g.fill();
      g.globalAlpha = 1;
      if (w > 4) { g.strokeStyle = edge; g.lineWidth = 1; g.stroke(); }
      if (w > 10) { g.fillStyle = this.colors.text; this.label(g, s.text, x0, x1, top + h / 2); }
    }
  }

  // Dimension the pulse under the pointer.
  drawHover(g, top0) {
    const h = this.hover;
    if (!h || this.drag || !h.pulse) return;
    const y = h.row.top - top0 + h.row.h / 2, [a, b, n] = h.pulse;
    const X = [a, b, n].map(s => (s === null ? null : this.toX(s)));
    g.strokeStyle = g.fillStyle = this.colors.text; g.globalAlpha = 0.75; g.lineWidth = 1;
    g.beginPath(); g.moveTo(Math.max(X[0], 0), y + 0.5); g.lineTo(Math.min(X[2] ?? X[1], this.width), y + 0.5); g.stroke();
    for (const x of X) if (x !== null) g.fillRect(x - 0.5, y - 4, 1, 9);
    g.globalAlpha = 1;
  }

  drawRuler(g) {
    const { cap, project } = this.app, c = this.colors, W = this.width;
    g.fillStyle = c.bg; g.fillRect(0, 0, W, RULER);
    g.font = this.font; g.textAlign = "center"; g.textBaseline = "middle";
    const t = this.ticks();
    g.strokeStyle = c.dim; g.fillStyle = c.text;
    g.beginPath();
    for (const { x, value } of t.list) {
      const X = Math.round(x) + 0.5;
      g.moveTo(X, 24); g.lineTo(X, 32);
      for (let k = 1; k < 10; k++) if (t.width > 60) { const m = Math.round(x + t.width * k / 10) + 0.5; g.moveTo(m, k === 5 ? 26 : 29); g.lineTo(m, 32); }
      const text = Math.abs(value) < 1e-15 ? `${t.origin}+0` : (value > 0 ? "+" : "−") + (t.unit ? si(Math.abs(value), "s", 9) : Math.abs(value).toLocaleString("en"));
      g.fillText(text, x, 13);
    }
    g.stroke();
    const mark = (sample, name, color) => {
      const x = this.toX(sample);
      if (x < -8 || x > W + 8) return;
      g.fillStyle = color;
      g.beginPath(); g.moveTo(x - 7, 27); g.lineTo(x + 7, 27); g.lineTo(x + 7, 38); g.lineTo(x, 44); g.lineTo(x - 7, 38); g.fill();
      g.fillStyle = "#101312"; g.font = `bold 11px ${getComputedStyle(document.documentElement).getPropertyValue("--mono")}`;
      g.fillText(name, x, 33.5);
    };
    if (project.options.showTrigger) mark(cap.trigger, "T", c.trigger);
    for (const k of CURSORS) if (project.cursors[k] !== null) mark(cap.trigger + project.cursors[k], k, CURSOR_COLORS[k]);
    if (this.drag?.kind === "select") {
      g.fillStyle = c.trace; g.globalAlpha = 0.3;
      g.fillRect(Math.min(this.drag.x0, this.drag.x), 0, Math.abs(this.drag.x - this.drag.x0), RULER); g.globalAlpha = 1;
    }
  }

  // The buffer position bar: activity over all samples, and the part in view.
  drawOverview() {
    const box = this.overview.getBoundingClientRect(), { cap, project } = this.app;
    if (!box.width) return;
    const W = box.width, H = box.height, g = this.prepare(this.overview, W, H, false), c = this.colors, X = s => s / cap.total * W;
    g.fillStyle = c.bg; g.fillRect(0, 0, W, H);
    const cols = new Float32Array(Math.ceil(W));
    const at = cap.changes([...Array(34).keys()].filter(w => !cap.missing.has(w))).at;
    for (const s of at) cols[Math.min(cols.length - 1, Math.floor(X(s)))]++;
    const max = Math.max(1, ...cols);
    g.fillStyle = c.trace;
    for (let i = 0; i < cols.length; i++) {
      if (!cols[i]) continue;
      g.globalAlpha = 0.35 + 0.65 * cols[i] / max;
      const h = 3 + (H - 8) * Math.sqrt(cols[i] / max);
      g.fillRect(i, (H - h) / 2, 1, h);
    }
    g.globalAlpha = 1;
    const a = X(this.toSample(0)), b = X(this.toSample(this.width));
    g.fillStyle = c.text; g.globalAlpha = 0.16; g.fillRect(a, 0, Math.max(2, b - a), H);
    g.globalAlpha = 0.9; g.strokeStyle = c.text; g.lineWidth = 1;
    g.strokeRect(Math.round(a) + 0.5, 0.5, Math.max(2, Math.round(b - a)), H - 1);
    g.globalAlpha = 1;
    const line = (s, color) => { g.fillStyle = color; g.fillRect(Math.round(X(s)), 0, 1.5, H); };
    line(cap.trigger, c.trigger);
    for (const k of CURSORS) if (project.cursors[k] !== null) line(cap.trigger + project.cursors[k], CURSOR_COLORS[k]);
  }

  // ---- pointer

  cursorAt(x) {
    const { cap, project } = this.app;
    let best = null, dist = GRAB + 1;
    for (const k of CURSORS) {
      if (project.cursors[k] === null) continue;
      const d = Math.abs(this.toX(cap.trigger + project.cursors[k]) - x);
      if (d < dist) { best = k; dist = d; }
    }
    return best;
  }

  // Move a cursor, and those which track it.
  moveCursor(k, sample, track = true) {
    const { cap, project } = this.app, c = project.cursors;
    const to = Math.round(clamp(sample, 0, cap.total)) - cap.trigger, by = c[k] === null ? 0 : to - c[k];
    const moved = new Set([k]);
    c[k] = to;
    if (track && by) for (let again = true; again;) {
      again = false;
      for (const t of CURSORS) if (!moved.has(t) && moved.has(project.tracks[t]) && c[t] !== null) { moved.add(t); c[t] += by; again = true; }
    }
    this.app.cursorsChanged();
  }

  listen() {
    const start = (e, kind, el) => {
      if (e.button) return;
      const x = e.offsetX, cursor = this.cursorAt(x);
      this.moving = null; this.glide = 0;
      if (cursor) this.drag = { kind: "cursor", cursor, snap: null };
      else if (kind === "ruler" && !e.altKey) this.drag = { kind: "select", x0: x, x };
      else this.drag = { kind: "pan", x, ref: this.view.ref, speed: 0, time: e.timeStamp, last: x };
      el.setPointerCapture(e.pointerId);
      this.hideTip();
      e.preventDefault();
      document.activeElement?.blur?.();
    };
    const move = (e, el) => {
      const x = e.offsetX, d = this.drag;
      if (!d) {
        el.style.cursor = this.cursorAt(x) ? "ew-resize" : el === this.ruler ? "crosshair" : "grab";
        if (el === this.canvas) this.showHover(e);
        return;
      }
      if (d.kind === "pan") {
        const dt = e.timeStamp - d.time;
        if (dt > 0) { const k = Math.exp(-dt / 30); d.speed = k * d.speed + (1 - k) * (x - d.last) / dt; d.last = x; d.time = e.timeStamp; }
        el.style.cursor = "grabbing";
        this.setView(d.ref - (x - d.x) * this.view.scale);
      } else if (d.kind === "cursor") {
        const at = this.toSample(x);
        d.snap = this.app.project.options.snap && !e.altKey ? this.nearest(at, el === this.canvas ? this.rowAt(e.offsetY) : null) : null;
        this.moveCursor(d.cursor, at, !e.shiftKey);
        d.shift = e.shiftKey;
      } else { d.x = x; this.redraw(); }
    };
    const end = (e, el) => {
      const d = this.drag;
      this.drag = null;
      if (!d) return;
      el.style.cursor = "";
      if (d.kind === "cursor" && d.snap !== null) this.moveCursor(d.cursor, d.snap, !d.shift);
      if (d.kind === "pan" && e.timeStamp - d.time < 60 && Math.abs(d.speed) > 0.3) this.startGlide(d.speed);
      if (d.kind === "select") {
        const a = this.toSample(Math.min(d.x, d.x0)), b = this.toSample(Math.max(d.x, d.x0));
        if (Math.abs(d.x - d.x0) > 4) this.setView((a + b) / 2 - this.app.cap.trigger, (b - a) / this.width);
        else this.goTo(a);
      }
      this.redraw();
      this.app.edited();
    };
    for (const [el, kind] of [[this.canvas, "wave"], [this.ruler, "ruler"]]) {
      el.addEventListener("pointerdown", e => start(e, kind, el));
      el.addEventListener("pointermove", e => move(e, el));
      el.addEventListener("pointerup", e => end(e, el));
      el.addEventListener("pointercancel", () => { this.drag = null; this.redraw(); });
      el.addEventListener("pointerleave", () => this.hideTip());
      el.addEventListener("dblclick", e => this.zoom(e.shiftKey ? 2 : 0.5, e.offsetX));
      el.addEventListener("wheel", e => this.wheel(e), { passive: false });
      el.addEventListener("contextmenu", e => {
        e.preventDefault();
        this.hideTip();
        this.app.waveMenu(e, this.toSample(e.offsetX), kind === "wave" ? this.rowAt(e.offsetY) : null);
      });
    }
    const jump = e => {
      const box = this.overview.getBoundingClientRect();
      this.setView((e.clientX - box.left) / box.width * this.app.cap.total - this.app.cap.trigger);
    };
    this.overview.addEventListener("pointerdown", e => { this.moving = null; this.glide = 0; this.overview.setPointerCapture(e.pointerId); jump(e); });
    this.overview.addEventListener("pointermove", e => { if (e.buttons & 1) jump(e); });
    this.overview.addEventListener("wheel", e => { e.preventDefault(); this.zoom(1.0015 ** e.deltaY); }, { passive: false });
  }

  wheel(e) {
    e.preventDefault();
    this.moving = null; this.glide = 0;
    const unit = e.deltaMode ? 24 : 1, dx = e.deltaX * unit, dy = e.deltaY * unit;
    if (e.altKey) this.scroller.scrollTop += dy;
    else if (e.ctrlKey) this.zoom(1.01 ** dy, e.offsetX); // a pinch arrives like this
    else if (e.shiftKey) this.setView(this.view.ref + (dx || dy) * this.view.scale);
    else if (Math.abs(dx) > Math.abs(dy)) this.setView(this.view.ref + dx * this.view.scale);
    else this.zoom(1.0022 ** dy, e.offsetX);
    this.hideTip();
  }

  startGlide(speed) {
    this.glide = speed;
    let last = performance.now();
    const step = t => {
      const dt = Math.min(50, t - last);
      last = t;
      if (Math.abs(this.glide) < 0.02) { this.glide = 0; return; }
      this.setView(this.view.ref - this.glide * dt * this.view.scale);
      this.glide *= 0.995 ** dt;
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  hideTip() { this.tip.hidden = true; if (this.hover) { this.hover = null; this.redraw(); } }

  showHover(e) {
    const { cap, project, interp } = this.app, row = this.rowAt(e.offsetY), at = this.toSample(e.offsetX), o = project.options;
    if (!row || at < 0 || at >= cap.total) { this.hideTip(); return; }
    const len = n => formatLength(n, cap.period, o.showSamples);
    const lines = [];
    this.hover = { row, pulse: null };
    if (row.kind !== "group") {
      if (cap.missing.has(row.wire)) { this.hideTip(); return; }
      const ed = cap.edges(row.wire), i = lowerBound(ed.at, at + 1e-9), a = ed.at[i - 1], b = ed.at[i], n = ed.at[i + 1];
      const level = i ? ed.level[i - 1] : ed.initial;
      if (a !== undefined && b !== undefined) {
        this.hover.pulse = [a, b, n ?? null];
        lines.push([level ? "High" : "Low", len(b - a)]);
        if (n !== undefined) lines.push(["Period", len(n - a)], ["Frequency", si(1 / ((n - a) * cap.period), "Hz", 5)], ["Duty", ((level ? b - a : n - b) / (n - a) * 100).toFixed(1) + " %"]);
      } else lines.push(["Level", level ? "high" : "low"]);
    } else {
      let a, b, text, title = "";
      if (row.group.decoder) {
        const s = interp.get(cap, project, row.group).list.find(s => at >= s.start && at < s.end);
        if (!s) { this.hideTip(); return; }
        [a, b, text, title] = [s.start, s.end, s.text, s.title];
      } else {
        if (groupWires(row.group).some(w => cap.missing.has(w))) { this.hideTip(); return; }
        const c = cap.changes(row.group.wires), i = lowerBound(c.at, at + 1e-9) - 1;
        [a, b] = [c.at[i], c.at[i + 1] ?? cap.total];
        text = formatValue(cap.valueInRun(c.runs[i], row.group.wires), row.group.wires.length, row.group.format);
      }
      this.hover.pulse = null;
      lines.push(["Value", text]);
      if (title) lines.push(["", title]);
      lines.push(["Length", len(b - a)]);
    }
    lines.push(["At", len(Math.floor(at) - cap.trigger)]);
    this.tip.replaceChildren(...lines.flatMap(([k, v]) => { const s = document.createElement("span"), b = document.createElement("b"); s.textContent = k; b.textContent = v; return [s, b]; }));
    this.tip.hidden = false;
    const t = this.tip.getBoundingClientRect();
    this.tip.style.left = Math.min(e.clientX + 16, innerWidth - t.width - 8) + "px";
    this.tip.style.top = Math.min(e.clientY + 18, innerHeight - t.height - 8) + "px";
    this.redraw();
  }

  // The window as a picture, with the names of the rows.
  image() {
    const names = 150, w = this.width + names, h = this.contentHeight + RULER, d = 2, out = document.createElement("canvas");
    out.width = w * d; out.height = h * d;
    const g = out.getContext("2d"), waves = document.createElement("canvas"), keep = [this.height, this.scroller.scrollTop];
    this.height = this.contentHeight;
    const fake = { scrollTop: 0 }, scroller = this.scroller;
    this.scroller = fake;
    const draw = (canvas, height, f) => { canvas.width = this.width * d; canvas.height = height * d; const c = canvas.getContext("2d"); c.scale(d, d); f.call(this, c); };
    draw(waves, this.contentHeight, this.drawWaves);
    g.fillStyle = this.colors.bg; g.fillRect(0, 0, out.width, out.height);
    g.drawImage(waves, names * d, RULER * d);
    draw(waves, RULER, this.drawRuler);
    g.drawImage(waves, names * d, 0);
    this.scroller = scroller; this.height = keep[0];
    g.scale(d, d);
    g.fillStyle = this.colors.text; g.font = this.font; g.textBaseline = "middle";
    for (const r of this.rows) g.fillText(r.kind === "group" ? r.group.name : `${r.kind === "child" ? "  " : ""}${this.app.project.signals[r.wire]}  ${WIRES[r.wire]}`, 8, RULER + r.top + r.h / 2, names - 14);
    this.redraw();
    return out;
  }
}
