// Databestanden in de repo: kloppen ze met elkaar en met config.json? Kijkt niet naar de klok;
// of de data vers is, controleert scripts/live_controle.mjs op de site zelf.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), path = require("path");
const { PUB, leesJson, bijna } = require("./hulp.js");
const controle = import("../scripts/feedcontrole.mjs");
const cfg = leesJson("config.json");

test("prijzen en Home Assistant-feeds kloppen met elkaar", async () => {
  const { feedFouten } = await controle;
  const d = {}; for (const f of ["config", "prices", "forecast", "ha", "ha-v2", "ha-kwartier", "tarief-markt", "display-v1"]) d[f] = leesJson(f + ".json");
  assert.deepEqual(feedFouten(d), []);
});

test("controle ziet een fout ook echt", async () => {
  const { feedFouten } = await controle;
  const d = {}; for (const f of ["config", "prices", "forecast", "ha", "ha-v2", "ha-kwartier", "tarief-markt", "display-v1"]) d[f] = leesJson(f + ".json");
  d.ha = structuredClone(d.ha); d.ha.today.hours[5].all_in += 0.0044;
  assert.equal(feedFouten(d).length, 1);
});

test("morgen met alleen uurprijzen mag, een ontbrekend kwartier niet", async () => {
  const { feedFouten } = await controle;
  const d = {}; for (const f of ["config", "prices", "forecast", "ha", "ha-v2", "ha-kwartier", "tarief-markt", "display-v1"]) d[f] = leesJson(f + ".json");
  const kwartierFouten = (prijzen, k) => feedFouten({ ...d, prices: { ...d.prices, prices: prijzen, prices_15m: k } }).filter((f) => /kwartieren$/.test(f));
  const laatste = d.prices.prices.at(-1).time.slice(0, 10), uren = d.prices.prices.filter((p) => p.time.startsWith(laatste));
  const eerder = d.prices.prices.filter((p) => p.time.slice(0, 10) < laatste).slice(-24);
  assert.deepEqual(kwartierFouten(d.prices.prices, uren), [], "achtervang: per uur 1 regel met de uurprijs");
  assert.equal(kwartierFouten(d.prices.prices, [{ ...uren[0], price: uren[0].price + 5 }]).length, 1, "1 regel die niet de uurprijs is");
  assert.equal(kwartierFouten(d.prices.prices, eerder).length, 24, "op een eerdere dag horen er 4 te staan");
  const drie = [0, 15, 30].map((m) => ({ time: uren[0].time.replace(":00:00", `:${String(m).padStart(2, "0")}:00`), price: 1 }));
  assert.equal(kwartierFouten(d.prices.prices, drie).length, 1, "3 van de 4 kwartieren");
});

test("alle json-bestanden zijn leesbaar en de agenda is geldig", () => {
  for (const f of fs.readdirSync(path.join(PUB, "data"))) if (f.endsWith(".json")) leesJson(f);
  const ics = fs.readFileSync(path.join(PUB, "data/stroomprijs.ics"), "utf8");
  assert.equal(ics.split("BEGIN:VEVENT").length, ics.split("END:VEVENT").length);
});

test("archief: geen maand met gaten sinds juli 2026", () => {
  // Oudere maanden missen uren met dezelfde prijs als het uur ervoor (bekend, zie backlog); de site vult die aan.
  const map = path.join(PUB, "data/archief"), nu = fs.readdirSync(map).filter((f) => /^\d{4}-\d\d\.json$/.test(f)).sort();
  for (const f of nu.slice(0, -1)) {
    const [j, m] = f.split(/[-.]/).map(Number); if (j * 12 + m < 2026 * 12 + 7) continue;
    const uren = new Set(leesJson("archief/" + f).prices.map((p) => p.time)).size, vol = new Date(j, m, 0).getDate() * 24;
    assert.ok(Math.abs(uren - vol) <= 1, `${f}: ${uren} uren van ${vol}`);
  }
});

test("config: aanbieders hebben zinnige bedragen", () => {
  const ids = cfg.suppliers.map((s) => s.id); assert.equal(new Set(ids).size, ids.length, "dubbele id");
  for (const s of cfg.suppliers.filter((s) => s.id !== "custom")) {
    assert.ok(s.markup_per_kwh >= 0 && s.markup_per_kwh < 0.05, `${s.id} opslag ${s.markup_per_kwh}`);
    assert.ok(s.fixed_per_month >= 0 && s.fixed_per_month < 20, `${s.id} vast ${s.fixed_per_month}`);
  }
});

test("jaarovergang zet elk klaarstaand tarief over en is daarna klaar", () => {
  const { execFileSync } = require("child_process"), os = require("os");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jaar-"));
  fs.mkdirSync(tmp + "/scripts"); fs.mkdirSync(tmp + "/public/data", { recursive: true });
  fs.copyFileSync(path.join(PUB, "../scripts/jaarovergang.js"), tmp + "/scripts/jaarovergang.js");
  fs.copyFileSync(path.join(PUB, "data/config.json"), tmp + "/public/data/config.json");
  const doe = (d) => execFileSync("node", [tmp + "/scripts/jaarovergang.js", "--datum", d]);
  const lees = () => JSON.parse(fs.readFileSync(tmp + "/public/data/config.json", "utf8"));
  const jaar = cfg.taxes.year; doe(`${jaar}-12-31`); assert.deepEqual(lees(), cfg, "op 31 december mag er niets veranderen");
  const klaar = (cfg.taxes.per_jaar || {})[jaar + 1];
  doe(`${jaar + 1}-01-01`); const na = lees();
  if (klaar) { bijna(assert, na.taxes.energiebelasting_per_kwh, klaar.energiebelasting_per_kwh, 1e-9); assert.equal(na.taxes.year, jaar + 1); }
  doe(`${jaar + 1}-01-02`); assert.deepEqual(lees(), na, "tweede keer mag niets doen");
});
