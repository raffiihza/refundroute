// JSON client for the worker API (see app/src/worker.js for the routes).

export class ApiError extends Error {
  constructor(status, { code = "Error", message = "Request failed", rejected = false } = {}) {
    super(message);
    Object.assign(this, { status, code, rejected });
  }
}

export async function api(path, body) {
  let res;
  try {
    res = await fetch(`/api/${path}`, body === undefined ? {} : {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, { code: "Offline", message: "Can't reach the server. Check your connection and try again." });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error);
  return data;
}

/** Polls a submitted transaction until the ledger records SUCCESS or FAILED. */
export async function settle(hash, { timeout = 90_000 } = {}) {
  const until = Date.now() + timeout;
  for (let delay = 1000; Date.now() < until; delay = Math.min(delay * 1.5, 4000)) {
    await new Promise((r) => setTimeout(r, delay));
    const s = await api(`transactions/${hash}`).catch(() => null);
    if (s && (s.status === "SUCCESS" || s.status === "FAILED")) return s;
  }
  return { hash, status: "UNKNOWN" };
}
