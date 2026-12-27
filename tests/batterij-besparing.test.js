// Rekenmodel van /batterij-besparing, tegen een nagebootst huis waarvan de echte besparing bekend is.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const M = require("../public/batterij-besparing-model.js"), huis = require("./nagebootst-huis.js");
const { leesJson, bijna } = require("./hulp.js");
const config = { taxes: { year: 2026, energiebelasting_per_kwh: 0.0916, btw_factor: 1.21, per_jaar: { 2027: { energiebelasting_per_kwh: 0.088 } } }, belasting_per_jaar: { jaren: { 2026: { eb: 0.09161 }, 2027: { eb: 0.088 } } },
  suppliers: [{ id: "average", markup_per_kwh: 0.017, teruglevering: { opslag_per_kwh: -0.0127, per_jaar: { 2027: { opslag_per_kwh: -0.0113 } } } }] };
const T = M.tarieven(config, { leverancier: "average" }), K = (p, a, t) => M.kosten(p, T(2027), a, t);
const maand = (m) => M.vulMetUurprijs(leesJson(`archief/${m}.json`).prices, M.prijsTabel(leesJson(`archief15/${m}.json`).prices));

test("tarieven: altijd de regels vanaf 2027, eigen opslag gaat voor", () => {
  assert.deepEqual(T(2026), { eb: 0.088, btw: 1.21, opslag: 0.017, terug: -0.0113 });
  assert.deepEqual(M.tarieven(config, { leverancier: "eigen", opslag: 0.02, terug: 0.01 })(2028), { eb: 0.088, btw: 1.21, opslag: 0.02, terug: -0.01 });
  bijna(assert, K(0.1, 1, 0), (0.1 + 0.017 + 0.088) * 1.21, 1e-12); bijna(assert, K(0.1, 0, 1), -(0.1 - 0.0113), 1e-12);
});
test("meter zonder batterij, met de hand nagerekend", () => {
  assert.deepEqual(M.zonderBatterij(0.5, 0.25, 0), [0.5, 0.25]);
  assert.deepEqual(M.zonderBatterij(0, 0, 1), [1, 0]); assert.deepEqual(M.zonderBatterij(0, 2, 1), [0, 1]); assert.deepEqual(M.zonderBatterij(0, 0.25, 1), [0.75, 0]);
  assert.deepEqual(M.zonderBatterij(2, 0, -1), [1, 0]); assert.deepEqual(M.zonderBatterij(0.25, 0, -1), [0, 0.75]);
});
test("zonder zon klopt de besparing op de cent, met zon komt hij iets te laag uit", () => {
  for (const [m, zon] of [["2026-01", 0.8], ["2026-04", 2.8], ["2026-07", 3.6], ["2026-11", 0.8]]) {
    const prijzen = maand(m), a = huis({ prijzen, kosten: K }), ra = M.bereken(a.standen, prijzen, T);
    bijna(assert, ra.totaal.bespaard, a.echt, 0.05, m + " zonder zon"); assert.equal(ra.fout.gat + ra.fout.sprong + ra.fout.geenPrijs, 0);
    const b = huis({ prijzen, kosten: K, zon }), rb = M.bereken(b.standen, prijzen, T).totaal.bespaard;
    assert.ok(rb <= b.echt + 0.05 && rb > b.echt * 0.8, `${m} met zon: ${rb} tegen ${b.echt}`);
  }
});
test("een batterij die stilstaat bespaart precies niets", () => {
  const prijzen = maand("2026-07"), r = M.bereken(huis({ prijzen, zon: 3, stil: true }).standen, prijzen, T);
  bijna(assert, r.totaal.bespaard, 0, 1e-9); assert.deepEqual(M.controle(r), ["batterij_stil"]);
});
test("berichten die niet precies op het kwartier komen geven bijna hetzelfde", () => {
  const prijzen = maand("2026-11"), { standen } = huis({ prijzen }), goed = M.bereken(standen, prijzen, T).totaal.bespaard;
  const scheef = standen.map((x, i) => { const y = standen[i + 1] || x, f = 20 / 900; return [x[0] + 20, ...[1, 2, 3, 4].map((k) => x[k] + (y[k] - x[k]) * f), x[5]]; });
  bijna(assert, M.bereken(scheef, prijzen, T).totaal.bespaard, goed, goed * 0.02);
});
test("gaten en sprongen tellen niet mee en worden geteld", () => {
  const prijzen = maand("2026-11"), { standen } = huis({ prijzen }), r = M.bereken(standen, prijzen, T);
  const gat = M.bereken(standen.filter((_, i) => i < 100 || i > 120), prijzen, T);
  assert.equal(gat.fout.gat, 22); assert.equal(gat.totaal.kwartieren, r.totaal.kwartieren - 22);
  const klein = M.bereken(standen.filter((_, i) => i !== 100), prijzen, T); assert.equal(klein.fout.gat, 0);
  const nieuweMeter = M.bereken(standen.map((x, i) => i < 500 ? x : [x[0], x[1] - 1e7, x[2], x[3], x[4], x[5]]), prijzen, T);
  assert.equal(nieuweMeter.fout.sprong, 1); bijna(assert, nieuweMeter.totaal.bespaard, r.totaal.bespaard, 0.5);
});
test("dagen: som klopt en omgewisselde sensoren vallen op", () => {
  const prijzen = maand("2026-10"), { standen } = huis({ prijzen }), r = M.bereken(standen, prijzen, T);
  assert.equal(r.dagen.length, 31); bijna(assert, r.dagen.reduce((s, d) => s + d.bespaard, 0), r.totaal.bespaard, 1e-9);
  assert.ok(r.dagen.find((d) => d.datum === "2026-10-25").kwartieren >= 95);   // einde zomertijd: het dubbele uur ontbreekt in het archief
  bijna(assert, r.dagen[3].uren.reduce((s, u) => s + u.bespaard, 0), r.dagen[3].bespaard, 1e-9); assert.deepEqual(M.controle(r), []);
  assert.deepEqual(M.controle(M.bereken(standen.map((x) => [x[0], x[1], x[2], x[4], x[3], x[5]]), prijzen, T)), ["batterij_omgewisseld"]);
});
test("heen en terug door het ontvangstpunt verandert niets", async () => {
  const w = await import("../ontvangstpunt/worker.mjs"), prijzen = maand("2026-11"), { standen } = huis({ prijzen });
  assert.deepEqual(M.uitpakken([standen.slice(96, 192), standen.slice(0, 96)].map((d) => JSON.parse(w.codeer(d)))), standen.slice(0, 192));
});
