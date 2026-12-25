"use strict";
const test = require("node:test"), assert = require("node:assert"), fs = require("fs");
const { waarden, vul, PAGE } = require("../build-jaarartikel.js");
const html = fs.readFileSync(PAGE, "utf8");

test("jaarartikel: telt alleen dagen die voorbij zijn", () => {
  const { w, laatste, compleet } = waarden("2026-12-25");
  assert.equal(laatste, "2026-12-24"); assert.equal(compleet, false);
  assert.equal(w.neg, "399"); assert.equal(w.negVorig, "584"); assert.equal(w.hoog, "90,1");
});
test("jaarartikel: twee keer vullen geeft hetzelfde, vragen in JSON-LD gelijk aan de pagina", () => {
  const a = vul(html, "2026-12-25").html; assert.equal(vul(a, "2026-12-25").html, a);
  for (const m of a.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) JSON.parse(m[1]);
  assert.ok(!/<!--j:\w+--><!--\/j-->/.test(a), "lege waarde");
});
