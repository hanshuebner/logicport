// The setup dialogs. They edit a copy, and hand it back with OK or Apply.

import { WIRES, FORMATS, si, parseTime } from "./capture.js";
import { DECODERS, defaults } from "./decoders.js";
import { keep, keepImages, missingImages, readImages, stored } from "./firmware.js";
import { MEASUREMENTS } from "./measure.js";
import { COMBINATIONS, CURSORS, acquisitionSettings, groupWires, usesLevel } from "./project.js";
import { check, dialog, el, field, input, select } from "./ui.js";

const copy = x => structuredClone(x);
const wireOptions = p => WIRES.map((w, i) => [i, p.signals[i] === w ? w : `${w}  ${p.signals[i]}`]);
const number = (v, set, props = {}) => el("input", { type: "number", value: v, ...props, oninput: e => { if (e.target.value !== "") set(+e.target.value); } });

export function signalNames(app) {
  const names = app.project.signals.slice(), inv = app.project.inverted.slice();
  const cell = i => el("div", { class: "namerow" }, app.chip(i), input(names[i], v => { names[i] = v.trim() || WIRES[i]; }, { "aria-label": WIRES[i] }),
    check("inverted", inv[i], v => { inv[i] = v; }));
  dialog("Signal names and logic sense", [el("p", { class: "hint" }, "Inversion happens in the LogicPort, before triggering and storing."),
    el("div", { class: "names" }, WIRES.map((_, i) => cell(i)))],
    [["Cancel"], ["OK", () => app.edit(p => { p.signals = names; p.inverted = inv; }), "primary"]], { class: "wide" });
}

// A choice of wires in order; the first is the lowest bit.
function wirePicker(app, wires, changed) {
  const box = el("div", { class: "picker" });
  const draw = () => {
    box.replaceChildren(el("div", { class: "pickgrid" }, WIRES.map((w, i) => {
      const at = wires.indexOf(i);
      return el("button", { type: "button", class: at >= 0 ? "on" : "", title: app.project.signals[i], "aria-pressed": at >= 0,
        onclick: () => { if (at >= 0) wires.splice(at, 1); else wires.push(i); draw(); changed?.(); } }, w, at >= 0 ? el("sup", {}, at) : "");
    })), el("div", { class: "row" },
      el("output", {}, wires.length ? `${wires.length} wires, highest bit first: ${[...wires].reverse().map(w => WIRES[w]).join(" ")}` : "no wires"),
      el("button", { type: "button", onclick: () => { wires.sort((a, b) => a - b); draw(); } }, "Sort"),
      el("button", { type: "button", onclick: () => { wires.reverse(); draw(); } }, "Reverse"),
      el("button", { type: "button", onclick: () => { wires.length = 0; draw(); } }, "Clear")));
  };
  draw();
  return box;
}

const freeName = (groups, base, self) => { let n = base, i = 2; while (groups.some((g, k) => k !== self && g.name === n)) n = `${base} ${i++}`; return n; };

export function editGroup(app, index = null) {
  const p = app.project, old = index === null ? null : p.groups[index];
  const g = old ? copy(old) : { name: freeName(p.groups, "Bus"), wires: [], format: "Hex", style: "Bus" };
  dialog(old ? "Edit group" : "New group", [
    field("Name", input(g.name, v => { g.name = v.trim(); })), wirePicker(app, g.wires),
    el("div", { class: "cols" }, field("Format", select(FORMATS, g.format, v => { g.format = v; })),
      field("Show as", select([["Bus", "Bus"], ["Analog", "Analog waveform"]], g.style, v => { g.style = v; }))),
    check("List the highest bit first when expanded", g.highestFirst, v => { g.highestFirst = v; })],
  [["Cancel"], ["OK", () => {
    if (!g.name) throw new Error("The group needs a name.");
    if (!g.wires.length) throw new Error("The group needs at least one wire.");
    storeGroup(app, index, g);
  }, "primary"]], { class: "wide" });
}

function storeGroup(app, index, g) {
  if (app.project.groups.some((x, i) => i !== index && x.name === g.name)) throw new Error(`There is another group named ${g.name}.`);
  app.edit(p => {
    if (index === null) { p.groups.push(g); p.rows.push({ group: p.groups.length - 1, expanded: false }); return; }
    for (const l of ["A", "B"]) if (p.trigger[l].valueGroup === p.groups[index].name) p.trigger[l].valueGroup = g.name;
    p.groups[index] = g;
  });
}

export function editInterpreter(app, index = null, type = "uart") {
  const p = app.project, old = index === null ? null : p.groups[index];
  let g = old ? copy(old) : { name: freeName(p.groups, DECODERS[type].name.split(" / ").pop()), decoder: type, settings: defaults(type) };
  const box = el("div", { class: "settings" });
  const control = (f, s) => {
    const set = v => { s[f.key] = v; };
    switch (f.type) {
      case "wire": return field(f.label, select([...(f.optional ? [[null, "Not used"]] : []), ...wireOptions(p)], s[f.key] ?? null, set));
      case "wires": return el("div", { class: "full" }, el("span", {}, f.label), wirePicker(app, s[f.key]));
      case "select": return field(f.label, select(f.options, s[f.key], set));
      case "number": return field(f.label, number(s[f.key], set, { min: f.min, max: f.max, step: "any" }));
      case "check": return check(f.label, s[f.key], set);
      case "time": {
        const i = input(si(s[f.key], "s"), v => { const t = parseTime(v); if (t > 0) set(t); i.value = si(s[f.key], "s"); });
        return field(f.label, i);
      }
    }
    return null;
  };
  const name = input(g.name, v => { g.name = v.trim(); });
  const draw = () => box.replaceChildren(...DECODERS[g.decoder].settings.map(f => control(f, g.settings)));
  draw();
  dialog(old ? "Edit interpreter" : "New interpreter", [
    el("div", { class: "cols" }, field("Name", name), field("Protocol", select(Object.entries(DECODERS).map(([k, d]) => [k, d.name]), g.decoder, v => {
      const auto = freeName(p.groups, DECODERS[g.decoder].name.split(" / ").pop(), index) === g.name;
      g = { name: g.name, decoder: v, settings: defaults(v) };
      if (auto) name.value = g.name = freeName(p.groups, DECODERS[v].name.split(" / ").pop(), index);
      draw();
    }))), box],
  [["Cancel"], ["OK", () => {
    if (!g.name) throw new Error("The interpreter needs a name.");
    for (const f of DECODERS[g.decoder].settings) if (f.type === "wires" && !g.settings[f.key].length) throw new Error("Choose the data wires.");
    storeGroup(app, index, g);
  }, "primary"]], { class: "wide" });
}

export function manageGroups(app, interpreters) {
  const list = el("ul", { class: "grouplist" });
  const draw = () => {
    const items = app.project.groups.map((g, i) => [g, i]).filter(([g]) => !!g.decoder === interpreters);
    list.replaceChildren(...items.map(([g, i]) => el("li", {}, el("b", {}, g.name),
      el("span", {}, (g.decoder ? DECODERS[g.decoder].name + ": " : "") + groupWires(g).map(w => WIRES[w]).join(" ")),
      el("button", { type: "button", onclick: () => { d.close(); (interpreters ? editInterpreter : editGroup)(app, i); } }, "Edit"),
      el("button", { type: "button", onclick: () => { app.removeGroup(i); draw(); } }, "Delete"))));
    if (!items.length) list.append(el("li", { class: "hint" }, interpreters ? "No interpreters yet." : "No groups yet."));
  };
  const d = dialog(interpreters ? "Interpreters" : "Groups", list,
    [[interpreters ? "New interpreter…" : "New group…", () => (interpreters ? editInterpreter : editGroup)(app)], ["Close", null, "primary"]]);
  draw();
}

export function addRows(app) {
  const p = app.project, chosen = new Set();
  const pick = (key, label) => check(label, false, v => (v ? chosen.add(key) : chosen.delete(key)));
  const shown = new Set(p.rows.map(r => (r.group !== undefined ? `g${r.group}` : `w${r.wire}`)));
  const groups = p.groups.map((g, i) => [`g${i}`, g.name]).filter(([k]) => !shown.has(k));
  const wires = WIRES.map((w, i) => [`w${i}`, el("span", {}, app.chip(i), " ", p.signals[i])]).filter(([k]) => !shown.has(k));
  dialog("Add rows", [groups.length ? el("h3", {}, "Groups and interpreters") : null, el("div", { class: "names" }, groups.map(([k, l]) => pick(k, l))),
    el("h3", {}, "Signals"), el("div", { class: "names" }, wires.map(([k, l]) => pick(k, l)))],
  [["Cancel"], ["Add", () => app.edit(p => { for (const k of chosen) p.rows.push(k[0] === "g" ? { group: +k.slice(1), expanded: false } : { wire: +k.slice(1) }); }), "primary"]], { class: "wide" });
}

export function measurements(app) {
  const m = copy(app.project.measurements), points = [["T", "Trigger"], ["R", "Reference"], ...CURSORS.map(c => [c, `Cursor ${c}`])];
  const body = el("div", { class: "measures" });
  const draw = () => body.replaceChildren(...m.map((x, i) => {
    const d = MEASUREMENTS[x.type];
    return el("div", { class: "row" }, el("b", {}, "ABCD"[i]), select(Object.entries(MEASUREMENTS).map(([k, v]) => [k, v.name + (v.hardware ? " (hardware counter)" : "")]), x.type, v => { x.type = v; draw(); }, { "aria-label": "Measurement" }),
      d.channel ? select(wireOptions(app.project), x.wire, v => { x.wire = v; }, { "aria-label": "Channel" }) : null,
      d.range ? [select(points, x.x, v => { x.x = v; }, { "aria-label": "From" }), "to", select(points, x.y, v => { x.y = v; }, { "aria-label": "To" })] : null);
  }));
  draw();
  dialog("Measurements", body, [["Cancel"], ["OK", () => app.edit(p => { p.measurements = m; }), "primary"]], { class: "wide" });
}

export function sampleMode(app) {
  const s = copy(app.project.sample), state = el("fieldset", {}), other = () => (s.clock === "CLK1" ? "CLK2" : "CLK1");
  const drawState = () => {
    state.disabled = s.mode !== "state";
    state.replaceChildren(el("legend", {}, "External clock"), el("div", { class: "cols" },
      field("Clock", select(["CLK1", "CLK2"], s.clock, v => { s.clock = v; drawState(); })), field("Edge", select(["rising", "falling"], s.clockEdge, v => { s.clockEdge = v; })),
      field("Sample", select([[-1, "before the edge"], [0, "at the edge"], [1, "after the edge"]], s.clockDelay, v => { s.clockDelay = v; })),
      field("Clock rate for time displays, Hz", number(s.clockRate, v => { s.clockRate = v; }, { min: 1, max: 5e8, step: "any" })),
      field("Sample only while", select([["off", "always"], ["high", `${other()} is high`], ["low", `${other()} is low`]], s.qualifier, v => { s.qualifier = v; }))));
  };
  drawState();
  const limit = (label, use, key) => el("div", { class: "row" }, check(label, s[use], v => { s[use] = v; }), number(s[key], v => { s[key] = v; }, { min: 0.05, max: 86400, step: "any", "aria-label": label }), "s");
  const apply = () => app.edit(p => {
    if (!(s.clockRate >= 1)) throw new Error("Enter the rate of the external clock.");
    Object.assign(p.sample, s);
  });
  dialog("Sample mode", [
    select([["timing", "Timing mode: internal clock"], ["state", "State mode: external clock"]], s.mode, v => { s.mode = v; drawState(); }, { "aria-label": "Mode" }), state,
    el("fieldset", {}, el("legend", {}, "Memory"), check("Compress repeated samples", s.compress, v => { s.compress = v; }),
      check("Store only channels on display or in the trigger", s.onlyShown, v => { s.onlyShown = v; }),
      el("p", { class: "hint" }, "Fewer changing channels give longer acquisitions. 500 MHz stores 2048 samples without compression.")),
    el("fieldset", {}, el("legend", {}, "Time limits"), limit("Before the trigger, at most", "usePreLimit", "preLimit"), limit("After the trigger, at most", "usePostLimit", "postLimit"),
      el("p", { class: "hint" }, "With compression, inputs that hardly change take long to fill the memory."))],
  [["Cancel"], ["Apply", apply, "keep"], ["OK", apply, "primary"]]);
}

export function triggerSetup(app) {
  const t = copy(app.project.trigger), body = el("div", { class: "levels" });
  const groups = app.project.groups.filter(g => !g.decoder).map(g => g.name);
  for (const l of ["A", "B"]) if (!groups.includes(t[l].valueGroup)) t[l].valueGroup = groups[0] || "";
  const names = { immediate: "No trigger, store at once", A: "Trigger on A", B: "Trigger on B", "A or B": "Trigger on A or B", "A and B": "Trigger on A and B, in any order", "A then B": "Trigger on A, then B" };

  const wires = (list, next, label) => el("div", { class: "pickgrid eight" }, WIRES.map((w, i) => {
    const b = el("button", { type: "button", title: app.project.signals[i], class: list[i] && list[i] !== "X" ? "on" : "", onclick: () => { list[i] = next(list[i]); draw(); } }, w, el("em", {}, label(list[i])));
    return b;
  }));
  const level = l => {
    const x = t[l], used = usesLevel(t.combine, l), set = (k, redraw) => v => { x[k] = v; if (redraw) draw(); };
    const term = (key, title, ...content) => el("section", { class: x[key] ? "term on" : "term" }, check(title, x[key], set(key, true)), x[key] ? content : null);
    return el("fieldset", { class: "level", disabled: !used }, el("legend", {}, `Level ${l}`),
      term("useEdge", "Edge on any of", wires(x.edge, e => ({ "": "r", r: "f", f: "b", b: "" })[e], e => ({ "": "–", r: "↑", f: "↓", b: "↕" })[e])),
      term("usePattern", x.useEdge ? "while the pattern is" : "Pattern",
        select(x.useEdge ? [["true", "present"], ["false", "absent"]] : [["true", "is present"], ["false", "is absent"], ["entered", "appears"], ["exited", "ends"]], x.when, set("when"), { "aria-label": "Pattern condition" }),
        wires(x.pattern, e => ({ X: "1", 1: "0", 0: "X" })[e], e => e)),
      term("useValue", x.useEdge ? "while the value of" : "Value of", el("div", { class: "row" }, select(groups, x.valueGroup, set("valueGroup"), { "aria-label": "Group" }),
        select([["=", "is"], ["!=", "is not"], ["<", "is below"], [">", "is above"], ["in", "is from"], ["not in", "is outside of"]], x.valueOp, set("valueOp", true), { "aria-label": "Comparison" }),
        input(x.valueLow, set("valueLow"), { size: 8, "aria-label": "Value" }), x.valueOp.includes("in") ? ["to", input(x.valueHigh, set("valueHigh"), { size: 8, "aria-label": "Upper value" })] : null),
        el("p", { class: "hint" }, "Decimal, 1Fh or 101b.")),
      term("useDuration", "for a duration", el("div", { class: "row" }, select([["=", "of"], [">", "longer than"], ["<", "shorter than"], ["in", "from"]], x.durationOp, set("durationOp", true), { "aria-label": "Comparison" }),
        input(x.durationLow, set("durationLow"), { size: 8, "aria-label": "Duration" }), x.durationOp === "in" ? ["to", input(x.durationHigh, set("durationHigh"), { size: 8, "aria-label": "Upper duration" })] : null,
        select([["s", "time"], ["samples", "samples"]], x.durationUnit, set("durationUnit"), { "aria-label": "Unit" }))),
      x.useDuration ? null : el("div", { class: "row" }, "Occurs", number(x.count, set("count"), { min: 1, max: 1048576, "aria-label": "Count" }), "times",
        check("in a row", x.consecutive, set("consecutive"))),
      check("Start with the condition not met", x.prequalify, set("prequalify")));
  };
  const draw = () => {
    for (const l of ["A", "B"]) if (t[l].useEdge && ["entered", "exited"].includes(t[l].when)) t[l].when = "true";
    body.replaceChildren(level("A"), level("B"));
  };
  draw();
  const apply = () => {
    for (const l of ["A", "B"]) {
      if (!usesLevel(t.combine, l)) continue;
      const x = t[l];
      if (x.useEdge && !x.edge.some(Boolean)) throw new Error(`Level ${l}: choose a channel for the edge.`);
      if (x.usePattern && x.pattern.every(v => v === "X")) throw new Error(`Level ${l}: choose channels for the pattern.`);
      if (!x.useEdge && !x.usePattern && !x.useValue) throw new Error(`Level ${l} has no condition.`);
      if (x.useEdge && x.useDuration) throw new Error(`Level ${l}: an edge has no duration.`);
    }
    acquisitionSettings({ ...app.project, trigger: t });
    app.edit(p => { p.trigger = copy(t); });
  };
  dialog("Trigger", [select(COMBINATIONS.map(c => [c, names[c]]), t.combine, v => { t.combine = v; draw(); }, { "aria-label": "Combination" }), body],
    [["Cancel"], ["Apply", apply, "keep"], ["OK", apply, "primary"]], { class: "widest" });
}

export function saveOnAcquisition(app) {
  const s = copy(app.project.save);
  // The browser asks for the folder; it has to be asked again after the page was closed.
  const folder = el("button", { type: "button", onclick: async () => {
    try { const d = await showDirectoryPicker({ id: "logicport", mode: "readwrite" }); await keep("folder", d); folder.textContent = d.name; ready = true; } catch (e) { if (e.name !== "AbortError") throw e; }
  } }, "Choose…");
  let ready = false;
  if (app.worker) stored("folder").then(async d => { if (d) { ready = await d.queryPermission({ mode: "readwrite" }) === "granted"; folder.textContent = ready ? d.name : `Choose ${d.name} again…`; } });
  dialog("Save on acquisition", [check("Store every acquisition on disk", s.on, v => { s.on = v; }),
    el("div", { class: "cols" }, field("Name", input(s.name, v => { s.name = v.trim() || "acquisition"; })), field("As", select([["project", "Project with data"], ["csv", "CSV list"]], s.kind, v => { s.kind = v; }))),
    app.worker ? field("Folder", folder) : null,
    el("p", { class: "hint" }, "Files get a running number", app.worker ? "." : ", in the server's save folder (~/LogicPort unless started with --save-dir).", " Use it with recurring acquisition to wait for rare events.")],
  [["Cancel"], ["OK", () => {
    if (s.on && app.worker && !ready) throw new Error("Choose a folder.");
    app.edit(p => { p.save = s; });
  }, "primary"]]);
}

export function firmware(app) {
  const file = el("input", { type: "file", multiple: true, accept: ".exe,.ccf,.bin" });
  dialog("Firmware", [el("p", {}, "The LogicPort needs firmware from Intronix. It comes with their software: download the ",
    el("a", { href: "http://www.pctestinstruments.com/downloads.htm", target: "_blank", rel: "noreferrer" }, "LogicPort installer"), " and choose the file here. It is read in the browser and not run."),
  field("Installer, LogicPort.ccf or image files", file),
  el("p", { class: "hint" }, "The firmware stays in this browser, so this is needed once.")],
  [["Cancel"], ["Load", async () => {
    if (!file.files.length) throw new Error("Choose a file.");
    await keepImages(await readImages(file.files));
    const missing = await missingImages();
    if (missing.length) throw new Error(`Still missing: ${missing.map(n => `image${n}.bin`).join(", ")}.`);
    app.worker?.postMessage({ t: "wake" });
  }, "primary"]]);
}

export function exportData(app) {
  const o = { kind: "csv", all: false, time: false, range: "all" };
  const csvOnly = el("fieldset", {}, el("legend", {}, "CSV"), field("Rows", select([[false, "One per change"], [true, "One per sample"]], o.all, v => { o.all = v; })),
    field("First column", select([[false, "Sample number"], [true, "Time from the trigger"]], o.time, v => { o.time = v; })),
    field("Range", select([["all", "All data"], ["view", "Part on display"], ["cursors", "Between cursors A and B"]], o.range, v => { o.range = v; })));
  dialog("Export data", [field("Format", select([["csv", "CSV, as the vendor software writes it"], ["sr", "sigrok session (.sr), for PulseView"], ["png", "Picture of the waveforms (.png)"]], o.kind, v => { o.kind = v; csvOnly.hidden = v !== "csv"; })), csvOnly],
    [["Cancel"], ["Export", () => app.export(o), "primary"]]);
}

// The input connector, looking into it with the notch up: odd pins in the upper row, pin 1 at the right.
// Each ten pins carry eight channels, a ground lead, and a ground without a lead or a clock.
const PINS = Array.from({ length: 40 }, (_, i) => {
  const ten = Math.floor(i / 10), k = i % 10, wire = k < 8 ? ten * 8 + k : k === 9 && ten % 2 ? 32 + (ten >> 1) : null;
  return { pin: i + 1, wire, lead: k < 9 || wire !== null };
});

export function pinout(app) {
  const cells = PINS.flatMap(({ pin, wire, lead }) => {
    const upper = pin % 2, column = 20 - Math.floor((pin - 1) / 2), ground = wire === null;
    const at = row => ({ gridColumn: String(column), gridRow: String(row) });
    const colors = app.leadColors(wire), name = ground ? "GND" : WIRES[wire], signal = ground ? "" : app.project.signals[wire];
    const chip = lead ? el("span", { class: "chip" }, name) : el("span", { class: "nolead" }, name);
    if (lead) { chip.style.setProperty("--probe", colors.wire); chip.style.background = colors.contact; if (ground) chip.style.color = "#e8ecea"; }
    return [el("div", { class: "signal" + (upper ? " upper" : ""), style: at(upper ? 1 : 6), title: signal }, signal),
      el("div", { class: "lead", style: at(upper ? 2 : 5) }, chip),
      el("div", { class: "pin" + (ground ? " ground" : ""), style: at(upper ? 3 : 4), title: `Pin ${pin}: ${name}${lead ? "" : ", no lead"}` }, pin)];
  });
  dialog("Connector pinout", [el("p", { class: "hint" }, "Looking into the connector on the LogicPort, notch up. Pin 1 is at the top right."),
    el("div", { class: "pinscroll" }, el("div", { class: "pinout" }, el("div", { class: "shroud" }), cells)),
    el("p", { class: "hint" }, "The small square is the wire colour, the background the contact colour. Pins 10 and 30 are ground without a lead. Ground is connected to the computer's chassis through USB.")],
    [["Close", null, "primary"]], { class: "widest" });
}

export function shortcuts() {
  const rows = [["Space", "Single acquisition"], ["R", "Recurring acquisition"], ["I", "End the current phase, trigger now"], ["Esc", "Stop"], ["H", "Connector pinout"],
    ["A – F, T", "Go to a cursor or the trigger"], ["N, P", "Next, previous transition"], ["+, −", "Zoom"], ["0", "Zoom to all data"], ["← →", "Scroll"], ["Home, End", "Start, end of the data"],
    ["Wheel, pinch", "Zoom at the pointer"], ["Sideways or Shift wheel, drag", "Scroll"], ["Alt wheel", "Scroll the rows"], ["Drag on the time scale", "Zoom to a range"], ["Click on the time scale", "Go there"],
    ["Double click, with Shift", "Zoom in, out"], ["Drag a cursor", "Snaps to transitions, not with Alt; Shift leaves tracking cursors"], ["Right click", "Menus for waveforms, signals, columns"], ["Drag a signal name", "Change the order"]];
  dialog("Keys and pointer", el("dl", { class: "keys" }, rows.flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)])), [["Close", null, "primary"]]);
}
