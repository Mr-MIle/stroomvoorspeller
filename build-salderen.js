#!/usr/bin/env node
/*
 * build-salderen.js - bakt de voorbeelduitkomst statisch in /salderen-berekenen.
 *
 * De pagina rekent alles client-side, maar zoekmachines en AI-crawlers voeren geen
 * JavaScript uit. Dit script draait hetzelfde model (public/salderen-model.js) over
 * het prijsarchief voor de standaardinvoer van de pagina (vast contract, 10 panelen,
 * 2.900 kWh) en schrijft de uitkomst tussen de BUILD-markers in de HTML.
 *
 * Draaien vanuit de repo-root:  node build-salderen.js
 * Idempotent: twee keer draaien geeft hetzelfde bestand.
 *
 * LET OP: de opmaak hieronder moet gelijk blijven aan render() in de pagina zelf.
 */
"use strict";
const fs = require("fs");
const path = require("path");
const DM = require("./public/dyn-model.js");
const SM = require("./public/salderen-model.js");

const PAGE = path.join(__dirname, "public", "salderen-berekenen.html");
const ARCH = path.join(__dirname, "public", "data", "archief");
const MNAMES = ["januari","februari","maart","april","mei","juni","juli","augustus","september","oktober","november","december"];

// ---------- prijzen ----------
const REAL = {};
function loadMonth(y, m) {
  const f = path.join(ARCH, y + "-" + String(m + 1).padStart(2, "0") + ".json");
  if (!fs.existsSync(f)) return false;
  for (const p of (JSON.parse(fs.readFileSync(f, "utf8")).prices || [])) {
    const dk = p.time.slice(0, 10).split("-").map(Number);
    const k = dk[0] + "-" + (dk[1] - 1) + "-" + dk[2];
    const h = parseInt(p.time.slice(11, 13), 10);
    if (!REAL[k]) REAL[k] = new Array(24).fill(null);
    REAL[k][h] = p.price;
  }
  return true;
}
function epexFor(y, m, d) {
  const a = REAL[y + "-" + m + "-" + d];
  if (!a) return new Array(24).fill(90);
  for (let h = 0; h < 24; h++) if (a[h] == null) a[h] = h > 0 ? a[h - 1] : (a[h + 1] == null ? 0 : a[h + 1]);
  return a;
}

// ---------- opmaak (euroteken als entiteit, zodat het bestand ASCII blijft) ----------
const EURO = "&euro;";
function nl(n) { return Math.round(n).toLocaleString("nl-NL"); }
function eur(x) { return (x < 0 ? "-" : "") + EURO + nl(Math.abs(x)); }
// rekening: rood = je betaalt, groen = je krijgt geld terug (min-bedrag); gelijk aan bedragCel() in de pagina
function bedragCel(x) {
  const r = Math.round(x);
  return '<td class="num' + (r < 0 ? " terug" : r > 0 ? " kost" : "") + '">' + eur(x) + (r < 0 ? '<span class="sr"> (je krijgt geld terug)</span>' : "") + "</td>";
}
function ct(x) { return (x * 100).toLocaleString("nl-NL", { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + " ct"; }

// ---------- rekenen ----------
const months = DM.lastTwelveMonths(new Date());
const missing = months.filter((o) => !loadMonth(o.y, o.m)).length;
if (missing) {
  console.error("Ontbrekende maanden in het archief: " + missing + ". Niets weggeschreven.");
  process.exit(1);
}
const p = { months, epexFor, verbruik: 2900, panelen: 10, evKwh: 0, hpKwh: 0, profiel: "avond", batKwh: 0,
            contract: { soort: "vast", prijs: 0.27, terug: 0.02 } };
const r = SM.bereken(p);
const o = SM.opties(p, r);

const uitkomst = 'Zonder saldering betaal je<span class="groot">' + eur(r.verschil) + ' per jaar meer</span><span class="per-maand">Dat is ongeveer ' + eur(r.verschil / 12) + " per maand.</span>";
let uitleg = "Je panelen leveren ongeveer " + nl(r.terug) + " kWh terug. Tot en met 2026 streepte je daarvan " + nl(r.gesaldeerd) +
  " kWh weg tegen de stroom die je van het net haalde, en die waren dan " + ct(r.salderWaarde) + " per kWh waard. Nu krijg je voor elke teruggeleverde kWh " + ct(r.terugWaarde2027) + ".";
if (r.overschot >= 1) uitleg += " Over de " + nl(r.overschot) + " kWh die je meer teruglevert dan je afneemt, kreeg je in 2026 ook al alleen de terugleververgoeding.";
const tabel = '<table class="res" id="tabel"><thead><tr><th>Per jaar</th><th class="num">2026, met saldering</th><th class="num">2027, zonder</th></tr></thead><tbody>' +
  '<tr><td>Van het net</td><td class="num">' + nl(r.afname) + ' kWh</td><td class="num">' + nl(r.afname) + " kWh</td></tr>" +
  '<tr><td>Teruggeleverd</td><td class="num">' + nl(r.terug) + ' kWh</td><td class="num">' + nl(r.terug) + " kWh</td></tr>" +
  '<tr><td>Weggestreept (saldering)</td><td class="num">' + nl(r.gesaldeerd) + ' kWh</td><td class="num">0 kWh</td></tr>' +
  '<tr class="som"><td>Jouw stroomrekening</td>' + bedragCel(r.k2026) + bedragCel(r.k2027) + "</tr></tbody></table>";
const opties =
  '<li><b>Meer stroom gebruiken als de zon schijnt.</b> Wasmachine, vaatwasser en droger overdag aanzetten scheelt in dit voorbeeld ongeveer <b class="bedrag">' + eur(o.overdag) + " per jaar</b>.</li>" +
  '<li><b>Een thuisbatterij.</b> Een batterij van 5 kWh bewaart zonnestroom voor de avond. In dit voorbeeld scheelt dat ongeveer <b class="bedrag">' + eur(o.batterij5) +
  ' per jaar</b>, maar zo&#8217;n batterij kost al snel &euro;2.000 tot &euro;4.000. <a class="verder" href="/batterij-berekenen">Reken uit of hij zich terugverdient &#8594;</a></li>' +
  '<li><b>Een dynamisch contract.</b> Daarmee verlies je minder bij het einde van salderen, omdat je de beursprijs van je teruglevering per uur krijgt. <a class="verder" href="/dynamisch-berekenen">Bereken of dynamisch bij je past &#8594;</a></li>';
const eerste = months[0], laatst = months[months.length - 1];
const periode = MNAMES[eerste.m] + " " + eerste.y + " tot en met " + MNAMES[laatst.m] + " " + laatst.y;

// ---------- wegschrijven ----------
let html = fs.readFileSync(PAGE, "utf8");
const voor = html;
function vul(naam, waarde) {
  const re = new RegExp("(<!-- BUILD:" + naam + ":START -->)[\\s\\S]*?(<!-- BUILD:" + naam + ":END -->)");
  if (!re.test(html)) { console.error("Marker " + naam + " niet gevonden."); process.exit(1); }
  html = html.replace(re, (_, a, b) => a + waarde + b);
}
vul("UITKOMST", uitkomst);
vul("UITLEG", uitleg);
vul("TABEL", tabel);
vul("OPTIES", opties);
vul("PERIODE", periode);

if (html !== voor) {
  fs.writeFileSync(PAGE, html);
  console.log("salderen-berekenen.html bijgewerkt: EUR " + Math.round(r.verschil) + " per jaar meer (" + periode + ").");
} else {
  console.log("salderen-berekenen.html ongewijzigd.");
}
