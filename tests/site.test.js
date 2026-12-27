// Alle pagina's: interne links, gestructureerde data, statistiekscript en de vaste meldingen bij verwijslinks.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), path = require("path"), { execFileSync } = require("child_process");
const { PUB, ROOT } = require("./hulp.js");
const lijst = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? lijst(path.join(d, e.name)) : e.name.endsWith(".html") ? [path.join(d, e.name)] : []);
const html = Object.fromEntries(lijst(PUB).map((f) => [f, fs.readFileSync(f, "utf8")]));
const naam = (f) => path.relative(PUB, f).replace(/\\/g, "/");
const omleiding = JSON.parse(fs.readFileSync(path.join(ROOT, "vercel.json"), "utf8")).redirects.map((r) => r.source);

test("interne links en ankers bestaan", () => {
  const kapot = new Set(), ids = {};
  for (const [f, t] of Object.entries(html)) {
    const kaal = t.replace(/<!--[\s\S]*?-->|<script[\s\S]*?<\/script>/g, "");
    for (const m of kaal.matchAll(/\shref="([^"]+)"/g)) {
      const h = m[1].replace(/^https:\/\/stroomvoorspeller\.nl(?=\/|$)/, "") || "/";
      if (!/^[/#]/.test(h) || h.startsWith("//")) continue;
      const [q, anker] = h.split("#"), p = q.split("?")[0];
      const doel = !p ? f : [p, p + ".html", path.join(p, "index.html")].map((x) => path.join(PUB, x)).find((x) => fs.existsSync(x) && fs.statSync(x).isFile());
      if (!doel) { if (!omleiding.includes(p)) kapot.add(`${naam(f)} -> ${h}`); }
      else if (anker && html[doel]) { ids[doel] ??= new Set([...html[doel].matchAll(/\sid=["']([^"']+)["']/g)].map((x) => x[1])); if (!ids[doel].has(anker) && !anker.includes("=")) kapot.add(`${naam(f)} -> ${h}`); }
    }
  }
  assert.deepEqual([...kapot], []);
});

test("gestructureerde data is geldige JSON", () => {
  for (const [f, t] of Object.entries(html)) for (const m of t.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g))
    assert.doesNotThrow(() => JSON.parse(m[1]), naam(f));
});

test("elke pagina heeft een titel, omschrijving en het statistiekscript", () => {
  const mis = [];
  for (const [f, t] of Object.entries(html)) {
    const n = naam(f); if (/^(uit|beheer)\//.test(n) || /noindex/.test(t)) continue;
    if (!/<title>[^<]{5,}/.test(t)) mis.push(n + ": titel");
    if (!/<meta name="description"\s+content="[^"]{20,}/.test(t)) mis.push(n + ": omschrijving");
    if (n === "batterij-besparing.html") continue;   // geheime link, bewust zonder statistieken
    if (!t.includes("/_vercel/insights/script.js")) mis.push(n + ": statistiekscript");
  }
  assert.deepEqual(mis, []);
});

test("verwijslinks: alleen met rel=sponsored en een melding op de pagina", () => {
  for (const [f, t] of Object.entries(html)) for (const m of t.matchAll(/<a\b[^>]*href="[^"]*(\/uit\/tibber|joulo\.nl\/r\/|invite\.tibber\.com)[^"]*"[^>]*>/g)) {
    if (/^uit\//.test(naam(f))) continue;
    assert.match(m[0], /rel="[^"]*sponsored/, naam(f)); assert.match(t, /verwijslink/i, naam(f));
  }
});

test("scripts hebben geen syntaxfouten", () => {
  const js = fs.readdirSync(PUB).filter((f) => f.endsWith(".js")).map((f) => path.join(PUB, f))
    .concat(fs.readdirSync(ROOT).filter((f) => f.endsWith(".js")).map((f) => path.join(ROOT, f)), fs.readdirSync(path.join(ROOT, "scripts")).filter((f) => /\.m?js$/.test(f)).map((f) => path.join(ROOT, "scripts", f)));
  for (const f of js) execFileSync(process.execPath, ["--check", f], { stdio: "pipe" });
});

test("geen samenvoegresten", () => {
  for (const [f, t] of Object.entries(html)) assert.ok(!/^(<{7}|>{7}) /m.test(t), naam(f));
});
