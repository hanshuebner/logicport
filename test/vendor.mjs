// Compare our interpreters with what the vendor software exports for its example projects.
// usage: node vendor.mjs DIR [NAME...]   DIR has ex_N.lpf and ex_N.csv
import fs from "node:fs";
import { parseLPF } from "../web/static/lpf.js";
import { DECODERS } from "../web/static/decoders.js";

const [dir, ...only] = process.argv.slice(2);
let bad = 0;
for (const f of fs.readdirSync(dir).filter(f => f.endsWith(".lpf")).sort()) {
  const n = f.slice(0, -4);
  if (only.length && !only.includes(n)) continue;
  const p = parseLPF(fs.readFileSync(`${dir}/${f}`, "latin1"));
  const csv = fs.readFileSync(`${dir}/${n}.csv`, "latin1").trim().split(/\r?\n/).map(l => l.slice(1, -1).split('","'));
  const head = csv[2], rows = csv.slice(3);
  for (const g of p.groups.filter(g => g.decoder)) {
    const col = head.indexOf(g.name);
    if (col < 0) continue;
    const cursor = c => p.cursors["ABCDEF".indexOf(c)];
    const ours = DECODERS[g.decoder].decode(p.capture, g.settings, cursor);
    // vendor: runs of equal text over the rows
    const v = [];
    for (const r of rows) {
      const t = r[col].trim().replace(/^[\x80-\x9f]$/, c => String(c.charCodeAt(0))); // codes without a character
      if (!v.length || v[v.length - 1].text !== t) v.push({ at: +r[0], text: t });
    }
    // the export shows equal neighbours as one, and no reset pulses
    const single = l => l.filter((x, i) => x !== l[i - 1]);
    const a = single(v.map(x => x.text).filter(x => x && x !== "-"));
    const o = single(ours.map(x => x.text).filter(x => x !== "RESET" && x !== "PRESENCE"));
    if (process.env.SHOW) { console.log("vendor", v.slice(0, 40).map(x => `${x.at}:${x.text}`).join(" | ")); console.log("ours  ", ours.slice(0, 40).map(x => `${x.start.toFixed(0)}:${x.text}`).join(" | ")); }
    const same = a.length === o.length && a.every((x, i) => x === o[i]);
    if (!same) bad++;
    console.log(`${same ? "ok  " : "DIFF"} ${n} ${g.name} (${g.decoder}): vendor ${a.length}, ours ${o.length}` +
      (same ? "" : `, first difference: ${(i => `${i}: ${a.slice(i, i + 4)} | ${o.slice(i, i + 4)}`)(a.findIndex((x, i) => x !== o[i]))}`));
  }
}
process.exit(bad ? 1 : 0);
