// The worker of the page, which owns the LogicPort on WebUSB.

import { Analyzer } from "./analyzer.js";
import { DemoAnalyzer } from "./demo.js";
import { loadImage } from "./firmware.js";
import { FILTER } from "./logicport.js";
import { Session } from "./session.js";

const demo = location.search === "?demo"; // simulated signals

async function connect() {
  if (demo) return new DemoAnalyzer();
  const d = (await navigator.usb.getDevices()).find(d => d.vendorId === FILTER.vendorId && d.productId === FILTER.productId);
  if (!d) return { choose: true };
  if (!await loadImage(7)) return { firmware: true };
  const a = new Analyzer(d, loadImage);
  await a.open();
  return a;
}

const session = new Session({ connect, demo, send: m => postMessage(m) });
onmessage = e => session.command(e.data);
if (navigator.usb) navigator.usb.onconnect = () => session.wake();
await session.run();
postMessage({ t: "closed" });
close();
