#!/usr/bin/env node
/*
 * build-jaarartikel.js - houdt de cijfers in /kennisbank/dynamische-stroomprijzen-2026 bij.
 *
 * Rekent alles na uit public/data/archief. Tot het jaar compleet is, staat er "t/m <datum>";
 * vanaf 1 januari "heel 2026" en de saldeerzin in de verleden tijd. Daarna verandert er niets meer.
 * Losse getallen staan in de HTML tussen <!--j:naam--> en <!--/j-->, tabellen net zo.
 * De vragen in de JSON-LD komen uit de zichtbare vragen onderaan het artikel.
 *
 * Draaien vanuit de repo-root:  node build-jaarartikel.js [--datum JJJJ-MM-DD]
 */
"use strict";
const fs = require("fs"), path = require("path");
const JAAR = 2026;
const PAGE = path.join(__dirname, "public", "kennisbank", "dynamische-stroomprijzen-2026.html");
const ARCH = path.join(__dirname, "public", "data", "archief");
const MND = ["januari", "februari", "maart", "april", "mei", "juni", "juli", "augustus", "september", "oktober", "november", "december"];

const gem = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const ct = (eurMwh, d = 1) => (eurMwh / 10).toFixed(d).replace(".", ",").replace("-", "−");
const nl = (n) => String(n).replace(/\B(?=(\d{3})+$)/g, ".");
const dag = (iso) => +iso.slice(8, 10) + " " + MND[+iso.slice(5, 7) - 1];

function lees(jaar, tot) {
  const uren = [];
  for (let m = 1; m <= 12; m++) {
    const f = path.join(ARCH, `${jaar}-${String(m).padStart(2, "0")}.json`);
    if (fs.existsSync(f)) for (const p of JSON.parse(fs.readFileSync(f, "utf8")).prices) if (!tot || p.time.slice(0, 10) <= tot) uren.push([p.time, p.price]);
  }
  return uren;
}
function reken(uren) {
  const perDag = {}, perMaand = {}, perUur = {};
  for (const [t, p] of uren) {
    (perDag[t.slice(0, 10)] ??= []).push(p); (perMaand[+t.slice(5, 7)] ??= []).push(p); (perUur[+t.slice(11, 13)] ??= []).push(p);
  }
  const vier = Object.values(perDag).map((v) => [...v].sort((a, b) => a - b));
  const opPrijs = [...uren].sort((a, b) => a[1] - b[1]);
  const dagen = Object.entries(perDag).map(([d, v]) => [d, gem(v)]).sort((a, b) => a[1] - b[1]);
  const klok = Object.entries(perUur).map(([h, v]) => [+h, gem(v)]).sort((a, b) => a[1] - b[1]);
  return {
    gem: gem(uren.map((u) => u[1])), neg: uren.filter((u) => u[1] < 0).length, duur30: uren.filter((u) => u[1] > 300).length,
    maanden: Object.entries(perMaand).map(([m, v]) => ({ m: +m, gem: gem(v), neg: v.filter((p) => p < 0).length })),
    goedkoop4: gem(vier.map((v) => gem(v.slice(0, 4)))), duur4: gem(vier.map((v) => gem(v.slice(-4)))),
    laag: opPrijs[0], hoog: opPrijs[opPrijs.length - 1], dagLaag: dagen[0], dagHoog: dagen[dagen.length - 1],
    klokLaag: klok[0], klokHoog: klok[klok.length - 1], laatste: uren[uren.length - 1][0].slice(0, 10),
  };
}

function waarden(vandaag) {
  // Alleen dagen die voorbij zijn, zodat "t/m" klopt.
  const gisteren = new Date(Date.parse(vandaag + "T12:00:00Z") - 864e5).toISOString().slice(0, 10);
  const nu = reken(lees(JAAR, gisteren)), vorig = reken(lees(JAAR - 1));
  const compleet = nu.laatste === `${JAAR}-12-31`;
  const negPerJaar = {}; for (let j = 2015; j < JAAR; j++) negPerJaar[j] = lees(j).filter((u) => u[1] < 0).length;
  const som = Object.values(negPerJaar).reduce((a, b) => a + b, 0) + nu.neg;
  const negMnd = [...nu.maanden].sort((a, b) => b.neg - a.neg);
  const mnd = [...nu.maanden].sort((a, b) => a.gem - b.gem), gk = mnd[0], du = mnd[mnd.length - 1];
  const naam = (m) => MND[m - 1], Naam = (m) => naam(m)[0].toUpperCase() + naam(m).slice(1);
  const rij = (cel, vet) => `<tr>${cel.map((c, i) => `<td${i ? ' class="num"' : ""}>${vet ? `<strong>${c}</strong>` : c}</td>`).join("")}</tr>`;
  return { compleet, w: {
    stand: compleet ? "heel 2026" : `stand t/m ${dag(nu.laatste)} 2026`,
    tm: compleet ? "In 2026" : `Tot en met ${dag(nu.laatste)} 2026`,
    bijgewerkt: compleet ? "1 januari 2027" : "25 december 2026",
    neg: nl(nu.neg), negVorig: nl(vorig.neg), negSom: nl(som), gem: ct(nu.gem), gemVorig: ct(vorig.gem),
    pct: String(Math.round((nu.gem / vorig.gem - 1) * 100)), duur30: nl(nu.duur30), duur30Vorig: nl(vorig.duur30),
    mndDuur: naam(du.m), mndDuurGem: ct(du.gem), mndGoed: naam(gk.m), mndGoedGem: ct(gk.gem),
    negTop: `${naam(negMnd[0].m)} (${negMnd[0].neg})`, negTop2: `${naam(negMnd[1].m)} (${negMnd[1].neg})`, negTop3: `${naam(negMnd[2].m)} (${negMnd[2].neg})`,
    negTopNaam: naam(negMnd[0].m), negTopAantal: String(negMnd[0].neg),
    laag: ct(nu.laag[1]), laagDag: dag(nu.laag[0]), laagUur: nu.laag[0].slice(11, 16),
    hoog: ct(nu.hoog[1]), hoogDag: dag(nu.hoog[0]), hoogUur: nu.hoog[0].slice(11, 16),
    dagHoog: dag(nu.dagHoog[0]), dagHoogGem: ct(nu.dagHoog[1]), dagLaag: dag(nu.dagLaag[0]), dagLaagGem: ct(nu.dagLaag[1]),
    klokLaag: nu.klokLaag[0] + ":00", klokLaagGem: ct(nu.klokLaag[1]), klokHoog: nu.klokHoog[0] + ":00", klokHoogGem: ct(nu.klokHoog[1]),
    goed4: ct(nu.goedkoop4), duur4: ct(nu.duur4), verschil4: ct(nu.duur4 - nu.goedkoop4), verschil4Vorig: ct(vorig.duur4 - vorig.goedkoop4),
    tabelNeg: "\n" + [2020, 2021, 2022, 2023, 2024, 2025].map((j) => rij([String(j), nl(negPerJaar[j]) + (j === 2025 ? " (record)" : "")], j === 2025)).join("\n") + "\n" +
      rij([compleet ? "2026" : `2026 (t/m ${dag(nu.laatste)})`, nl(nu.neg)]) + "\n",
    tabelMnd: "\n" + nu.maanden.map((x) => rij([Naam(x.m) + (x.m === 12 && !compleet ? ` (t/m ${+nu.laatste.slice(8)})` : ""), ct(x.gem) + (x === gk ? " (goedkoopst)" : x === du ? " (duurst)" : ""), String(x.neg)], x === gk || x === du)).join("\n") + "\n",
    saldering: compleet
      ? 'Op 1 januari 2027 is de <a href="/kennisbank/salderingsregeling">salderingsregeling</a> gestopt. Met een dynamisch contract kreeg je voor teruggeleverde stroom al de beursprijs van dat uur, maar je streepte nog wel de energiebelasting weg: ongeveer 11 cent per kWh inclusief btw in 2026. Dat voordeel is weg.'
      : 'Op 1 januari 2027 stopt de <a href="/kennisbank/salderingsregeling">salderingsregeling</a>. Met een dynamisch contract krijg je voor teruggeleverde stroom nu al de beursprijs van dat uur, maar je streept nog wel de energiebelasting weg: ongeveer 11 cent per kWh inclusief btw in 2026. Dat voordeel vervalt.',
  }, laatste: nu.laatste };
}

function vul(html, vandaag) {
  const { w, laatste, compleet } = waarden(vandaag);
  let uit = html.replace(/<!--j:(\w+)-->[\s\S]*?<!--\/j-->/g, (m, k) => {
    if (!(k in w)) throw new Error("onbekende waarde in artikel: " + k);
    return `<!--j:${k}-->${w[k]}<!--/j-->`;
  });
  // JSON-LD uit de zichtbare vragen
  const kaal = (s) => s.replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
  const blok = uit.slice(uit.indexOf('id="vragen"'), uit.indexOf("</section>", uit.indexOf('id="vragen"')));
  const vragen = [...blok.matchAll(/<h3>([\s\S]*?)<\/h3>\s*<p>([\s\S]*?)<\/p>/g)].map((m) => ({ "@type": "Question", name: kaal(m[1]), acceptedAnswer: { "@type": "Answer", text: kaal(m[2]) } }));
  if (vragen.length < 4) throw new Error("te weinig vragen gevonden");
  uit = uit.replace(/(<script type="application\/ld\+json">)([\s\S]*?)(<\/script>)/g, (m, a, j, b) => {
    const o = JSON.parse(j), faq = (o["@graph"] || [o]).find((x) => x["@type"] === "FAQPage");
    if (!faq) return m; faq.mainEntity = vragen; return a + "\n" + JSON.stringify(o, null, 2).replace(/^/gm, "  ") + "\n  " + b;
  });
  if (compleet) uit = uit.replace(/"dateModified": "2026-12-\d\d"/, '"dateModified": "2027-01-01"');
  return { html: uit, w, laatste };
}
module.exports = { waarden, vul, PAGE };

if (require.main === module) {
  const i = process.argv.indexOf("--datum");
  const vandaag = i > 0 ? process.argv[i + 1] : new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Amsterdam" }).format(new Date());
  const oud = fs.readFileSync(PAGE, "utf8"), { html, w, laatste } = vul(oud, vandaag);
  if (html !== oud) fs.writeFileSync(PAGE, html);
  console.log(`jaarartikel ${html === oud ? "ongewijzigd" : "bijgewerkt"}: t/m ${laatste}, gemiddeld ${w.gem} ct, ${w.neg} negatieve uren.`);
}
