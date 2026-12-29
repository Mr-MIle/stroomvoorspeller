// Dynamisch, salderen en aanbieders: voorbeelden die met de hand zijn na te rekenen.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const { NU, vlak, laad, leesJson, archiefJaar, maanden, bijna } = require("./hulp.js");

const DM = laad("dyn-model.js", null, NU);
const SM = laad("salderen-model.js", null, NU, { require: () => DM });
const P25 = archiefJaar(2025), epex25 = (y, m, d) => P25[`${y}-${m}-${d}`].slice();
const basis = { months: maanden(2025), epexFor: vlak(100), verbruik: 2900, panelen: 0, vastPrijs: 0.27, vastTerug: 0.05, markup: 0.017, tlv: 0.011 };

test("dyn-model: belasting is die van het jaar in config.json", () => {
  const cfg = leesJson("config.json"), nu = +new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Amsterdam", year: "numeric" }).format(new Date());
  for (const jaar of [nu, nu + 1]) {
    const t = cfg.taxes.year === jaar ? cfg.taxes : (cfg.taxes.per_jaar || {})[jaar];
    if (!t) continue; // tarief van volgend jaar nog niet bekend
    const M = laad("dyn-model.js", null, `${jaar}-06-01T12:00:00+02:00`);
    assert.equal(M.EB, t.energiebelasting_per_kwh, `energiebelasting ${jaar}: pas EB aan in dyn-model.js`);
    assert.equal(M.EB2, t.energiebelasting_schijf2_per_kwh, `tweede schijf ${jaar}: pas EB2 aan in dyn-model.js`);
  }
});

test("dynamisch: vlakke prijs is met de hand na te rekenen", () => {
  // (0,10 + 0,017 + 0,088) x 1,21 = 0,24805 per kWh x 2.900 kWh = 719,35
  bijna(assert, DM.runYear({ ...basis, contract: "dyn" }).jaarkosten, 719.345, 0.01);
  bijna(assert, DM.runYear({ ...basis, contract: "vast" }).jaarkosten, 2900 * 0.27, 0.01);
});

test("dynamisch: tweede belastingschijf boven 10.000 kWh", () => {
  // 12.000 kWh: 12.000 x 0,24805 - 2.000 x (0,088 - 0,0678) x 1,21 = 2927,72
  bijna(assert, DM.runYear({ ...basis, verbruik: 12000, contract: "dyn" }).jaarkosten, 2976.6 - 48.884, 0.01);
});

test("dynamisch: echte uurprijzen 2025, los nagerekend", () => {
  const r = DM.runYear({ ...basis, epexFor: epex25, contract: "dyn" });
  let kosten = 0;
  for (const { y, m } of maanden(2025)) for (let d = 1; d <= DM.daysInMonth(y, m); d++) {
    const v = DM.consDay(y, m, 2900, 0, "avond"), e = epex25(y, m, d);
    for (let h = 0; h < 24; h++) kosten += v[h] * (e[h] / 1000 + 0.017 + 0.088) * 1.21;
  }
  bijna(assert, r.jaarkosten, kosten, 0.01);
});

test("dynamisch: energiebalans met panelen, auto, warmtepomp en batterij", () => {
  for (const batKwh of [0, 5, 10]) for (const contract of ["dyn", "vast"]) {
    const r = DM.runYear({ ...basis, epexFor: epex25, contract, panelen: 10, evKwh: 2500, hpKwh: 2000, batKwh });
    bijna(assert, r.solarGen, 3500, 1, "opwek");
    const verlies = r.solarGen + r.impKwh - r.loadTot - r.expKwh;
    assert.ok(verlies > -1, `er ontstaat stroom uit niets: ${verlies}`);
    assert.ok(batKwh ? verlies < 0.12 * (batKwh * 365) : Math.abs(verlies) < 0.01, `verlies te groot: ${verlies}`);
    bijna(assert, r.maanden.reduce((s, x) => s + x.impCost - x.expRev, 0), r.impCost - r.expRev, 0.01, "som maanden");
  }
});

test("salderen: vast contract met de hand", () => {
  const r = SM.bereken({ months: maanden(2025), epexFor: vlak(100), verbruik: 2900, panelen: 10, contract: { soort: "vast", prijs: 0.27, terug: 0.05 } });
  const g = Math.min(r.afname, r.terug);
  bijna(assert, r.k2026, r.afname * 0.27 - g * 0.27 - (r.terug - g) * 0.05, 0.01, "met salderen");
  bijna(assert, r.k2027, r.afname * 0.27 - r.terug * 0.05, 0.01, "zonder salderen");
  bijna(assert, r.verschil, g * 0.22, 0.01, "verschil");
  bijna(assert, r.afname - r.terug, 2900 - 3500, 0.5, "netto afname");
});

test("salderen: dynamisch contract scheelt alleen energiebelasting en btw", () => {
  // vlakke prijs 100: per gesaldeerde kWh 0,088 x 1,21; over alle teruglevering 21% btw op de beursprijs
  const r = SM.bereken({ months: maanden(2025), epexFor: vlak(100), verbruik: 2900, panelen: 10, contract: { soort: "dyn", markup: 0.017, tlv2026: 0, tlv2027: 0 } });
  bijna(assert, r.verschil, Math.min(r.afname, r.terug) * 0.088 * 1.21 + r.terug * 0.1 * 0.21, 0.01);
});

// ---------- aanbieders ----------
test("aanbieders: jaarrekening met de hand", () => {
  const A = laad("aanbieders-render.js", null, NU);
  const s = { markup_per_kwh: 0.02, fixed_per_month: 5, teruglevering: { opslag_per_kwh: -0.01, methode: "per_kwh" } };
  const b = { mA: 0.1, mT: 0.06, eb: 0.088, eb2: 0.0678, grens: 10000, korting: 519.58, netIncl: 500 };
  const k = A.kosten(s, { afname: 3000, terug: 2000, zon: true, jaar: 2027, btw: true, basis: b });
  bijna(assert, k.opslag, 72.6, 0.001); bijna(assert, k.vast, 72.6, 0.001); bijna(assert, k.terug, 20, 0.001);
  // 72,60 + 72,60 + 20 + 363 (stroom) + 319,44 (belasting) - 120 (teruglevering) + 500 - 628,69
  bijna(assert, k.rekening, 598.95, 0.01);
  bijna(assert, A.kosten(s, { afname: 12000, jaar: 2027, btw: true, basis: b }).eb, (880 + 135.6) * 1.21, 0.001, "tweede schijf");
});

test("aanbieders: opslag per jaar en aparte opslag bij teruglevering", () => {
  const A = laad("aanbieders-render.js", null, NU);
  const s = { markup_per_kwh: 0.02, fixed_per_month: 5, per_jaar: { 2027: { markup_per_kwh: 0.01, markup_zon_per_kwh: 0.015 } } };
  const opslag = (c) => A.kosten(s, Object.assign({ afname: 1000, btw: false }, c)).opslag;
  bijna(assert, opslag({ jaar: 2026, zon: true, terug: 500 }), 20, 1e-9, "2026");
  bijna(assert, opslag({ jaar: 2027 }), 10, 1e-9, "2027 zonder teruglevering");
  bijna(assert, opslag({ jaar: 2027, zon: true, terug: 500 }), 15, 1e-9, "2027 met teruglevering");
  const { pasToe } = require("../scripts/jaarovergang.js"), cfg = { suppliers: [JSON.parse(JSON.stringify(s))] };
  assert.equal(pasToe(cfg, 2026).length, 0); pasToe(cfg, 2027);
  assert.deepEqual(cfg.suppliers[0], { markup_per_kwh: 0.01, fixed_per_month: 5, markup_zon_per_kwh: 0.015 });
});
