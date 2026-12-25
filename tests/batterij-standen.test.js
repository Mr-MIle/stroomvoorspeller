// Batterijmodel: de drie standen en de grootte tegen elkaar.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const { batterij, bp, archiefJaar } = require("./hulp.js");
const P25 = archiefJaar(2025), epex25 = (y, m, d) => P25[`${y}-${m}-${d}`].slice();

test("batterij: meer vrijheid levert nooit minder op, groter evenmin", () => {
  const B = batterij(epex25), w = (mode, kwh, zon) => B.yearSaving({ ...bp, mode, solarKwh: zon }, kwh);
  const zelf = w("self", 10, 3500), mix = w("balanced", 10, 3500), max = w("max", 10, 3500);
  assert.ok(max >= mix && mix >= zelf, `${zelf} ${mix} ${max}`);
  assert.ok(w("max", 10, 0) > w("max", 5, 0));
});
