// Gedeelde hulp voor de tests. Geen dependencies: alleen Node zelf (node --test tests/).
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm");
const ROOT = path.join(__dirname, "..");
const PUB = path.join(ROOT, "public");
const leesJson = (f) => JSON.parse(fs.readFileSync(path.join(PUB, "data", f), "utf8"));

// Date die op een vast moment staat, zodat de uitkomst niet van de kalender afhangt.
function klok(iso) {
  const nu = new Date(iso).getTime();
  return class extends Date {
    constructor(...a) { if (a.length) super(...a); else super(nu); }
    static now() { return nu; }
  };
}
// Laadt een browserscript met een vaste klok en geeft de gevraagde namen terug.
function laad(bestand, namen, iso, extra) {
  const mod = { exports: {} };
  const ctx = vm.createContext(Object.assign({ module: mod, exports: mod.exports, console, Date: klok(iso), Intl }, extra));
  const code = fs.readFileSync(path.join(PUB, bestand), "utf8") + (namen ? "\n;globalThis.__uit={" + namen.join(",") + "};" : "");
  vm.runInContext(code, ctx, { filename: bestand });
  return namen ? ctx.__uit : mod.exports;
}
// Uurprijzen van een heel jaar uit het archief: "j-m-d" (m vanaf 0) -> [24] EUR/MWh.
// Zelfde regels als de site: ontbrekend uur (zomertijd) = het uur ervoor, dubbel uur = de laatste.
function archiefJaar(jaar) {
  const uit = {};
  for (let m = 1; m <= 12; m++) {
    const j = leesJson(`archief/${jaar}-${String(m).padStart(2, "0")}.json`);
    for (const p of j.prices) {
      const k = `${jaar}-${m - 1}-${+p.time.slice(8, 10)}`;
      (uit[k] ??= new Array(24).fill(null))[+p.time.slice(11, 13)] = p.price;
    }
  }
  for (const a of Object.values(uit)) for (let h = 0; h < 24; h++) if (a[h] == null) a[h] = h ? a[h - 1] : a[1];
  return uit;
}
const maanden = (j) => Array.from({ length: 12 }, (_, m) => ({ y: j, m }));
function bijna(assert, a, b, marge, tekst) {
  assert.ok(Math.abs(a - b) <= marge, `${tekst || ""} kreeg ${a}, verwacht ${b} (marge ${marge})`);
}
const NU = "2027-02-15T12:00:00+01:00";
const vlak = (x) => () => new Array(24).fill(x);
const dagen = (y, m) => new Date(y, m + 1, 0).getDate();
const NAMEN = ["applyConfig", "REAL", "Q15", "monthState", "yearSaving", "simulateMonth", "paybackYears", "p1Analyse", "p1Build", "epexExample"];
function batterij(prijs) {
  const B = laad("batterij-model.js", NAMEN, NU);
  B.applyConfig({ taxes: { year: 2027, energiebelasting_per_kwh: 0.088, btw_factor: 1.21 } });
  for (const { y, m } of maanden(2025)) {
    B.monthState[`${y}-${m}`] = "real";
    for (let d = 1; d <= dagen(y, m); d++) B.REAL[`${y}-${m}-${d}`] = prijs(y, m, d);
  }
  return B;
}
const bp = { solarKwh: 0, base: 2900, hp: 0, markup: 0.017, tlv: 0, mode: "max", winMonths: maanden(2025) };


module.exports = { NU, vlak, NAMEN, batterij, bp, ROOT, PUB, leesJson, klok, laad, archiefJaar, maanden, bijna };
