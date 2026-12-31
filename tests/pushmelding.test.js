// Tekst van de pushmelding (scripts/push_morgen.mjs) en het opruimen van oude meldingen (sw.js).
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), path = require("path"), vm = require("vm");
const script = import("../scripts/push_morgen.mjs");
const PUB = path.join(__dirname, "../public");
const twee = (n) => String(n).padStart(2, "0");
// Zonder opslag en belasting: 100 EUR/MWh = 10 ct. Week vlak op 10 ct, morgen = 11 juli.
const CFG = { suppliers: [{ id: "average", markup_per_kwh: 0 }], taxes: { year: 2026, btw_factor: 1, energiebelasting_per_kwh: 0 } };
const NU = new Date("2026-07-10T13:15:00+02:00");
async function maak(morgen, week = 100) {
  const p = [];
  for (let d = 3; d <= 11; d++) for (let h = 0; h < 24; h++)
    p.push({ time: `2026-07-${twee(d)}T${twee(h)}:00:00+02:00`, price: d === 11 ? morgen(h) : week });
  return (await script).bouwBericht(p, CFG, NU).bericht;
}

test("oordeel volgt de banden van het weekgemiddelde", async () => {
  for (const [prijs, titel] of [[69, "veel goedkoper"], [71, "goedkoper"], [89, "goedkoper"], [91, "normale prijs"],
    [109, "normale prijs"], [111, "duurder"], [129, "duurder"], [131, "veel duurder"]])
    assert.equal((await maak(() => prijs)).title, "Morgen " + titel, "bij " + prijs);
});

test("banden zijn gelijk aan die van de site", () => {
  const banden = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8").match(/const WEEK_BANDS = (\{.*?\})/)[1];
  assert.equal(banden("scripts/push_morgen.mjs"), banden("public/app.js"));
});

test("goedkope en dure uren als blok, vlakke dag als één regel", async () => {
  assert.equal((await maak((h) => (h >= 4 && h < 8 ? 50 : h >= 22 ? 200 : 100))).body,
    "Laagst 04:00–08:00, rond 5 ct\nHoogst 22:00–00:00, rond 20 ct");
  assert.equal((await maak(() => 100)).body, "De hele dag rond 10 ct");
  assert.match((await maak((h) => (h >= 10 && h < 13 ? -20 : 100))).body, /\n3 uur onder nul op de beurs$/);
});

test("nieuwe melding ruimt oude op en blijft zelf staan", async () => {
  const open = [], luister = {};
  const maakMelding = (tag) => ({ tag, close() { open.splice(open.indexOf(this), 1); } });
  open.push(maakMelding("morgen-2026-07-09"), maakMelding("morgen-2026-07-10"));
  const self = { addEventListener: (n, f) => { luister[n] = f; }, registration: {
    showNotification: async (t, o) => { open.push(maakMelding(o.tag)); }, getNotifications: async () => open.slice() } };
  vm.runInNewContext(fs.readFileSync(path.join(PUB, "sw.js"), "utf8"), { self });
  let klaar;
  luister.push({ data: { json: () => ({ title: "x", tag: "morgen-2026-07-11" }) }, waitUntil: (p) => { klaar = p; } });
  await klaar;
  assert.deepEqual(open.map((n) => n.tag), ["morgen-2026-07-11"]);
});
