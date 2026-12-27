// The state list: one line per change or per sample, bound to the same reference position as the waveforms.

import { lowerBound } from "./capture.js";
import { CURSORS, annotationAt, displayRows, statePositions, valueText } from "./project.js";
import { CURSOR_COLORS } from "./wave.js";
import { formatLength } from "./measure.js";
import { el } from "./ui.js";

const ROW = 22;

export class StateList {
  constructor(app, { box, head, body, bar }) {
    Object.assign(this, { app, box, head, body, bar });
    this.rest = 0;
    this.key = "";
    box.addEventListener("wheel", e => {
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      this.scroll(e.deltaY * (e.deltaMode ? ROW : 1) / ROW);
    }, { passive: false });
    body.addEventListener("pointerdown", e => { if (!e.button) { this.drag = e.clientY; body.setPointerCapture(e.pointerId); } });
    body.addEventListener("pointermove", e => { if (this.drag !== undefined && e.buttons & 1) { this.scroll((this.drag - e.clientY) / ROW); this.drag = e.clientY; } });
    body.addEventListener("pointerup", () => { this.drag = undefined; });
    body.addEventListener("contextmenu", e => {
      const tr = e.target.closest("tr"), th = e.target.closest("td");
      if (!tr) return;
      e.preventDefault();
      app.waveMenu(e, +tr.dataset.at, this.rows[th.cellIndex - 1] || null);
    });
    const jump = e => { const r = bar.getBoundingClientRect(); this.show((e.clientY - r.top) / r.height * this.count); };
    bar.addEventListener("pointerdown", e => { bar.setPointerCapture(e.pointerId); jump(e); });
    bar.addEventListener("pointermove", e => { if (e.buttons & 1) jump(e); });
    new ResizeObserver(() => this.draw()).observe(box);
  }

  get all() { return this.app.project.options.stateAll; }
  get count() { return this.all ? this.app.cap.total : this.positions().length; }

  positions() {
    const { cap, project, interp } = this.app;
    const key = JSON.stringify([project.rows.map(r => [r.wire, r.group]), project.groups, project.cursors]);
    if (this.cap !== cap || this.key !== key) { this.list = statePositions(cap, project, interp); this.cap = cap; this.key = key; }
    return this.list;
  }

  at(i) { return this.all ? i : this.positions()[i]; }
  indexOf(pos) { return this.all ? Math.floor(pos) : Math.max(0, lowerBound(this.positions(), pos + 0.5) - 1); }

  scroll(lines) {
    this.rest += lines;
    const n = Math.trunc(this.rest);
    this.rest -= n;
    if (n) this.show(this.indexOf(this.app.cap.trigger + this.app.view.ref) + n);
  }

  show(i) {
    i = Math.max(0, Math.min(this.count - 1, Math.round(i)));
    this.app.wave.setView(this.at(i) - this.app.cap.trigger);
  }

  draw() {
    if (this.box.hidden || !this.app.cap) return;
    const { cap, project, interp, view } = this.app, o = project.options;
    this.rows = displayRows(project);
    const visible = Math.max(3, Math.floor((this.box.clientHeight - this.head.offsetHeight) / ROW)), centre = this.indexOf(cap.trigger + view.ref);
    const first = centre - Math.floor(visible / 2), origin = o.relative === "trigger" ? cap.trigger : cap.trigger + view.ref;
    this.head.replaceChildren(el("tr", {}, el("th", {}, o.showSamples ? "Samples" : "Time"),
      this.rows.map(r => el("th", { title: r.kind === "group" ? r.group.name : project.signals[r.wire] }, r.kind === "group" ? r.group.name : project.signals[r.wire]))));
    const marks = new Map();
    const mark = (pos, name, color) => { const i = this.indexOf(pos); if (!marks.has(i)) marks.set(i, []); marks.get(i).push([name, color]); };
    mark(cap.trigger, "T", "var(--trigger)");
    for (const c of CURSORS) if (project.cursors[c] !== null) mark(cap.trigger + project.cursors[c], c, CURSOR_COLORS[c]);
    const n = this.count, out = [];
    for (let i = first; i < first + visible; i++) {
      if (i < 0 || i >= n) { out.push(el("tr", { class: "void" }, el("td", { colSpan: this.rows.length + 1 }))); continue; }
      const at = this.at(i), tr = el("tr", { class: i === centre ? "centre" : "" });
      tr.dataset.at = at;
      tr.append(el("td", {}, (marks.get(i) || []).map(([m, c]) => el("mark", { style: { background: c } }, m)), (at < origin ? "−" : "+") + formatLength(Math.abs(at - origin), cap.period, o.showSamples, 12)));
      for (const r of this.rows) {
        const a = r.kind === "group" && r.group.decoder ? annotationAt(interp.get(cap, project, r.group).list, at) : null;
        tr.append(el("td", { class: r.kind === "group" ? (a ? (a.error ? "bad" : "decoded") : "") : "bit" }, valueText(cap, project, interp, r, at)));
      }
      out.push(tr);
    }
    this.body.replaceChildren(...out);
    const thumb = this.bar.firstElementChild, h = Math.max(4, Math.min(100, visible / n * 100));
    thumb.style.height = h + "%";
    thumb.style.top = (n > 1 ? centre / (n - 1) : 0) * (100 - h) + "%";
  }
}
