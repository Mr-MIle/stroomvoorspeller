#!/usr/bin/env node
// Jaarovergang van public/data/config.json.
//
// In config.json staan tarieven voor komende jaren alvast klaar:
//   taxes.per_jaar["2027"]                      energiebelasting en vermindering
//   suppliers[].per_jaar["2027"]                opslag en vaste kosten van een aanbieder
//   suppliers[].teruglevering.per_jaar["2027"]  terugleverregel van een aanbieder
//   netbeheer.per_jaar["2027"]                  netbeheerkosten per netbeheerder
// Draait als eerste stap van update-prices.yml. Is het (Nederlandse tijd) een jaar
// waarvoor een blok klaarstaat, dan zet dit script dat blok op de gewone plek en haalt
// het uit per_jaar. Daarna rekent de hele site (homepage, widget, feed, HA, scripts)
// vanzelf met het nieuwe tarief. Doet niets als er niets te doen is.
//
// Gebruik: node scripts/jaarovergang.js [--datum JJJJ-MM-DD] [--droog]

const fs = require("fs");
const path = require("path");

const PAD = path.join(__dirname, "..", "public", "data", "config.json");

function vandaagNL() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Amsterdam" }).format(new Date());
}

// Zet de blokken van alle jaren <= jaar over (oudste eerst). Geeft een lijst wijzigingen.
function pasToe(cfg, jaar) {
  const log = [];
  const t = cfg.taxes || {};
  const pj = t.per_jaar || {};
  for (const j of Object.keys(pj).filter((k) => /^\d{4}$/.test(k) && +k <= jaar).sort()) {
    if (+j > (+t.year || 0)) {
      const { bron, ...velden } = pj[j];
      Object.assign(t, velden, { year: +j });
      if (bron) t._bron = bron;
      log.push(`taxes -> ${j} (energiebelasting ${t.energiebelasting_per_kwh}, vermindering ${t.vermindering_eb_per_jaar})`);
    }
    delete pj[j];
  }
  for (const s of cfg.suppliers || []) {
    if (s.per_jaar) {
      for (const j of Object.keys(s.per_jaar).filter((k) => /^\d{4}$/.test(k) && +k <= jaar).sort()) {
        Object.assign(s, s.per_jaar[j]);
        delete s.per_jaar[j];
        log.push(`${s.id}: opslag en vast -> ${j} (opslag ${s.markup_per_kwh}, vast ${s.fixed_per_month})`);
      }
      if (!Object.keys(s.per_jaar).length) delete s.per_jaar;
    }
    const tl = s.teruglevering;
    if (!tl || !tl.per_jaar) continue;
    for (const j of Object.keys(tl.per_jaar).filter((k) => +k <= jaar).sort()) {
      const regel = tl.per_jaar[j];
      delete tl.per_jaar[j];
      // oude regel bewaren: /salderen-berekenen vergelijkt 2026 met 2027
      const vorig = Object.assign({}, tl.vorig, { [+j - 1]: { opslag_per_kwh: tl.opslag_per_kwh, methode: tl.methode } });
      for (const k of Object.keys(tl)) if (k !== "per_jaar") delete tl[k];
      Object.assign(tl, regel, { vorig });
      log.push(`${s.id}: teruglevering -> ${j} (opslag ${regel.opslag_per_kwh}, ${regel.methode || "per_kwh"})`);
    }
    // per_jaar achteraan houden; leeg = weg
    const rest = tl.per_jaar;
    delete tl.per_jaar;
    if (Object.keys(rest).length) tl.per_jaar = rest;
  }
  const n = cfg.netbeheer;
  if (n && n.per_jaar) {
    for (const j of Object.keys(n.per_jaar).filter((k) => +k <= jaar).sort()) {
      Object.assign(n, n.per_jaar[j], { jaar: +j, _note: `Netbeheerkosten stroom ${j} per jaar INCL. btw, aansluiting t/m 3x25A. Jaarlijks per 1 januari bijwerken.` });
      delete n.per_jaar[j];
      log.push(`netbeheer -> ${j}`);
    }
    if (!Object.keys(n.per_jaar).length) delete n.per_jaar;
  }
  if (log.length) cfg.updated = `${jaar}-01-01`;
  return log;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const i = args.indexOf("--datum");
  const datum = i >= 0 ? args[i + 1] : vandaagNL();
  const jaar = +datum.slice(0, 4);
  const cfg = JSON.parse(fs.readFileSync(PAD, "utf8"));
  const log = pasToe(cfg, jaar);
  if (!log.length) {
    console.log(`jaarovergang: niets te doen (${datum}, taxes.year ${cfg.taxes && cfg.taxes.year})`);
  } else {
    log.forEach((r) => console.log("jaarovergang: " + r));
    if (!args.includes("--droog")) fs.writeFileSync(PAD, JSON.stringify(cfg, null, 2) + "\n");
  }
}

module.exports = { pasToe };
