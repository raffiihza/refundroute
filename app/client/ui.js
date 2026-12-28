// Small DOM and formatting helpers shared by the UI modules.

import { fromUnits } from "../src/shared.js";

export const $ = (id) => document.getElementById(id);
export const store = {
  get: (k, fallback) => JSON.parse(localStorage.getItem(`rr.${k}`) ?? "null") ?? fallback,
  set: (k, v) => localStorage.setItem(`rr.${k}`, JSON.stringify(v)),
};
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const short = (s, n = 4) => (s ? `${s.slice(0, n)}…${s.slice(-n)}` : "");
let token = "TUSD7";
export function setToken(code) { token = code; }
export const amount = (units) => `${fromUnits(units)} ${token}`;
export const utc = (ts) => `${new Date(Number(ts) * 1000).toISOString().slice(11, 19)} UTC`;
export const utcFromMs = (ms) => utc(ms / 1000);

export function setStatus(el, text, kind = "") {
  if (!el) return;
  el.textContent = text;
  el.className = `status ${kind}`;
}
