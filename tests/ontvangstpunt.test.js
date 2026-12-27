// Het ontvangstpunt voor meterstanden, met SQLite in het geheugen in plaats van Cloudflare D1.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const path = require("path"), { pathToFileURL } = require("url");
const laad = (f) => import(pathToFileURL(path.join(__dirname, "..", "ontvangstpunt", f)).href);
const S = (l) => "sv1_" + l.repeat(43), nu = () => Math.floor(Date.now() / 1000);

async function start(extra) {
  const w = await laad("worker.mjs"), { nepD1 } = await laad("lokaal.mjs");
  const env = { DB: nepD1(), ...extra };
  const vraag = async (m, p, sleutel, body, kop) => {
    const r = await w.default.fetch(new Request("https://x" + p, { method: m, headers: { ...(sleutel && { Authorization: "Bearer " + sleutel }), ...kop }, body: body && (typeof body === "string" ? body : JSON.stringify(body)) }), env);
    const t = await r.text(); return { status: r.status, kop: r.headers, j: t ? JSON.parse(t) : null };
  };
  const alle = (j) => j.dagen.flatMap((d) => w.decodeer(JSON.stringify(d)));
  return { w, env, vraag, alle };
}
const bericht = (standen) => ({ v: 1, bron: "test", standen });

test("sleutel aanmelden, standen sturen, ophalen en wissen", async () => {
  const { vraag, alle, env } = await start(), t = nu() - 7200;
  assert.equal((await vraag("POST", "/v1/standen", S("a"), bericht([[t, 1, 1, 1, 1]]))).status, 401);
  assert.equal((await vraag("POST", "/v1/sleutel", S("a"))).status, 200);
  assert.equal((await vraag("POST", "/v1/standen", S("a"), bericht([[t, 100.5, 20.25, 3, 2.001, 54.4], [t + 900, 100.7, 20.25, 3, 2.101]]))).j.ontvangen, 2);
  // zelfde tijd opnieuw = overschrijven, nieuwe tijd = erbij
  await vraag("POST", "/v1/standen", S("a"), bericht([[t + 900, 100.8, 20.25, 3, 2.1], [t + 1800, 101, 20.3, 3, 2.2]]));
  const r = await vraag("GET", "/v1/standen", S("a"));
  assert.deepEqual(alle(r.j), [[t, 100500, 20250, 3000, 2001, 54], [t + 900, 100800, 20250, 3000, 2100, null], [t + 1800, 101000, 20300, 3000, 2200, null]]);
  assert.ok(!JSON.stringify(env.DB.db.prepare("SELECT * FROM sleutels").all()).includes("aaaa"), "de sleutel zelf staat niet in de database");
  assert.equal((await vraag("DELETE", "/v1/alles", S("a"))).status, 200);
  assert.equal((await vraag("GET", "/v1/standen", S("a"))).status, 401);
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) n FROM dagen").get().n, 0);
});

test("de ene sleutel ziet niets van de andere", async () => {
  const { vraag } = await start();
  for (const l of "ab") await vraag("POST", "/v1/sleutel", S(l));
  await vraag("POST", "/v1/standen", S("a"), bericht([[nu() - 60, 1, 1, 1, 1]]));
  assert.deepEqual((await vraag("GET", "/v1/standen", S("b"))).j, { laatst: null, delen: null, dagen: [] });
  await vraag("DELETE", "/v1/alles", S("b"));
  assert.equal((await vraag("GET", "/v1/standen", S("a"))).j.dagen.length, 1);
});

test("onzin wordt geweigerd en raakt de opgeslagen standen niet", async () => {
  const { vraag } = await start(), t = nu() - 60, k = S("a");
  await vraag("POST", "/v1/sleutel", k); await vraag("POST", "/v1/standen", k, bericht([[t, 1, 1, 1, 1]]));
  for (const [body, status, fout] of [
    ["{", 400, "geen_json"], [{ v: 2, standen: [] }, 400, "onbekend_formaat"], [bericht([]), 400, "geen_standen"],
    [bericht([[t, -1, 1, 1, 1]]), 400, "stand_onjuist"], [bericht([[t, "1", 1, 1, 1]]), 400, "stand_onjuist"], [bericht([[t, null, 1, 1, 1]]), 400, "stand_onjuist"],
    [bericht([[t, 1, 1, 1]]), 400, "regel_onjuist"], [bericht([[t + 0.5, 1, 1, 1, 1]]), 400, "tijd_onjuist"],
    [bericht([[t + 9999, 1, 1, 1, 1]]), 400, "tijd_in_toekomst"], [bericht([[t - 400 * 86400, 1, 1, 1, 1]]), 400, "tijd_te_oud"],
    [bericht([[t, 1, 1, 1, 1, 101]]), 400, "lading_onjuist"], [bericht(Array(1001).fill([t, 1, 1, 1, 1])), 413, "te_veel_regels"],
    ["x".repeat(70000), 413, "te_groot"],
  ]) { const r = await vraag("POST", "/v1/standen", k, body); assert.deepEqual([r.status, r.j.fout], [status, fout]); }
  assert.equal((await vraag("GET", "/v1/standen", k)).j.dagen.length, 1);
  assert.equal((await vraag("POST", "/v1/sleutel", "sv1_kort")).status, 401);
});

test("alleen de eigen site mag het in een browser lezen", async () => {
  const { vraag } = await start();
  assert.equal((await vraag("OPTIONS", "/v1/standen", null, null, { Origin: "https://stroomvoorspeller.nl" })).kop.get("Access-Control-Allow-Origin"), "https://stroomvoorspeller.nl");
  for (const o of ["https://evil.example", "http://localhost:8788"]) assert.equal((await vraag("OPTIONS", "/v1/standen", null, null, { Origin: o })).kop.get("Access-Control-Allow-Origin"), null);
});

test("vol, te vaak en opruimen", async () => {
  const { vraag, env, w } = await start(), n = nu(), D = 86400;
  const zet = env.DB.db.prepare("INSERT INTO sleutels (id, gemaakt, laatst) VALUES (?,?,?)");
  zet.run("actief", n - 300 * D, n - D); zet.run("stil", n - 300 * D, n - 93 * D); zet.run("nooit", n - 15 * D, null); zet.run("vers", n - 13 * D, null);
  const dag = env.DB.db.prepare("INSERT INTO dagen VALUES (?,?,'x')"), vandaag = Math.floor(n / D);
  dag.run("actief", vandaag - 1); dag.run("actief", vandaag - 397); dag.run("stil", vandaag - 93);
  await w.ruimOp(env, n);
  assert.deepEqual(env.DB.db.prepare("SELECT id FROM sleutels ORDER BY id").all().map((x) => x.id), ["actief", "vers"]);
  assert.deepEqual(env.DB.db.prepare("SELECT id, dag FROM dagen").all().map((x) => ({ ...x })), [{ id: "actief", dag: vandaag - 1 }]);
  for (let i = 2; i < w.MAX_KOPPELINGEN; i++) zet.run("k" + i, n, null);
  assert.equal((await vraag("POST", "/v1/sleutel", S("a"))).j.fout, "vol");
  env.LIMIET_NIEUW = { limit: async () => ({ success: false }) };
  assert.equal((await vraag("POST", "/v1/sleutel", S("a"))).status, 429);
});

test("de telling geeft alleen aantallen, per Home Assistant en Homey", async () => {
  const { vraag } = await start(), t = nu() - 900, leeg = { v: 1, gekoppeld: 0, ha: 0, homey: 0, anders: 0, nieuw7: 0, wacht: 0, delen: 0 };
  assert.deepEqual((await vraag("GET", "/v1/aantal")).j, leeg);
  for (const [k, bron] of [["a", "ha/0.4.0"], ["b", "homey/1"], ["c", "hallo"], ["d", null]]) {
    await vraag("POST", "/v1/sleutel", S(k));
    if (bron) assert.equal((await vraag("POST", "/v1/standen", S(k), { v: 1, bron, standen: [[t, 1, 1, 1, 1]] })).status, 200);
  }
  assert.deepEqual((await vraag("GET", "/v1/aantal")).j, { ...leeg, gekoppeld: 3, ha: 1, homey: 1, anders: 1, nieuw7: 3, wacht: 1 });
});

test("een volle dag past in 2,5 kB", async () => {
  const w = await laad("worker.mjs"); let a = 1e7, g = 2e6; const t = 1798761600;
  const s = w.codeer(Array.from({ length: 96 }, (_, i) => [t + i * 900, a += 137, 4310220, g += 211, 1650070, 50]));
  assert.ok(s.length < 2500, String(s.length));
});
