// Small helpers for elements, menus, dialogs and messages.

export function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null) continue;
    if (k === "class") e.className = v;
    else if (k === "style") Object.assign(e.style, v);
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k in e && k !== "list") e[k] = v;
    else e.setAttribute(k, v);
  }
  e.append(...children.flat().filter(c => c !== null && c !== undefined && c !== false));
  return e;
}

export const select = (options, value, onchange, props = {}) => {
  const s = el("select", { onchange: () => onchange?.(s.options[s.selectedIndex].v), ...props },
    options.map(o => { const [v, label] = Array.isArray(o) ? o : [o, String(o)]; const x = el("option", {}, label); x.v = v; x.selected = v === value; return x; }));
  s.get = () => s.options[s.selectedIndex]?.v;
  return s;
};

export const check = (label, value, onchange, props = {}) => {
  const i = el("input", { type: "checkbox", checked: !!value, onchange: () => onchange?.(i.checked), ...props });
  const l = el("label", { class: "check" }, i, label);
  l.input = i;
  return l;
};

export const input = (value, onchange, props = {}) => {
  const i = el("input", { type: "text", value: value ?? "", onchange: () => onchange?.(i.value), spellcheck: false, ...props });
  return i;
};

export const field = (label, ...controls) => el("label", { class: "field" }, el("span", {}, label), ...controls);

// ---- menus: items are {label, action, checked, disabled, key, items} or "-"

let open = [];
export function closeMenus(depth = 0) { while (open.length > depth) open.pop().remove(); if (!depth) document.dispatchEvent(new Event("menusclosed")); }

export function menu(items, x, y, depth = 0) {
  closeMenus(depth);
  const m = el("div", { class: "menu", role: "menu" });
  for (const item of items.filter(Boolean)) {
    if (item === "-") { m.append(el("hr")); continue; }
    if (item.title) { m.append(el("div", { class: "menutitle" }, item.title)); continue; }
    const b = el("button", { role: "menuitem", disabled: !!item.disabled, class: item.checked ? "on" : "" },
      el("i", {}, item.checked ? "✓" : ""), el("span", {}, item.label), el("kbd", {}, item.items ? "›" : item.key || ""));
    if (item.color) b.querySelector("i").replaceWith(el("i", { class: "swatch", style: { background: item.color } }));
    const sub = () => { const r = b.getBoundingClientRect(); menu(item.items, r.right - 2, r.top - 5, depth + 1); };
    b.addEventListener("pointerenter", () => { if (item.items) sub(); else closeMenus(depth + 1); });
    b.addEventListener("click", () => { if (item.items) sub(); else { closeMenus(); item.action?.(); } });
    m.append(b);
  }
  document.body.append(m);
  open.push(m);
  const r = m.getBoundingClientRect();
  m.style.left = Math.max(4, x + r.width > innerWidth - 4 ? (depth ? x - r.width - (open[depth - 1]?.offsetWidth || 0) + 4 : innerWidth - r.width - 4) : x) + "px";
  m.style.top = Math.max(4, Math.min(y, innerHeight - r.height - 4)) + "px";
  m.addEventListener("keydown", e => {
    const b = [...m.querySelectorAll("button:enabled")], i = b.indexOf(document.activeElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { b[(i + (e.key === "ArrowDown" ? 1 : b.length - 1)) % b.length]?.focus(); e.preventDefault(); }
    if (e.key === "ArrowLeft" && depth) closeMenus(depth);
    if (e.key === "ArrowRight" && b[i]?.lastChild.textContent === "›") { b[i].click(); open[depth + 1]?.querySelector("button")?.focus(); }
    e.stopPropagation();
    if (e.key === "Escape") closeMenus();
  });
  return m;
}
document.addEventListener("pointerdown", e => { if (open.length && !e.target.closest(".menu, .menubar")) closeMenus(); }, true);
window.addEventListener("blur", () => closeMenus());

// ---- dialogs

// buttons: [label, action]; an action that throws shows its message and keeps the dialog open.
export function dialog(title, body, buttons, props = {}) {
  const message = el("p", { class: "problem", role: "alert" });
  const d = el("dialog", { ...props, class: "dialog " + (props.class || "") });
  const close = () => { d.close(); d.remove(); };
  const run = async (action, keep) => {
    message.textContent = "";
    try { await action?.(); if (!keep) close(); } catch (e) { message.textContent = e.message; }
  };
  const row = buttons.map(([label, action, kind]) =>
    el("button", { type: kind === "primary" ? "submit" : "button", class: kind === "primary" ? "primary" : "", onclick: e => { e.preventDefault(); run(action, kind === "keep"); } }, label));
  const form = el("form", { onsubmit: e => { e.preventDefault(); row.find(b => b.type === "submit")?.click(); } },
    el("header", {}, el("h2", {}, title), el("button", { type: "button", class: "quiet", title: "Close", onclick: close }, "×")),
    el("div", { class: "content" }, body), message, el("footer", {}, row));
  d.append(form);
  d.addEventListener("keydown", e => e.stopPropagation());
  d.addEventListener("cancel", e => { e.preventDefault(); close(); });
  document.body.append(d);
  d.showModal();
  (d.querySelector(".content :is(input, select, textarea, button):enabled") || row.at(-1)).focus();
  return { close, d, message };
}

export function ask(title, label, value, action) {
  const i = input(value);
  dialog(title, field(label, i), [["Cancel"], ["OK", () => action(i.value), "primary"]]);
  i.select();
}

let toastTimer;
export function toast(text, error = false) {
  document.querySelector(".toast")?.remove();
  const t = el("div", { class: "toast" + (error ? " error" : ""), role: error ? "alert" : "status", onclick: () => t.remove() }, text);
  document.body.append(t);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.remove(), error ? 9000 : 4000);
}

export function download(name, content, type = "application/octet-stream") {
  const url = URL.createObjectURL(content instanceof Blob ? content : new Blob([content], { type }));
  el("a", { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
