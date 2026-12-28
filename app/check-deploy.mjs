/** Read-only release check for operators. Verify rendered routes and every configured testnet escrow, without signing. */
import assert from "node:assert/strict";

const site = new URL(process.argv[2] || "http://localhost:8787");
async function get(path, type, asset) {
  const response = await fetch(new URL(path, site.origin), {
    signal: AbortSignal.timeout(15000), cache: "no-store",
    headers: asset ? { "X-RefundRoute-Asset": asset } : {},
  });
  assert.ok(response.ok, `${path}: HTTP ${response.status}`);
  assert.ok(response.headers.get("content-type")?.includes(type), `${path}: expected ${type}, check the static routing`);
  return type === "json" ? response.json() : response.text();
}

async function verify() {
  for (const [path, id, bundle] of [["/", "live-pause", "app"], ["/proof.html", "tour", "proof"], ["/receipt.html", "verify-record", "receipt"]]) {
    const html = await get(path, "text/html");
    assert.ok(html.includes(`id="${id}"`) && html.includes(`/build/${bundle}.js`), `${path}: stale build or homepage fallback`);
    await get(`/build/${bundle}.js`, "javascript");
  }
  const proof = await get("/proof.json", "json");
  const run = await get("/benchmark.json", "json");
  assert.ok(proof.steps.length === 12 && run.steps.length === 32 && run.contract === proof.contract, "Unexpected testnet evidence");
  const deployment = await get("/api/config", "json");
  assert.ok(deployment.assets?.length, "No deployed assets");
  for (const asset of deployment.assets) {
    const config = await get("/api/config", "json", asset);
    const status = await get("/api/readiness", "json", asset);
    assert.ok(config.asset.code === asset && config.network === "testnet" && status.ready && status.contract === config.contract, `Invalid deployment: ${asset}`);
    assert.ok(config.faucetConfigured, `Demo faucet unavailable for ${asset}: check ISSUER_SECRET`);
    const page = await get("/api/orders?event=release_check", "json", asset);
    assert.ok(page.event === "release_check" && Array.isArray(page.orders), `Missing event index: ${asset}`);
    console.log(asset, config.contract, config.staffRequired ? "manager sign-in required" : "public demo");
  }
  console.log("Tour, receipts, proof, bundles and event APIs ready:", site.origin);
}

verify().catch(error => { console.error("Deployment check failed:", error.message); process.exitCode = 1; });
