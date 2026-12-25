// Bedragen en regels in de artikelen tegen data/feiten.json. Wat er aangepast moet worden, staat in de melding.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const path = require("path"), fs = require("fs");
const { ROOT } = require("./hulp.js");
const laad = () => import("../scripts/feitencontrole.mjs");
const vandaag = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Amsterdam" }).format(new Date());

test("artikelen noemen geen verlopen bedragen, foute aantallen of bekende fouten", async () => {
  const { controleer, leesTeksten } = await laad();
  const { mis } = controleer({ datum: vandaag, teksten: leesTeksten() });
  assert.deepEqual(mis.map((m) => `${m.waar}: ${m.wat} "${m.tekst || ""}"`), []);
});

test("de controle ziet een fout, en laat een goede zin met rust", async () => {
  const { controleer, alineas } = await laad();
  const kijk = (html, datum = "2027-01-02", f = "x.html") => controleer({ datum, teksten: { [f]: alineas(html) }, records: { negatieve_uren_per_jaar: [{ jaar: 2025, negatieve_uren: 584 }], hoogste_uurprijs: { eur_mwh: 900.99, tijd: "2026-12-03" }, laagste_uurprijs: { eur_mwh: -500, tijd: "2023-07-02" } } }).mis.length;
  assert.equal(kijk("<p>Je betaalt 9,16 cent belasting.</p>", "2026-12-31"), 0);
  assert.equal(kijk("<p>Je betaalt 9,16 cent belasting.</p>"), 1);
  assert.equal(kijk("<p>In 2026 betaalde je 9,16&nbsp;cent belasting.</p>"), 0);
  assert.equal(kijk("<p>De belasting gaat van 11,08 naar 10,65 cent, was 11,08 cent.</p>"), 0);
  assert.equal(kijk("<table><tr><th>Post</th><th>2026</th></tr><tr><td>Korting</td><td>€628,96</td></tr></table>"), 0);
  assert.equal(kijk('<script type="application/ld+json">{"text":"De korting is €628,96 per jaar."}</script>'), 1);
  assert.equal(kijk("<p>In 2025 waren er 564 negatieve uren.</p>"), 1);
  assert.equal(kijk("<p>In 2025 waren er 584 negatieve uren.</p>"), 0);
  assert.equal(kijk("<table><tr><td>2025</td><td>564 (record)</td></tr></table>", "2027-01-02", "kennisbank/negatieve-stroomprijzen.html"), 1);
  assert.equal(kijk("<p>De poort heeft een RJ11-stekker.</p>"), 1);
});

test("data/feiten.json: artikelen bestaan en datums kloppen", () => {
  const f = JSON.parse(fs.readFileSync(path.join(ROOT, "data/feiten.json"), "utf8"));
  for (const b of f.bedragen) { assert.match(b.van + b.tot, /^\d{4}-\d\d-\d\d\d{4}-\d\d-\d\d$/, b.id); assert.ok(b.van < b.tot, b.id); }
  for (const n of f.nakijken) { assert.match(n.op, /^\d{4}-\d\d-\d\d$/, n.wat); for (const a of n.artikelen) assert.ok(fs.existsSync(path.join(ROOT, "public/kennisbank", a + ".html")), `${a} bestaat niet`); }
});
