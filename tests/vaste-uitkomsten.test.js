// Vaste uitkomsten op het prijsarchief van 2025. Klopt er een niet meer omdat je het model bewust
// aanpaste? Reken na, en zet de nieuwe getallen in vaste-uitkomsten.json (TOON=1 laat ze zien).
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const { NU, laad, batterij, bp, archiefJaar, maanden, bijna } = require("./hulp.js");
const DM = laad("dyn-model.js", null, NU);
const P25 = archiefJaar(2025), epex25 = (y, m, d) => P25[`${y}-${m}-${d}`].slice();
const basis = { months: maanden(2025), epexFor: epex25, verbruik: 2900, panelen: 0, vastPrijs: 0.27, vastTerug: 0.05, markup: 0.017, tlv: 0.011 };

test("vaste uitkomsten op 2025 (wijzigen alleen als je het model bewust aanpast)", () => {
  const B = batterij(epex25), y = (o) => DM.runYear({ ...basis, epexFor: epex25, ...o }).jaarkosten;
  const uit = {
    dyn: y({ contract: "dyn" }), dynZon: y({ contract: "dyn", panelen: 10 }),
    dynAlles: y({ contract: "dyn", panelen: 10, evKwh: 2500, hpKwh: 2000, batKwh: 10 }),
    vastZonBat: y({ contract: "vast", panelen: 10, batKwh: 10 }),
    batMax: B.yearSaving(bp, 10), batZonMix: B.yearSaving({ ...bp, solarKwh: 3500, mode: "balanced" }, 10),
    stekker: B.yearSaving({ ...bp, solarKwh: 1400, mode: "self" }, 2.7)
  };
  const vast = require("./vaste-uitkomsten.json");
  if (process.env.TOON) console.log(JSON.stringify(uit, null, 2));
  for (const k in uit) bijna(assert, uit[k], vast[k], 0.05, k);
});
