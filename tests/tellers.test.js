// Tellers in middleware.js: steekproef, zuinige verloopdatum, en de uitlezing in api/data-stats.js.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs"), path = require("node:path");
const laadEsm = (p) => import("data:text/javascript;base64," + fs.readFileSync(path.join(__dirname, "..", p)).toString("base64"));

const echt = { fetch: globalThis.fetch, random: Math.random };
let db, ttl, pakketten;
// Nagebootste Upstash: genoeg voor de commando's die de tellers gebruiken.
function voerUit([c, k, a, b]) {
  if (c === "EXPIRE") { if (!(k in db)) return 0; ttl.add(k); return 1; }
  if (c === "INCR") return (db[k] = (db[k] || 0) + 1);
  if (c === "HINCRBY") { db[k] ??= {}; return (db[k][a] = (db[k][a] || 0) + b); }
  if (c === "PFADD") { db[k] ??= new Set(); const n = db[k].size; db[k].add(a); return db[k].size > n ? 1 : 0; }
  if (c === "GET") return db[k] ?? null;
  if (c === "HGETALL") return Object.entries(db[k] || {}).flat().map(String);
  throw new Error("onbekend commando " + c);
}
beforeEach(() => {
  db = {}; ttl = new Set(); pakketten = [];
  Object.assign(process.env, { KV_REST_API_URL: "https://kv.test", KV_REST_API_TOKEN: "t", HA_STATS_TOKEN: "s" });
  globalThis.fetch = async (_, o) => {
    const cmds = JSON.parse(o.body);
    pakketten.push(cmds);
    return { ok: true, status: 200, json: async () => cmds.map((c) => ({ result: voerUit(c) })) };
  };
});
afterEach(() => {
  globalThis.fetch = echt.fetch; Math.random = echt.random;
  for (const k of ["KV_REST_API_URL", "KV_REST_API_TOKEN", "HA_STATS_TOKEN"]) delete process.env[k];
});
async function haalOp(m, pad, ua, extra) {
  const wacht = [];
  m.default(new Request("https://stroomvoorspeller.nl" + pad, { headers: { "user-agent": ua, "x-real-ip": "1.2.3.4", ...extra } }), { waitUntil: (p) => wacht.push(p) });
  await Promise.all(wacht);
}
const HA = "HomeAssistant/2026.12.3 aiohttp/3.14.5 Python/3.14";
const CHROME = "Mozilla/5.0 (X11) AppleWebKit/537.36 Chrome/158.0.0.0 Safari/537.36";

test("forecast.json telt scripts en Home Assistant 1 op 6", async () => {
  const m = await laadEsm("middleware.js");
  Math.random = () => 0.5;
  await haalOp(m, "/data/forecast.json", HA);
  await haalOp(m, "/data/forecast.json", "curl/8");
  assert.strictEqual(pakketten.length, 0);
  Math.random = () => 0.1;
  await haalOp(m, "/data/forecast.json", "curl/8");
  assert.ok(Object.keys(db).some((k) => k.startsWith("fc:ua6:")));
});

test("elke sleutel krijgt een verloopdatum, ook bij verschillende bezoekers door elkaar", async () => {
  const m = await laadEsm("middleware.js");
  Math.random = () => 0;
  const paden = ["/data/ha.json", "/data/forecast.json", "/data/ha-v2.json", "/data/ha-kwartier.json", "/data/tarief-markt.json", "/data/stroomprijs.ics", "/data/prices.json", "/widget.js", "/blueprints/auto-laden.yaml"];
  const uas = ["curl/8", CHROME, HA, HA + " stroomvoorspeller-ha/0.5.0", ""];
  for (let ronde = 0; ronde < 4; ronde++) for (const ua of uas) for (const p of paden) {
    await haalOp(m, p, ua, ua === CHROME ? { referer: "https://voorbeeld.nl/x" } : {});
    assert.deepStrictEqual(Object.keys(db).filter((k) => !ttl.has(k)), [], `${p} ${ua}`);
  }
});

test("daarna gaat er geen EXPIRE meer mee", async () => {
  const m = await laadEsm("middleware.js");
  Math.random = () => 0;
  for (let i = 0; i < 100; i++) await haalOp(m, "/data/ha.json", HA);
  const n = pakketten.flat().length;
  assert.strictEqual(n, 100 * 3 + 2 * 3);
});

test("mislukt de eerste verloopdatum, dan volgt een tweede poging", async () => {
  const m = await laadEsm("middleware.js");
  Math.random = () => 0;
  const goed = globalThis.fetch;
  globalThis.fetch = async (u, o) => (o.body.includes("EXPIRE") ? { ok: false, status: 500 } : goed(u, o));
  await haalOp(m, "/data/ha.json", "curl/8");
  assert.strictEqual(ttl.size, 0);
  globalThis.fetch = goed;
  await haalOp(m, "/data/ha.json", "curl/8");
  assert.strictEqual(ttl.size, 1);
});

test("data-stats telt de oude volledige en de nieuwe steekproeftelling goed op", async () => {
  const d = await laadEsm("api/data-stats.js");
  const dag = new Date().toISOString().slice(0, 10);
  const gisteren = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
  db[`fc:browser:${dag}`] = 2;
  db[`fc:ua:${dag}`] = { "curl/8": 5 };
  db[`fc:ua6:${dag}`] = { "curl/8": 2, wget: 1 };
  db[`fc:ua:${gisteren}`] = { "curl/8": 7 };
  let uit;
  const res = { setHeader() {}, status() { return this; }, json(x) { uit = x; } };
  await d.default({ url: "/api/data-stats?dagen=2", headers: { authorization: "Bearer s" } }, res);
  assert.deepStrictEqual(uit.dagen, [
    { dag, browsers: 12, overig: { "curl/8": 17, wget: 6 } },
    { dag: gisteren, browsers: 0, overig: { "curl/8": 7 } },
  ]);
  assert.deepStrictEqual(uit.per_user_agent, [{ user_agent: "curl/8", verzoeken: 24 }, { user_agent: "wget", verzoeken: 6 }]);
});
