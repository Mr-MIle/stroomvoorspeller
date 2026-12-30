// Regels van aanbieders vanaf 2027 die niet in één bedrag passen: ANWB (hogere opslag bij teruglevering)
// en Zonneplan (2 ct alleen in zonuren, tot 7.500 kWh). Voor en na scripts/jaarovergang.js hetzelfde.
"use strict";
const { test } = require("node:test"), assert = require("node:assert"), fs = require("fs"), path = require("path"), vm = require("vm");
const { leesJson, bijna } = require("./hulp.js");
const M = require("../public/batterij-besparing-model.js"), R = require("../public/aanbieders-render.js"), { pasToe } = require("../scripts/jaarovergang.js");
const lees = () => leesJson("config.json"), na = (() => { const c = lees(); pasToe(c, 2027); return c; })();
const model = (cfg) => { const c = vm.createContext({ console }); vm.runInContext(fs.readFileSync(path.join(__dirname, "../public/batterij-model.js"), "utf8") + ";applyConfig(" + JSON.stringify(cfg) + ");globalThis.uit={SUPPLIERS,dayInputs}", c); return c.uit; };

test("beide batterijmodellen nemen de opslag van 2027, voor en na de jaarovergang", () => {
  for (const cfg of [lees(), na]) {
    const s = model(cfg).SUPPLIERS;
    for (const [id, opslag] of [["anwb", 0.01405], ["energyzero", na.suppliers.find((x) => x.id === "energyzero").markup_per_kwh]]) {
      assert.equal(s.find((x) => x.id === id).markup, opslag, id);
      assert.equal(M.tarieven(cfg, { leverancier: id })(2027).opslag, opslag, id);
    }
  }
});
test("Zonneplan: 2 ct in zonuren, daarbuiten de kale marktprijs", () => {
  for (const cfg of [lees(), na]) {
    const { SUPPLIERS, dayInputs } = model(cfg), z = SUPPLIERS.find((x) => x.id === "zonneplan");
    assert.equal(z.zonuren, true); assert.equal(z.tlv, -0.02);
    for (const [m, licht, donker] of [[0, 12, 18], [5, 21, 23]]) {
      const d = dayInputs(2026, m, 15, { base: 2900, hp: 0, solarKwh: 0, markup: 0, tlv: z.tlv, zonuren: true }), n = d.q ? 4 : 1;
      bijna(assert, d.tb[licht * n] - d.e[licht * n] / 1000, 0.02, 1e-9); bijna(assert, d.tb[donker * n] - d.e[donker * n] / 1000, 0, 1e-9);
    }
    // 1 kWh teruglevering om 12:00 en om 20:00 in januari, tegen 10 ct
    const prijs = new Map(), stand = (u) => Date.parse("2027-01-15T" + u + ":00+01:00") / 1000, T = M.tarieven(cfg, { leverancier: "zonneplan" });
    for (const u of [12, 20]) prijs.set(stand(u + ":00"), [0.1, "2027-01-15", u]);
    for (const [u, bedrag] of [["12", -0.12], ["20", -0.1]]) bijna(assert, M.bereken([[stand(u + ":00"), 0, 0, 0, 0, null], [stand(u + ":15"), 0, 1000, 0, 0, null]], prijs, T).totaal.met, bedrag, 1e-9);
  }
});
test("/aanbieders: Zonneplan stopt bij 7.500 kWh, en alleen vanaf 2027", () => {
  const z = lees().suppliers.find((x) => x.id === "zonneplan"), k = (jaar, terug) => R.kosten(z, { afname: 3000, zon: true, terug, jaar, btw: true }).terug;
  bijna(assert, k(2027, 5000), -100, 1e-9); bijna(assert, k(2027, 9000), -150, 1e-9);
  if (z.teruglevering.per_jaar) bijna(assert, k(2026, 9000), -180, 1e-9);   // na de jaarovergang staan de regels van 2026 er niet meer in
  assert.match(R.terugLang(z), /((Vanaf|Sinds) 2027:|Je krijgt) de kale beursprijs plus 2,00 ct per kWh, alleen tussen zonsopkomst en zonsondergang en tot 7\.500 kWh per jaar\./);
  assert.match(R.terugLang(z), /Daarbovenop 10% Zonnebonus/);
  assert.match(R.terugLang(na.suppliers.find((x) => x.id === "zonneplan")), /plus 2,00 ct per kWh, alleen tussen zonsopkomst/);
});
