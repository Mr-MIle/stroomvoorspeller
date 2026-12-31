// Openbaar overzicht: alleen met toestemming, vanaf 10 batterijen, een week vertraagd en zonder herkenbare gegevens.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const path = require("path"), { pathToFileURL } = require("url");
const { leesJson } = require("./hulp.js"), M = require("../public/batterij-besparing-model.js");
const laad = (f) => import(pathToFileURL(path.join(__dirname, "..", "ontvangstpunt", f)).href);
const NU = Date.parse("2026-12-20T12:00:00Z") / 1000, S = (i) => "sv1_" + String.fromCharCode(97 + i).repeat(43);
Date.now = () => NU * 1000;   // het ontvangstpunt leest de echte klok; zonder dit faalt de test zodra december te lang geleden is

async function start() {
  const w = await laad("worker.mjs"), d = await laad("delen.mjs"), { nepD1 } = await laad("lokaal.mjs"), opgehaald = [];
  const env = { DB: nepD1(), HAAL: async (u) => { opgehaald.push(u); return { ok: true, json: async () => leesJson(new URL(u).pathname.replace("/data/", "")) }; } };
  const vraag = async (m, p, k, b) => { const r = await w.default.fetch(new Request("https://x" + p, { method: m, headers: k ? { Authorization: "Bearer " + k } : {}, body: b && JSON.stringify(b) }), env); return { status: r.status, kop: r.headers, j: await r.json() }; };
  // 50 dagen: elke nacht 2,2 kWh laden, elke avond 2 kWh ontladen.
  const standen = async (k, factor = 1) => {
    const id = await w.sleutelId(k); let s = [0, 1e6, 0, 0, 0], per = {};
    for (let t = NU - 50 * 86400; t <= NU; t += 900) { const u = new Date(t * 1000).getUTCHours(), l = u >= 1 && u < 4 ? 183 * factor : 0, o = u >= 17 && u < 20 ? 167 * factor : 0; s = [t, s[1] + 200 + l, s[2] + o, s[3] + l, s[4] + o]; (per[Math.floor(t / 86400)] ??= []).push([...s, null]); }
    for (const [dag, r] of Object.entries(per)) env.DB.db.prepare("INSERT INTO dagen VALUES (?,?,?)").run(id, +dag, w.codeer(r));
  };
  const beurten = async (n, nu = NU) => { for (let i = 0; i < n; i++) await d.werkBij(env, nu, w.decodeer); };
  return { w, d, env, vraag, standen, beurten, opgehaald };
}

test("zonder keuze deelt niemand iets, en delen vraagt een geldige grootte", async () => {
  const { vraag, standen, beurten, env } = await start();
  await vraag("POST", "/v1/sleutel", S(0)); await standen(S(0)); await beurten(4);
  assert.deepEqual((await vraag("GET", "/v1/overzicht")).j, { v: 1, n: 0, nodig: 10 });
  assert.equal((await vraag("GET", "/v1/standen", S(0))).j.delen, null);
  for (const b of [{}, { v: 1, kwh: 7, zon: true }, { v: 1, kwh: 5 }, { v: 1, kwh: 5, zon: true, stand: "iets" }]) assert.equal((await vraag("POST", "/v1/delen", S(0), b)).status, 400);
  assert.equal((await vraag("POST", "/v1/delen", S(9), { v: 1, kwh: 5, zon: true })).status, 401);
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) n FROM delen").get().n, 0);
});

test("vanaf 10 batterijen openbaar, een week vertraagd en zonder herkenbare gegevens; stoppen werkt meteen", async () => {
  const { w, vraag, standen, beurten, opgehaald } = await start();
  for (let i = 0; i < 10; i++) {
    if (i === 9) { await beurten(8); assert.deepEqual((await vraag("GET", "/v1/overzicht")).j, { v: 1, n: 9, nodig: 10 }); }
    await vraag("POST", "/v1/sleutel", S(i)); await standen(S(i), 1 + i / 10);
    assert.equal((await vraag("POST", "/v1/delen", S(i), { v: 1, kwh: 5, zon: i % 2 === 0, stand: i ? "eigen" : undefined })).status, 200);
  }
  await beurten(3);
  const r = await vraag("GET", "/v1/overzicht"), o = r.j;
  assert.equal(o.n, 10); assert.equal(o.van, "2026-11-14"); assert.equal(o.tot, "2026-12-13");
  assert.equal(o.batterijen.length, 10); assert.equal(o.dagen.length, 30);
  assert.deepEqual(Object.keys(o.batterijen[0]).sort(), ["d", "kwh", "som", "stand", "zon"]);
  const tekst = JSON.stringify(o); for (let i = 0; i < 10; i++) assert.ok(!tekst.includes(await w.sleutelId(S(i))) && !tekst.includes(S(i)));
  assert.ok(opgehaald.length <= 6, "prijzen maar één keer per maand ophalen: " + opgehaald.length);
  assert.deepEqual((await vraag("GET", "/v1/standen", S(0))).j.delen, { kwh: 5, zon: true, stand: null });
  assert.equal(o.batterijen.filter((b) => b.stand === "eigen").length, 9);
  // Volgende dag: één dag erbij, en alleen die dag kost nog prijzen.
  const eerder = opgehaald.length; await beurten(6, NU + 86400);
  assert.equal((await vraag("GET", "/v1/overzicht")).j.tot, "2026-12-14"); assert.equal(opgehaald.length - eerder, 3);
  await vraag("DELETE", "/v1/delen", S(0));
  assert.deepEqual((await vraag("GET", "/v1/overzicht")).j, { v: 1, n: 9, nodig: 10 });
  await vraag("DELETE", "/v1/alles", S(1));
  assert.equal((await vraag("GET", "/v1/overzicht")).j.n, 8);
});

test("andere instelling: meteen zichtbaar en de dagen blijven staan; andere grootte: opnieuw rekenen", async () => {
  const { env, vraag, standen, beurten, d } = await start(), rij = () => env.DB.db.prepare("SELECT * FROM delen").get();
  await vraag("POST", "/v1/sleutel", S(0)); await standen(S(0)); await vraag("POST", "/v1/delen", S(0), { v: 1, kwh: 5, zon: true, stand: "eigen" }); await beurten(4);
  const eerst = rij(); assert.equal(eerst.stand, "eigen"); assert.equal(Object.keys(JSON.parse(eerst.data)).length, 30);
  await vraag("POST", "/v1/delen", S(0), { v: 1, kwh: 5, zon: true, stand: "handelen" });
  assert.deepEqual({ ...rij() }, { ...eerst, stand: "handelen" });
  assert.equal((await vraag("GET", "/v1/standen", S(0))).j.delen.stand, "handelen");
  await vraag("POST", "/v1/delen", S(0), { v: 1, kwh: 10, zon: true, stand: "handelen" });
  assert.equal(rij().tot, null); assert.equal(rij().data, "{}"); assert.equal(rij().kwh, 10);
  // De twee pagina's kennen precies dezelfde instellingen als het ontvangstpunt.
  const fs = require("fs"), pub = (f) => fs.readFileSync(path.join(__dirname, "..", "public", f), "utf8");
  for (const f of ["batterij-besparing.js", "batterijen-van-anderen.js"]) { const blok = /var STAND = \{([\s\S]*?)\}/.exec(pub(f))[1]; assert.deepEqual([...blok.matchAll(/(\w+): ["[]/g)].map((m) => m[1]), d.STANDEN, f); }
});

test("een gat in de prijzen houdt de rest niet tegen, een storing wordt later opnieuw geprobeerd", async () => {
  const { env, vraag, standen, beurten } = await start(), echt = env.HAAL;
  await vraag("POST", "/v1/sleutel", S(0)); await standen(S(0)); await vraag("POST", "/v1/delen", S(0), { v: 1, kwh: 5, zon: false });
  env.HAAL = async () => ({ ok: false, status: 500 }); await assert.rejects(beurten(1), /prijzen 500/);
  let keren = 0;
  env.HAAL = async (u) => { keren++; const j = await (await echt(u)).json(); return { ok: true, status: 200, json: async () => (j.prices ? { prices: j.prices.filter((p) => !p.time.startsWith("2026-12-05")) } : j) }; };
  await beurten(8);
  const data = JSON.parse(env.DB.db.prepare("SELECT data FROM delen").get().data);
  assert.equal(Object.keys(data).length, 29); assert.ok(!data["2026-12-05"]); assert.equal(keren, 6);
});

test("dagcijfers zijn gelijk aan wat de eigen pagina uitrekent", async () => {
  const { w, d, env, vraag, standen, beurten } = await start();
  await vraag("POST", "/v1/sleutel", S(0)); await standen(S(0)); await vraag("POST", "/v1/delen", S(0), { v: 1, kwh: 5, zon: false }); await beurten(4);
  const data = JSON.parse(env.DB.db.prepare("SELECT data FROM delen").get().data);
  const s = M.uitpakken((await vraag("GET", "/v1/standen", S(0))).j.dagen), p = new Map();
  for (const m of ["2026-11", "2026-12"]) { M.prijsTabel(leesJson(`archief15/${m}.json`).prices, p); M.vulMetUurprijs(leesJson(`archief/${m}.json`).prices, p); }
  const eigen = M.bereken(s, p, M.tarieven(leesJson("config.json"), { leverancier: "average" })).dagen;
  assert.equal(Object.keys(data).length, 30);
  for (const x of eigen) if (data[x.datum]) assert.ok(Math.abs(x.bespaard * 100 - data[x.datum][0]) <= 2.51, x.datum);
  assert.ok(d.GROOTTES.length);
});

test("omgewisselde, stilstaande en te korte reeksen vallen af", async () => {
  const { maakOverzicht, periode } = await laad("delen.mjs"), dagen = periode(NU);
  const rij = (x, n = 30) => ({ kwh: 5, zon: 0, data: JSON.stringify(Object.fromEntries(dagen.slice(0, n).map((d) => [d, x]))) });
  const goed = Array(10).fill(rij([20, 4, 3.5]));
  assert.equal(maakOverzicht([...goed, rij([20, 3, 4]), rij([0, 0, 0]), rij([20, 4, 3.5], 19)], dagen).n, 10);
  const o = maakOverzicht([...goed, rij([40, 4, 3.5], 20)], dagen);
  assert.equal(o.n, 11); assert.equal(o.batterijen[0].som, 1200); assert.equal(o.mid, 600); assert.equal(o.midKwh, 120);
});
