// Access to the LogicPort and its firmware outside of a browser.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Analyzer } from "../web/static/analyzer.js";
import { DemoAnalyzer } from "../web/static/demo.js";
import { NEEDED, readImages } from "../web/static/firmware.js";
import { FILTER } from "../web/static/logicport.js";

export class Failure extends Error { constructor(result, message) { super(message); this.result = result; } }

const HOME = os.homedir();
export const FIRMWARE = process.env.LOGICPORT_FIRMWARE || path.join({ darwin: path.join(HOME, "Library", "Application Support"), win32: process.env.APPDATA || HOME }[process.platform]
  || process.env.XDG_DATA_HOME || path.join(HOME, ".local", "share"), "logicport");

const loadImage = async n => new Uint8Array(await fs.readFile(path.join(FIRMWARE, `image${n}.bin`)).catch(() => { throw new Failure("firmware", "the firmware is missing, run: logicport firmware INSTALLER"); }));

export async function keepFirmware(files) {
  const images = await readImages(await Promise.all(files.map(async f => ({ name: path.basename(f), arrayBuffer: async () => new Uint8Array(await fs.readFile(f)).buffer }))));
  await fs.mkdir(FIRMWARE, { recursive: true });
  for (const [n, d] of Object.entries(images)) await fs.writeFile(path.join(FIRMWARE, `image${n}.bin`), d);
  const have = await fs.readdir(FIRMWARE), missing = NEEDED.filter(n => !have.includes(`image${n}.bin`));
  if (missing.length) throw new Failure("firmware", `still missing: ${missing.map(n => `image${n}.bin`).join(", ")}`);
  return Object.keys(images).map(Number);
}

// An open analyzer.
export async function connect({ demo = false, serial } = {}) {
  if (demo) return new DemoAnalyzer();
  const { usb } = await import("usb");
  const found = (await usb.getDevices()).filter(d => d.vendorId === FILTER.vendorId && d.productId === FILTER.productId);
  const device = found.find(d => !serial || d.serialNumber === serial);
  if (!device) throw new Failure("missing", found.length ? `no LogicPort with the serial number ${serial}` : "no LogicPort is connected");
  await loadImage(7);
  const a = new Analyzer(device, loadImage);
  try { await a.open(); } catch (e) {
    if (e instanceof Failure) throw e;
    if (e.code === "busy") throw new Failure("busy", e.message);
    const hint = { linux: "; this user may lack access to the USB device, see the README on udev", win32: "; the device needs the WinUSB driver, see the README" }[process.platform] || "";
    throw new Failure("device", `${e.message}${hint}`);
  }
  return a;
}
