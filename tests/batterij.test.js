// Batterijmodel: voorbeelden die met de hand zijn na te rekenen.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const { batterij, vlak, bp, archiefJaar, bijna } = require("./hulp.js");
const P25 = archiefJaar(2025), epex25 = (y, m, d) => P25[`${y}-${m}-${d}`].slice();

test("batterij: bij een vlakke prijs kost hij alleen zijn sluipverbruik", () => {
  // 15 watt x 8.760 uur = 131,4 kWh x 0,24805
  bijna(assert, batterij(vlak(100)).yearSaving(bp, 10), -131.4 * 0.24805, 0.05);
});

test("batterij: verdient nooit meer dan het grootste prijsverschil toelaat", () => {
  // elke dag 12 uur 0 en 12 uur 300 euro per MWh: hooguit 9 kWh bruikbaar x 0,95, ontladen op het dure tarief
  const B = batterij(() => [...new Array(12).fill(0), ...new Array(12).fill(300)]);
  const winst = B.yearSaving(bp, 10), max = 365 * 9 * 0.95 * 0.3 * 1.21;
  assert.ok(winst > 0.5 * max && winst < max, `${winst} tegen maximaal ${max}`);
});

test("batterij: energiebalans per maand", () => {
  const B = batterij(epex25);
  for (const m of [0, 6]) {
    const a = B.simulateMonth(2025, m, { ...bp, solarKwh: 3500, cap: 9, pwr: 5, ce: 0.95, de: 0.95, standby: 0.015 });
    const verlies = a.solarGen + a.impKwh - a.loadTot - 0.015 * 24 * a.days - a.expKwh - a.soldKwh;
    assert.ok(verlies > -9 && verlies < 0.11 * a.charged + 9, `maand ${m + 1}: verlies ${verlies}, geladen ${a.charged}`);
  }
});

test("batterij: terugverdientijd met 2% slijtage per jaar", () => {
  const B = batterij(vlak(0));
  bijna(assert, B.paybackYears(1000, 1000), 1, 1e-9);
  bijna(assert, B.paybackYears(1980, 1000), 2, 1e-9);           // 1000 + 980
  assert.equal(B.paybackYears(5000, 100), Infinity);
});

test("batterij: meterbestand geeft dezelfde kWh terug, als meterstand en per kwartier", () => {
  const B = batterij(vlak(0)), t = (i) => new Date(Date.UTC(2025, 5, 1) + i * 9e5).toISOString().slice(0, 16).replace("T", " ");
  const n = 96 * 10; let stand = 1000, som = 0; const cum = ["datum;import kWh"], per = ["datum;import kWh"];
  for (let i = 0; i < n; i++) {
    const v = +(0.05 + ((i * 37) % 96) / 1000).toFixed(3); cum.push(`${t(i)};${stand.toFixed(3).replace(".", ",")}`); per.push(`${t(i)};${v.toFixed(3).replace(".", ",")}`); stand += v; som += v;
  }
  cum.push(`${t(n)};${stand.toFixed(3).replace(".", ",")}`);
  for (const [naam, r, kind] of [["cum", cum, "cum"], ["per", per, "int"]]) {
    const an = B.p1Analyse(r.join("\n")); assert.ok(!an.error, an.error);
    const u = B.p1Build(an, [an.cols[0].i], [], "auto"); assert.ok(!u.error, u.error);
    assert.equal(u.kind, kind, naam); assert.equal(u.nDays, 10, naam); bijna(assert, u.impTot, som, 0.01, naam);
  }
});
