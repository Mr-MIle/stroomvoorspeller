// europa_tweet_check.mjs — proef Europa-tweets (5 dec 2026, verlengd tot 19 dec): meet of er
// op /europa iets bijzonders aan de hand was en schrijft dan een CONCEPT-tweet naar
// data/europa_tweet_drafts.md. Er wordt niets gepost. Ook op dagen zonder trigger komt er
// een regel met de metingen bij, zodat we kunnen zien hoe vaak elke drempel afgaat.
//
// Sinds 12 dec 2026 meet de check de VOLLEDIGE dag van gisteren, die update-europa.yml bij
// de eerste run van een nieuwe dag apart ophaalt (fetch_europa.mjs --datum gisteren). De
// avondmeting op vandaag viel weg zodra de uurcron van GitHub een avond oversloeg, en dat
// gebeurde 7–11 dec elke avond. Een afgesloten dag heeft bovendien alle grensstromen.
//
// Gebruik:
//   node scripts/europa_tweet_check.mjs --bestand x.json   # meet de (afgesloten) dag in x.json
//   node scripts/europa_tweet_check.mjs --force            # ook als het bestand van vandaag is
//   node scripts/europa_tweet_check.mjs --print            # alleen tonen, niets wegschrijven
//
// Triggers (beursprijzen, kaal, in ct/kWh = EUR/MWh / 10):
//   A  Europa ver uit elkaar: verschil daggemiddelde goedkoopste en duurste zone >= 40 ct,
//      hooguit 1 keer per week (in de winter is Finland vaak bijna gratis en Oost-Europa duur;
//      bij 25 ct ging A 5 van de 7 proefdagen af en maakte hij de weeklimiet op)
//   B  NL uitschieter: >= 2 uur aaneen de duurste of goedkoopste zone van Europa
//   C  Kabel vol + prijsgat: NorNed of COBRAcable >= 4 uur >= 95% vol met >= 10 ct verschil met NL
//   D  NL groot stroomland: netto export of import >= 6 GW, >= 2 uur aaneen
//   E  Half Europa negatief: >= 8 zones tegelijk onder 0, >= 2 uur aaneen
// Rangorde bij meer triggers: C > D > B > A > E. Hooguit 1 per dag en 3 per week.
// E telt niet als de Nederlandse negatief-alert (alert_post.py) vandaag al ging.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const DATA = argv.includes('--bestand') ? path.resolve(argv[argv.indexOf('--bestand') + 1]) : path.join(ROOT, 'public/data/europa.json');
const STATE = path.join(ROOT, 'public/data/tweet_state.json');
const DRAFTS = path.join(ROOT, 'data/europa_tweet_drafts.md');
const SLOT_MS = 15 * 60 * 1000;
const LINK = 'stroomvoorspeller.nl/europa';
const BORSSELE_MW = 485;

const DREMPEL = {
  A_SPREIDING_CT: 40, A_PER_WEEK: 1,
  B_KWARTIEREN: 8,
  C_VOL: 0.95, C_KWARTIEREN: 16, C_GAT_CT: 10,
  D_MW: 6000, D_KWARTIEREN: 8,
  E_ZONES: 8, E_KWARTIEREN: 8,
  PER_WEEK: 3,
};
const KABELS = {
  NO: { naam: 'NorNed', cap: 700, zone: 'Zuid-Noorwegen', van: 'Noorwegen', eind: 'de Eemshaven' },
  DK: { naam: 'COBRAcable', cap: 700, zone: 'West-Denemarken', van: 'Denemarken', eind: 'de Eemshaven' },
  GB: { naam: 'BritNed', cap: 1000, zone: null, van: 'Engeland', eind: 'de Maasvlakte' },
};
const GRENS_NAAM = { BE: 'België', DE: 'Duitsland', GB: 'Engeland', NO: 'Noorwegen', DK: 'Denemarken' };

const args = new Set(process.argv.slice(2));

// ---------------------------------------------------------------- hulp

const ct = (eur) => (eur / 10).toLocaleString('nl-NL', { minimumFractionDigits: 1, maximumFractionDigits: 1 }).replace('-', '−');
const gw = (mw) => (Math.abs(mw) / 1000).toLocaleString('nl-NL', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const mwTekst = (mw) => (Math.abs(mw) >= 1000 ? `${gw(mw)} GW` : `${Math.round(Math.abs(mw))} MW`);
const uren = (kw) => (kw / 4).toLocaleString('nl-NL', { maximumFractionDigits: 1 });
const gem = (a) => a.reduce((s, v) => s + v, 0) / a.length;
const mediaan = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

function amsterdam(d = new Date()) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return { datum: `${p.year}-${p.month}-${p.day}`, uur: +p.hour, tijd: `${p.hour}:${p.minute}` };
}

// Langste aaneengesloten reeks waarin voorwaarde(i) waar is: { lengte, van, tot }.
function langsteReeks(n, voorwaarde) {
  let best = { lengte: 0, van: -1, tot: -1 }, start = -1;
  for (let i = 0; i <= n; i++) {
    const ok = i < n && voorwaarde(i);
    if (ok && start < 0) start = i;
    if (!ok && start >= 0) {
      if (i - start > best.lengte) best = { lengte: i - start, van: start, tot: i - 1 };
      start = -1;
    }
  }
  return best;
}

// ---------------------------------------------------------------- metingen

export function meet(d) {
  const n = d.kwartieren;
  const tijd = (i) => new Date(Date.parse(d.start) + i * SLOT_MS).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Amsterdam' });
  // LU deelt de prijszone met DE; telt niet apart mee.
  const zones = Object.entries(d.landen).filter(([c, l]) => c !== 'LU' && l.prijs && l.prijs.filter((v) => v !== null).length >= 0.9 * n);
  const prijsOp = (i) => zones.map(([c, l]) => [c, l.prijs[i]]).filter(([, v]) => v !== null);
  const naam = (c) => d.landen[c].naam;
  const m = { tijd };

  // A: verschil daggemiddelden, plus het kwartier met het grootste gat.
  const dag = zones.map(([c, l]) => [c, gem(l.prijs.filter((v) => v !== null))]).sort((a, b) => a[1] - b[1]);
  const nlPlek = dag.findIndex(([c]) => c === 'NL');
  let piek = { gat: -Infinity };
  for (let i = 0; i < n; i++) {
    const r = prijsOp(i).sort((a, b) => a[1] - b[1]);
    if (r.length > 1 && r[r.length - 1][1] - r[0][1] > piek.gat) piek = { gat: r[r.length - 1][1] - r[0][1], i, lo: r[0], hi: r[r.length - 1] };
  }
  m.A = {
    spreiding: dag.length ? dag[dag.length - 1][1] - dag[0][1] : 0,
    lo: dag[0], hi: dag[dag.length - 1], nl: dag[nlPlek], nlPlek, zones: dag.length, piek,
  };
  m.A.raak = m.A.spreiding / 10 >= DREMPEL.A_SPREIDING_CT;

  // B: NL duurst of goedkoopst, langste reeks.
  const uiterste = (i, kant) => {
    const r = prijsOp(i);
    if (r.length < 2 || !r.some(([c]) => c === 'NL')) return false;
    const nl = r.find(([c]) => c === 'NL')[1];
    return kant > 0 ? r.every(([, v]) => v <= nl) : r.every(([, v]) => v >= nl);
  };
  const duurst = langsteReeks(n, (i) => uiterste(i, 1));
  const goedkoopst = langsteReeks(n, (i) => uiterste(i, -1));
  const bKant = duurst.lengte >= goedkoopst.lengte ? 'duurste' : 'goedkoopste';
  const bReeks = bKant === 'duurste' ? duurst : goedkoopst;
  const bIdx = Array.from({ length: bReeks.lengte }, (_, k) => bReeks.van + k);
  m.B = {
    duurst: duurst.lengte, goedkoopst: goedkoopst.lengte, kant: bKant, reeks: bReeks,
    nl: bIdx.length ? gem(bIdx.map((i) => d.landen.NL.prijs[i])) : null,
    mediaan: bIdx.length ? gem(bIdx.map((i) => mediaan(prijsOp(i).map(([, v]) => v)))) : null,
  };
  m.B.raak = bReeks.lengte >= DREMPEL.B_KWARTIEREN;

  // C: kabel vol en prijsgat, per kabel. BritNed heeft geen prijs (GB), dus alleen gemeten vol.
  m.C = {};
  for (const [code, k] of Object.entries(KABELS)) {
    const s = d.stromen[code] || [];
    const vol = (i) => s[i] !== null && s[i] !== undefined && Math.abs(s[i]) >= DREMPEL.C_VOL * k.cap;
    const gat = (i) => {
      if (!k.zone) return false;
      const p = d.landen[code]?.prijs?.[i], q = d.landen.NL.prijs?.[i];
      return p !== null && p !== undefined && q !== null && q !== undefined && Math.abs(q - p) / 10 >= DREMPEL.C_GAT_CT;
    };
    const idx = [...Array(n).keys()].filter((i) => vol(i) && gat(i));
    m.C[code] = {
      volKw: [...Array(n).keys()].filter(vol).length,
      volGatKw: idx.length,
      mw: idx.length ? gem(idx.map((i) => s[i])) : null,
      prijsBuur: idx.length ? gem(idx.map((i) => d.landen[code].prijs[i])) : null,
      prijsNl: idx.length ? gem(idx.map((i) => d.landen.NL.prijs[i])) : null,
    };
  }
  const cBeste = Object.entries(m.C).filter(([c]) => KABELS[c].zone).sort((a, b) => b[1].volGatKw - a[1].volGatKw)[0];
  m.Cbeste = cBeste;
  m.Craak = cBeste[1].volGatKw >= DREMPEL.C_KWARTIEREN;

  // D: netto positie NL over de vijf grenzen (+ = import).
  const grenzen = Object.keys(GRENS_NAAM);
  const netto = Array.from({ length: n }, (_, i) => {
    const v = grenzen.map((c) => d.stromen[c]?.[i]);
    return v.every((x) => x !== null && x !== undefined) ? v.reduce((a, b) => a + b, 0) : null;
  });
  const gemeten = netto.filter((v) => v !== null).length;
  const exp = langsteReeks(n, (i) => netto[i] !== null && netto[i] <= -DREMPEL.D_MW);
  const imp = langsteReeks(n, (i) => netto[i] !== null && netto[i] >= DREMPEL.D_MW);
  let uiterst = { v: 0, i: -1 };
  netto.forEach((v, i) => { if (v !== null && Math.abs(v) > Math.abs(uiterst.v)) uiterst = { v, i }; });
  m.D = {
    gemeten, exportKw: netto.filter((v) => v !== null && v < 0).length,
    maxExport: Math.min(0, ...netto.filter((v) => v !== null)), maxImport: Math.max(0, ...netto.filter((v) => v !== null)),
    reeksExport: exp.lengte, reeksImport: imp.lengte, uiterst,
    perGrens: uiterst.i >= 0 ? Object.fromEntries(grenzen.map((c) => [c, d.stromen[c][uiterst.i]])) : {},
  };
  m.D.raak = Math.max(exp.lengte, imp.lengte) >= DREMPEL.D_KWARTIEREN;

  // E: aantal zones tegelijk negatief.
  const negOp = (i) => prijsOp(i).filter(([, v]) => v < 0);
  const eReeks = langsteReeks(n, (i) => negOp(i).length >= DREMPEL.E_ZONES);
  let eMax = { aantal: 0, i: -1 };
  for (let i = 0; i < n; i++) { const a = negOp(i).length; if (a > eMax.aantal) eMax = { aantal: a, i }; }
  m.E = { max: eMax.aantal, i: eMax.i, reeks: eReeks.lengte, laagst: eMax.i >= 0 ? negOp(eMax.i).sort((a, b) => a[1] - b[1]).slice(0, 3) : [] };
  m.E.raak = eReeks.lengte >= DREMPEL.E_KWARTIEREN;

  m.naam = naam;
  return m;
}

// ---------------------------------------------------------------- teksten

export function tekst(soort, m, d) {
  const { naam, tijd } = m;
  if (soort === 'A') {
    const a = m.A, derde = a.zones / 3;
    const positie = a.nlPlek < derde ? 'aan de goedkope kant' : a.nlPlek >= 2 * derde ? 'aan de dure kant' : 'in het midden';
    return `Stroom op de beurs ${m.dag}: ${naam(a.lo[0])} ${ct(a.lo[1])} ct/kWh gemiddeld, ${naam(a.hi[0])} ${ct(a.hi[1])} ct. `
      + `Nederland zat met ${ct(a.nl[1])} ct ${positie}.\n\n`
      + `Om ${tijd(a.piek.i)} was het gat het grootst: ${naam(a.piek.lo[0])} ${ct(a.piek.lo[1])} ct, ${naam(a.piek.hi[0])} ${ct(a.piek.hi[1])} ct.\n\n`
      + `Per kwartier terugkijken: ${LINK}`;
  }
  if (soort === 'B') {
    const b = m.B;
    return `Nederland had ${m.dag} ${uren(b.reeks.lengte)} uur lang de ${b.kant} stroom van Europa, van ${tijd(b.reeks.van)} tot ${tijd(b.reeks.tot + 1)}.\n\n`
      + `Beursprijs in die uren: Nederland ${ct(b.nl)} ct/kWh, de middelste prijs in Europa ${ct(b.mediaan)} ct.\n\n${LINK}`;
  }
  if (soort === 'C') {
    const [code, c] = m.Cbeste, k = KABELS[code], naarNl = c.mw > 0;
    const route = naarNl ? `van ${k.van} naar ${k.eind}` : `van ${k.eind} naar ${k.van}`;
    return `${k.naam} zat ${m.dag} ${uren(c.volGatKw)} uur vol: ${Math.round(Math.abs(c.mw))} MW ${route}. Meer past er niet door de kabel.\n\n`
      + `Daarom bleef het prijsverschil staan: ${k.zone} ${ct(c.prijsBuur)} ct/kWh, Nederland ${ct(c.prijsNl)} ct.\n\n`
      + `Hoe vol de kabels zitten: ${LINK}`;
  }
  if (soort === 'D') {
    const dd = m.D, v = dd.uiterst.v, uit = v < 0;
    const keer = Math.floor(Math.abs(v) / BORSSELE_MW);
    const grootste = Object.entries(dd.perGrens).filter(([, x]) => (uit ? x < 0 : x > 0)).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))[0];
    const tegen = Object.entries(dd.perGrens).filter(([, x]) => (uit ? x > 50 : x < -50)).map(([c]) => GRENS_NAAM[c]);
    const tegenZin = tegen.length ? ` Tegelijk ${uit ? 'kwam er stroom binnen uit' : 'ging er stroom naar'} ${tegen.join(' en ')}.` : '';
    return `${m.Dag} om ${tijd(dd.uiterst.i)} ging er netto ${gw(v)} GW ${uit ? 'van Nederland naar het buitenland' : 'het land in'}. `
      + `Dat is ruim ${keer} keer kerncentrale Borssele.\n\n`
      + `${uit ? 'Naar' : 'Uit'} ${GRENS_NAAM[grootste[0]]} alleen al ${mwTekst(grootste[1])}.${tegenZin}\n\n${LINK}`;
  }
  if (soort === 'E') {
    const e = m.E;
    const lijst = e.laagst.map(([c, v]) => `${naam(c)} ${ct(v)} ct`).join(', ');
    return `${m.Dag} om ${tijd(e.i)} hadden ${e.max} van de ${m.A.zones} prijszones in Europa tegelijk een negatieve beursprijs.\n\n`
      + `Het laagst: ${lijst}.\n\n${LINK}`;
  }
  return '';
}

function metingRegel(m) {
  const c = (code) => `${KABELS[code].naam} vol ${uren(m.C[code].volKw)} u${KABELS[code].zone ? `, vol+gat ${uren(m.C[code].volGatKw)} u` : ''}`;
  return [
    `- A spreiding daggemiddelde ${ct(m.A.spreiding)} ct (${m.A.lo[0]} ${ct(m.A.lo[1])} – ${m.A.hi[0]} ${ct(m.A.hi[1])}), grootste gat ${ct(m.A.piek.gat)} ct om ${m.tijd(m.A.piek.i)}; NL plek ${m.A.nlPlek + 1}/${m.A.zones}`,
    `- B NL duurste ${uren(m.B.duurst)} u aaneen, goedkoopste ${uren(m.B.goedkoopst)} u aaneen`,
    `- C ${c('NO')}; ${c('DK')}; ${c('GB')}`,
    `- D max export ${gw(m.D.maxExport)} GW, max import ${gw(m.D.maxImport)} GW, ≥6 GW aaneen ${uren(Math.max(m.D.reeksExport, m.D.reeksImport))} u; netto export ${m.D.exportKw}/${m.D.gemeten} gemeten kwartieren`,
    `- E max ${m.E.max} zones tegelijk negatief, ≥8 aaneen ${uren(m.E.reeks)} u`,
  ].join('\n');
}

// ---------------------------------------------------------------- hoofdprogramma

function main() {
  const nu = amsterdam();
  if (!fs.existsSync(DATA)) { console.log('Geen europa.json.'); return; }
  const d = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  if (d.bron !== 'entsoe') { console.log(`Bron is ${d.bron}, geen ENTSO-E: overslaan.`); return; }
  // Alleen een afgesloten dag meten; vandaag alleen met --force of --print (testen).
  if (d.datum > nu.datum || (d.datum === nu.datum && !args.has('--force') && !args.has('--print'))) {
    console.log(`${path.basename(DATA)} is van ${d.datum}, nog geen afgesloten dag: overslaan.`); return;
  }
  const metPrijs = Object.entries(d.landen || {}).filter(([c, l]) => c !== 'LU' && l.prijs).length;
  if (metPrijs < 10 || !d.landen.NL?.prijs) { console.log(`Maar ${metPrijs} zones met prijs (of geen NL): overslaan.`); return; }

  const bestand = fs.existsSync(DRAFTS) ? fs.readFileSync(DRAFTS, 'utf8') : '';
  if (!args.has('--print') && bestand.includes(`\n## ${d.datum}`)) { console.log(`Al gemeten voor ${d.datum}.`); return; }

  const m = meet(d);
  m.dag = d.datum === nu.datum ? 'vandaag' : 'gisteren';
  m.Dag = m.dag[0].toUpperCase() + m.dag.slice(1);
  const raak = [['C', m.Craak], ['D', m.D.raak], ['B', m.B.raak], ['A', m.A.raak], ['E', m.E.raak]].filter(([, r]) => r).map(([s]) => s);

  // E vervalt als de Nederlandse negatief-alert vandaag al ging.
  let notitie = '';
  try {
    const state = JSON.parse(fs.readFileSync(STATE, 'utf8'));
    if (raak.includes('E') && (state.alerts?.[d.datum] || []).includes('negative')) {
      raak.splice(raak.indexOf('E'), 1);
      notitie = ' (E vervalt: NL negatief-alert ging vandaag al)';
    }
  } catch { /* geen state: niets aan de hand */ }

  // Weeklimiet over de afgelopen 6 dagen: hooguit 3 posts, waarvan hooguit 1 met A. Per
  // dagblok de regel "**Zou posten:** ja (X)" lezen.
  const zevenDagen = new Date(Date.parse(`${d.datum}T12:00:00Z`) - 6 * 864e5).toISOString().slice(0, 10);
  const eerder = bestand.split('\n## ').slice(1)
    .map((b) => [b.slice(0, 10), (b.match(/\*\*Zou posten:\*\* ja \((\w)\)/) || [])[1]])
    .filter(([dt, s]) => s && dt >= zevenDagen && dt < d.datum);
  const geplaatst = eerder.length;
  const aGeplaatst = eerder.filter(([, s]) => s === 'A').length;
  let kandidaten = raak;
  if (raak.includes('A') && aGeplaatst >= DREMPEL.A_PER_WEEK) {
    kandidaten = raak.filter((s) => s !== 'A');
    notitie += ' (A al deze week)';
  }
  const posten = kandidaten.length > 0 && geplaatst < DREMPEL.PER_WEEK;

  let blok = `\n## ${d.datum} (gemeten ${nu.datum} ${nu.tijd})\n\n${metingRegel(m)}\n\n`;
  blok += `**Triggers:** ${raak.length ? raak.join(', ') : 'geen'}${notitie}\n`;
  if (kandidaten.length && !posten) blok += `**Zou posten:** nee (weeklimiet: al ${geplaatst} deze week)\n`;
  else blok += `**Zou posten:** ${posten ? `ja (${kandidaten[0]})` : 'nee'}\n`;
  if (raak.length) {
    const t = tekst(kandidaten[0] || raak[0], m, d);
    // X telt een link als 23 tekens.
    const lengte = [...t.replace(LINK, 'x'.repeat(23))].length;
    blok += `\nConcept (${lengte}/280 tekens):\n\n${t.split('\n').map((r) => `> ${r}`).join('\n')}\n`;
  }

  if (args.has('--print')) { console.log(blok); return; }
  const kop = '# Europa-tweets: concepten (proef)\n\n'
    + 'Elke dag schrijft scripts/europa_tweet_check.mjs hier de metingen van gisteren, en bij een\n'
    + 'trigger een concept-tweet. Er wordt niets gepost.\n';
  fs.mkdirSync(path.dirname(DRAFTS), { recursive: true });
  fs.writeFileSync(DRAFTS, (bestand || kop) + blok);
  console.log(blok);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
