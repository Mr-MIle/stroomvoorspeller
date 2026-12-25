// Jaarafrekening-check: rekenvoorbeelden van de ACM en de Consumentenbond, en met de hand.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const { NU, laad, leesJson, bijna } = require("./hulp.js");
const DM = laad("dyn-model.js", null, NU);
const JM = laad("jaarafrekening-model.js", null, NU, { require: () => DM });
const J26 = { van: "2026-01-01", tot: "2026-12-31", a2: 0, t2: 0 }, J27 = { van: "2027-01-01", tot: "2027-12-31", a1: 0, t1: 0 };
const VB = { van: "2026-07-01", tot: "2027-06-30", a1: 759, t1: 904, a2: 713, t2: 1167, prijs: 0.30, vergoeding: 0.05 };

test("ACM en Consumentenbond", () => {
  const b = (x) => JM.bereken(x).totaal;
  bijna(assert, b({ ...J26, a1: 2000, t1: 3000, prijs: 0.25, vergoeding: 0.08 }), -80, 0.01, "ACM, overschot");
  bijna(assert, b({ ...J26, a1: 2500, t1: 2000, prijs: 0.25, vergoeding: 0.08 }), 125, 0.01, "ACM, tekort");
  bijna(assert, b({ ...J26, a1: 2500, t1: 3000, prijs: 0.25, vergoeding: 0.08 }), -40, 0.01, "Consumentenbond 2026");
  bijna(assert, b({ ...J27, a2: 2500, t2: 3000, prijs: 0.25, vergoeding: 0.08 }), 385, 0.01, "Consumentenbond 2027");
});

test("tarieven gelijk aan config.json", () => {
  const c = leesJson("config.json");
  for (const j of ["2026", "2027"]) {
    const t = String(c.taxes.year) === j ? c.taxes : (c.taxes.per_jaar || {})[j];
    if (t) { assert.equal(JM.JAAR[j].eb, t.energiebelasting_per_kwh); assert.equal(JM.JAAR[j].vermindering, t.vermindering_eb_per_jaar); }
    const n = String(c.netbeheer.jaar) === j ? c.netbeheer : (c.netbeheer.per_jaar || {})[j];
    if (n) assert.deepEqual({ ...JM.JAAR[j].netbeheer }, n.per_jaar_incl);
  }
});

test("afrekening over de knip, met de hand", () => {
  const r = JM.bereken(VB);
  assert.deepEqual({ ...r.per }, { d1: 184, d2: 181, totaal: 365 });
  // deel 1: 145 kWh over x 0,05; deel 2: 713 x (0,30 - 0,0036 x 1,21) - 1167 x 0,05
  bijna(assert, r.totaal, -7.25 + 713 * (0.30 - 0.0036 * 1.21) - 58.35, 0.001);
  const v = JM.bereken({ ...VB, vast: { levering: 7, netbeheerder: "Stedin" } });
  bijna(assert, v.vast, 84 + (476.76 * 184 + 556.86 * 181) / 365 - (519.8 * 184 + 519.58 * 181) / 365 * 1.21, 0.001);
});

test("tarief zonder belasting of btw geeft dezelfde uitkomst", () => {
  const k = JM.kaal(0.30, 2026), a = JM.bereken(VB).totaal;
  bijna(assert, JM.bereken({ ...VB, prijs: k, prijsSoort: "kaal" }).totaal, a, 0.001);
  bijna(assert, JM.bereken({ ...VB, prijs: k * 1.21, prijsSoort: "metbtw" }).totaal, a, 0.001);
  bijna(assert, JM.bereken({ ...J27, a2: 100, t2: 0, prijs: 0.15, prijsSoort: "kaal" }).totaal, 100 * (0.15 + 0.088) * 1.21, 0.001);
});

test("herkent bekende fouten en slaat geen vals alarm", () => {
  for (const vast of [null, { levering: 7, netbeheerder: "Enexis" }]) {
    const r = JM.bereken({ ...VB, vast, tlKosten: 0.02 });
    assert.ok(r.fouten.length >= 4);
    for (const f of r.fouten) {
      const u = JM.vergelijk(r, f.bedrag);
      if (Math.abs(f.bedrag - r.totaal) > 25) assert.equal(u.fout, f.id);
    }
    for (const d of [-9, 0, 9]) assert.equal(JM.vergelijk(r, r.totaal + d).klopt, true);
    const raar = JM.vergelijk(r, r.totaal + 77);
    assert.equal(raar.klopt, false); assert.equal(raar.fout, null);
  }
});

test("zonder meterstand van 1 januari: schatting ligt bij het model", () => {
  const s = JM.schat(VB.van, VB.tot, 1472, 2071);
  bijna(assert, s.a1 + s.a2, 1472, 0.01); bijna(assert, s.t1 + s.t2, 2071, 0.01);
  bijna(assert, s.a1, 759, 20); bijna(assert, s.t1, 904, 20);
  const z = JM.schat("2026-11-01", "2027-10-31", 2500, 0);
  assert.equal(z.t1, 0); assert.ok(z.a1 > 350 && z.a1 < 600, `afname nov-dec ${z.a1}`);
});

test("te lage vergoeding en foute datums", () => {
  assert.equal(JM.bereken(VB).teLaag, true);                       // kale prijs 15,6 ct, minimum 7,8 ct
  assert.equal(JM.bereken({ ...VB, vergoeding: 0.08 }).teLaag, false);
  assert.equal(JM.bereken({ ...VB, tot: "2026-01-01" }), null);
});
