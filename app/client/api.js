// JSON client for the worker API. Optional staff access lasts only in memory.
let staffKey = "";
export const assetRoute = new URLSearchParams(globalThis.location?.search).get("asset");
export function setStaffKey(key) { staffKey = key; }

export class ApiError extends Error {
  constructor(status, { code = "Error", message = "Request failed", rejected = false } = {}) {
    super(message);
    Object.assign(this, { status, code, rejected });
  }
}

export async function api(path, body) {
  let res;
  try {
    const headers = new Headers();
    if (assetRoute) headers.set("X-RefundRoute-Asset", assetRoute);
    if (body !== undefined) {
      headers.set("Content-Type", "application/json");
      if (staffKey) headers.set("Authorization", `Bearer ${staffKey}`);
    }
    res = await fetch(`/api/${path}`, { method: body === undefined ? "GET" : "POST", headers, body: JSON.stringify(body) });
  } catch {
    throw new ApiError(0, { code: "Offline", message: "Can't reach the server. Check your connection and try again." });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error);
  return data;
}

/** Polls a submitted transaction until the ledger records SUCCESS or FAILED. */
export async function settle(hash, { timeout = 90_000, request = api } = {}) {
  const until = Date.now() + timeout;
  for (let delay = 1000; Date.now() < until; delay = Math.min(delay * 1.5, 4000)) {
    await new Promise((r) => setTimeout(r, delay));
    const s = await request(`transactions/${hash}`).catch(() => null);
    if (s && (s.status === "SUCCESS" || s.status === "FAILED")) return s;
  }
  return { hash, status: "UNKNOWN" };
}
