// Measurements between two positions of a capture.

import { lowerBound, si } from "./capture.js";

export const MEASUREMENTS = {
  frequency: { name: "Frequency", hardware: true, channel: true },
  period: { name: "Period", hardware: true, channel: true },
  interval: { name: "Interval", range: true },
  rate: { name: "Rate", range: true },
  transitions: { name: "Transitions", range: true, channel: true },
  cycles: { name: "Cycles", range: true, channel: true },
  duty: { name: "Duty", range: true, channel: true },
  nduty: { name: "1−Duty", range: true, channel: true },
  pwidth: { name: "+Width", range: true, channel: true },
  nwidth: { name: "−Width", range: true, channel: true },
};

// Average share and length of pulses of a level between a and b.
function pulses(edges, a, b, level) {
  let from = -1, count = 0, sum = 0;
  for (let i = lowerBound(edges.at, a); i < edges.at.length && edges.at[i] <= b; i++) {
    if (edges.level[i] === level) from = edges.at[i];
    else if (from >= 0) { sum += edges.at[i] - from; count++; from = -1; }
  }
  return count ? sum / count : NaN;
}

function duty(edges, a, b) {
  let first = -1, last = -1, high = 0, pending = 0;
  for (let i = lowerBound(edges.at, a); i < edges.at.length && edges.at[i] <= b; i++) {
    if (edges.level[i]) {
      if (first < 0) first = edges.at[i]; else high += pending;
      last = edges.at[i];
      pending = 0;
    } else if (first >= 0) pending = edges.at[i] - last;
  }
  return last > first ? high / (last - first) : NaN;
}

// The number a measurement gives: samples, a count or a ratio.
export function measure(type, cap, wire, x, y) {
  if (type === "interval" || type === "rate") return y - x;
  const [a, b] = x < y ? [x, y] : [y, x];
  const e = cap.edges(wire);
  switch (type) {
    case "transitions": case "cycles": {
      const n = lowerBound(e.at, b + 1) - lowerBound(e.at, a + 1);
      return type === "cycles" ? Math.floor(n / 2) : n;
    }
    case "duty": return duty(e, a, b);
    case "nduty": return 1 - duty(e, a, b);
    case "pwidth": return pulses(e, a, b, 1);
    case "nwidth": return pulses(e, a, b, 0);
  }
  return NaN;
}

export function formatLength(samples, period, showSamples, digits = 6) {
  if (!isFinite(samples)) return "N/A";
  return showSamples ? `${+samples.toFixed(2)} samples` : si(samples * period, "s", digits);
}

export function formatMeasurement(type, value, period, showSamples) {
  switch (type) {
    case "interval": case "pwidth": case "nwidth": return formatLength(value, period, showSamples);
    case "rate": return showSamples || !value ? "N/A" : si(1 / Math.abs(value * period), "Hz", 6);
    case "duty": case "nduty": return isFinite(value) ? value.toFixed(4) : "N/A";
    case "frequency": return value === undefined ? "–" : value ? `${value.toLocaleString("en")} Hz` : "0 Hz";
    case "period": return value === undefined ? "–" : value ? si(1 / value, "s", 6) : "N/A";
  }
  return String(value);
}
