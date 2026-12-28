// The page with a LogicPort of this machine, for browsers without WebUSB.

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Session } from "../web/static/session.js";
import { connect } from "./device.js";

const STATIC = fileURLToPath(new URL("../web/static/", import.meta.url)), RELEASE = 3000, MAX_BODY = 64 << 20;
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };

// Store an acquisition under a new name.
async function save(dir, m) {
  const name = String(m.name ?? "").replace(/[^\p{L}\p{N}_. -]/gu, "_").replace(/^[. ]+|[. ]+$/g, "").slice(0, 100) || "acquisition";
  try {
    await fs.mkdir(dir, { recursive: true });
    for (let n = 1; ; n++) {
      const file = path.join(dir, `${name}-${String(n).padStart(4, "0")}${m.kind === "csv" ? ".csv" : ".json"}`);
      try { await fs.writeFile(file, String(m.content), { flag: "wx" }); return { t: "saved", path: file }; } catch (e) { if (e.code !== "EEXIST") throw e; }
    }
  } catch (e) { return { t: "error", message: `Saving failed: ${e.message}` }; }
}

export async function serve({ port = 1034, demo = false, serial, saveDir, browser = true }) {
  const clients = new Set(), files = new Set(await fs.readdir(STATIC));
  let last = 0;
  const send = (res, m) => res.write(`data: ${JSON.stringify(m)}\n\n`);
  const session = new Session({ demo, connect: () => connect({ demo, serial }), wanted: () => clients.size > 0 || Date.now() - last < RELEASE,
    send: m => { for (const c of clients) if (m.t !== "status" || c.writableLength < 1 << 20) send(c, m); } }); // a slow browser gets the next status

  const hosts = [`localhost:${port}`, `127.0.0.1:${port}`];
  const server = http.createServer(async (req, res) => {
    const reply = (code, type, body) => res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-cache" }).end(body);
    try {
      // only pages of this server may talk to it
      const { origin } = req.headers, url = new URL(req.url, "http://localhost");
      if (!hosts.includes(req.headers.host) || (origin && !hosts.includes(origin.replace("http://", "")))) return reply(403, "text/plain", "open this page as http://localhost\n");
      if (req.method === "POST" && url.pathname === "/command") {
        if (!origin) return reply(403, "text/plain", "no origin\n");
        const parts = [];
        let size = 0;
        for await (const p of req) { parts.push(p); if ((size += p.length) > MAX_BODY) return reply(413, "text/plain", "too large\n"); }
        const m = JSON.parse(Buffer.concat(parts).toString());
        if (m.t === "save") { const r = await save(saveDir, m); for (const c of clients) send(c, r); } else if (["run", "halt", "advance", "monitor"].includes(m.t)) session.command(m);
        return reply(200, "application/json", "{}");
      }
      if (req.method !== "GET" && req.method !== "HEAD") return reply(405, "text/plain", "not allowed\n");
      if (url.pathname === "/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
        clients.add(res);
        res.on("close", () => { clients.delete(res); last = Date.now(); });
        send(res, session.state);
        session.wake();
        return;
      }
      if (url.pathname === "/server.json") return reply(200, "application/json", '{"program":"logicport"}');
      const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      if (!files.has(name)) return reply(404, "text/plain", "not found\n");
      reply(200, TYPES[path.extname(name)] || "application/octet-stream", await fs.readFile(path.join(STATIC, name)));
    } catch (e) { if (res.headersSent) res.destroy(); else reply(e instanceof SyntaxError ? 400 : 500, "text/plain", `${e.message}\n`); }
  });
  await new Promise((ok, fail) => server.once("error", fail).listen(port, "127.0.0.1", ok));
  const url = `http://localhost:${port}/`;
  console.log(`${url}  (Ctrl-C ends)`);
  if (browser) {
    const [cmd, ...args] = { darwin: ["open", url], win32: ["cmd", "/c", "start", "", url] }[process.platform] || ["xdg-open", url];
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  }
  for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => { session.command({ t: "close" }); setTimeout(() => process.exit(0), 3000).unref(); });
  await session.run();
  process.exit(0);
}
