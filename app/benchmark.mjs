/** Run ten buyers through the testnet Worker and write public observations to stdout for measure.mjs. */
import worker from "./src/worker.js";
import { journey } from "./client/journey.js";

async function request(path, body) {
  const response = await worker.fetch(new Request(`http://localhost/api/${path}`, {
    method: body ? "POST" : "GET", body: JSON.stringify(body),
  }), process.env);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error.message);
  return result;
}

const event = `bench_${Date.now()}`;
console.error(event);
await request("readiness");
const run = await journey(await request("config"), event, (text, step) => console.error(text, step ?? ""), { count: 10, request });
console.log(JSON.stringify(run, null, 2));
