// fetch_europa.mjs — haalt voor de pagina /europa de stroomcijfers van VANDAAG op
// voor heel Europa en schrijft public/data/europa.json.
//
// Gebruik:
//   ENTSOE_TOKEN=xxx node scripts/fetch_europa.mjs     # echte ENTSO-E-data
//   node scripts/fetch_europa.mjs                      # zonder token: Energy-Charts (alleen
//                                                      # prijzen + NL-grensstromen), om lokaal
//                                                      # te testen
//   node scripts/fetch_europa.mjs --datum gisteren --uit /tmp/x.json
//                                                      # een andere dag (YYYY-MM-DD of
//                                                      # gisteren) naar een ander bestand;
//                                                      # (was voor de Europa-tweetproef,
//                                                      # gestopt 20 dec 2026)
//
// Per land: day-ahead prijs (A44), werkelijke vraag + voorspelling (A65) en werkelijke
// opwek per bron (A75). Voor de vijf NL-grenzen: fysieke stromen (A11) in beide richtingen.
// Alles wordt omgezet naar kwartieren (96 per dag, 92/100 bij de klokwissel), zodat de
// pagina met één tijdschuif door de dag kan lopen. Er wordt geen historie bewaard: het
// bestand bevat alleen vandaag (Amsterdamse dag).
//
// Alleen ingebouwde Node-modules (Node 18+ voor fetch). Een land of grens die faalt,
// krijgt null-waarden; het script faalt alleen als er helemaal niets binnenkomt.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT = path.join(ROOT, 'public/data/europa.json');
const ENTSOE = 'https://web-api.tp.entsoe.eu/api';
const EC = 'https://api.energy-charts.info';
const UA = { 'User-Agent': 'stroomvoorspeller/0.1' };
const SLOT_MS = 15 * 60 * 1000;

// Kaartland -> prijszone (zone), gebied voor vraag/opwek (gebied) en Energy-Charts-zone (ec).
// Landen met meer prijszones tonen de zone die aan NL grenst of de grootste:
// DE = DE-LU, DK = DK1, NO = NO2, SE = SE3, IT = Noord-Italië, IE = de Ierse eilandmarkt.
const LANDEN = {
  NL: { naam: 'Nederland', zone: '10YNL----------L', ec: 'NL' },
  BE: { naam: 'België', zone: '10YBE----------2', ec: 'BE' },
  DE: { naam: 'Duitsland', zone: '10Y1001A1001A82H', ec: 'DE-LU', zoneNaam: 'DE-LU' },
  LU: { naam: 'Luxemburg', zone: '10Y1001A1001A82H', gebied: null, ec: 'DE-LU', zoneNaam: 'DE-LU' },
  FR: { naam: 'Frankrijk', zone: '10YFR-RTE------C', ec: 'FR' },
  GB: { naam: 'Groot-Brittannië', zone: null, gebied: null, ec: null },
  IE: { naam: 'Ierland', zone: '10Y1001A1001A59C', gebied: '10YIE-1001A00010', ec: null, zoneNaam: 'SEM' },
  NO: { naam: 'Noorwegen', zone: '10YNO-2--------T', gebied: '10YNO-0--------C', ec: 'NO2', zoneNaam: 'NO2' },
  DK: { naam: 'Denemarken', zone: '10YDK-1--------W', gebied: '10Y1001A1001A65H', ec: 'DK1', zoneNaam: 'DK1' },
  SE: { naam: 'Zweden', zone: '10Y1001A1001A46L', gebied: '10YSE-1--------K', ec: 'SE3', zoneNaam: 'SE3' },
  FI: { naam: 'Finland', zone: '10YFI-1--------U', ec: 'FI' },
  EE: { naam: 'Estland', zone: '10Y1001A1001A39I', ec: 'EE' },
  LV: { naam: 'Letland', zone: '10YLV-1001A00074', ec: 'LV' },
  LT: { naam: 'Litouwen', zone: '10YLT-1001A0008Q', ec: 'LT' },
  PL: { naam: 'Polen', zone: '10YPL-AREA-----S', ec: 'PL' },
  CZ: { naam: 'Tsjechië', zone: '10YCZ-CEPS-----N', ec: 'CZ' },
  SK: { naam: 'Slowakije', zone: '10YSK-SEPS-----K', ec: 'SK' },
  AT: { naam: 'Oostenrijk', zone: '10YAT-APG------L', ec: 'AT' },
  CH: { naam: 'Zwitserland', zone: '10YCH-SWISSGRIDZ', ec: 'CH' },
  IT: { naam: 'Italië', zone: '10Y1001A1001A73I', gebied: '10YIT-GRTN-----B', ec: 'IT-North', zoneNaam: 'Noord' },
  ES: { naam: 'Spanje', zone: '10YES-REE------0', ec: 'ES' },
  PT: { naam: 'Portugal', zone: '10YPT-REN------W', ec: 'PT' },
  SI: { naam: 'Slovenië', zone: '10YSI-ELES-----O', ec: 'SI' },
  HR: { naam: 'Kroatië', zone: '10YHR-HEP------M', ec: 'HR' },
  HU: { naam: 'Hongarije', zone: '10YHU-MAVIR----U', ec: 'HU' },
  RO: { naam: 'Roemenië', zone: '10YRO-TEL------P', ec: 'RO' },
  BG: { naam: 'Bulgarije', zone: '10YCA-BULGARIA-R', ec: 'BG' },
  GR: { naam: 'Griekenland', zone: '10YGR-HTSO-----Y', ec: 'GR' },
  RS: { naam: 'Servië', zone: '10YCS-SERBIATSOV', ec: 'RS' },
};

// De vijf verbindingen van Nederland. GB heeft geen ENTSO-E-prijs meer (Brexit), maar
// de stroom over BritNed wordt wel gemeld.
const NL_GRENZEN = {
  BE: { gebied: '10YBE----------2', ec: 'Belgium', kabel: null },
  DE: { gebied: '10Y1001A1001A82H', ec: 'Germany', kabel: null },
  GB: { gebied: '10YGB----------A', ec: 'United Kingdom', kabel: 'BritNed' },
  NO: { gebied: '10YNO-2--------T', ec: 'Norway', kabel: 'NorNed' },
  DK: { gebied: '10YDK-1--------W', ec: 'Denmark', kabel: 'COBRAcable' },
};

// ENTSO-E psrType -> eenvoudige bronnen voor de opwekmix.
const BRON = {
  B16: 'zon', B18: 'wind', B19: 'wind',
  B14: 'kern',
  B04: 'gas', B03: 'gas',
  B02: 'kolen', B05: 'kolen', B08: 'kolen',
  B10: 'water', B11: 'water', B12: 'water',
  B01: 'bio', B15: 'bio', B17: 'bio', B09: 'bio', B13: 'bio',
  B06: 'overig', B07: 'overig', B20: 'overig', B25: 'overig',
};
const BRONNEN = ['wind', 'zon', 'water', 'kern', 'gas', 'kolen', 'bio', 'overig'];

// ---------------------------------------------------------------- tijd

function amsterdamVandaag(gevraagd) {
  // Middernacht Amsterdam vandaag en morgen, als UTC-ms. Bepaald via Intl, DST-correct.
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit',
  });
  // YYYY-MM-DD. 'gisteren' = de Amsterdamse dag vóór vandaag.
  const vandaag = fmt.format(new Date());
  const datum = gevraagd === 'gisteren'
    ? new Date(Date.parse(`${vandaag}T12:00:00Z`) - 864e5).toISOString().slice(0, 10)
    : gevraagd || vandaag;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(datum)) throw new Error(`ongeldige datum: ${datum}`);
  const middernacht = (ymd) => {
    // Zoek het UTC-moment waarop het in Amsterdam ymd 00:00 is (offset is +1 of +2).
    for (const off of [1, 2]) {
      const t = Date.parse(`${ymd}T00:00:00Z`) - off * 3600e3;
      const h = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/Amsterdam', hour: '2-digit', hourCycle: 'h23',
      }).format(new Date(t));
      if (h === '00' && fmt.format(new Date(t)) === ymd) return t;
    }
    throw new Error(`geen middernacht gevonden voor ${ymd}`);
  };
  const start = middernacht(datum);
  const morgen = fmt.format(new Date(start + 36 * 3600e3));
  return { datum, start, eind: middernacht(morgen) };
}

const entsoeTijd = (ms) => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 12);

// ---------------------------------------------------------------- ENTSO-E

// ENTSO-E geeft op drukke momenten vaak HTTP 599: hun server antwoordde niet op tijd.
// Meteen herhalen helpt dan weinig en kost veel tijd. Daarom krijgen mislukte aanvragen
// pas na de eerste ronde een tweede kans, met minder tegelijk en één poging per aanvraag.
// Na TIJDSLIMIET begint er niets nieuws meer: de workflow wordt na 15 minuten afgebroken,
// en dan is alles weg. Wat dan nog mist, komt uit het vorige bestand van dezelfde dag.
const TIJDSLIMIET_MS = 11 * 60e3;
const BEGIN = Date.now();
const tijdOp = () => Date.now() - BEGIN > TIJDSLIMIET_MS;
let pogingen = 3;

async function haal(url) {
  let laatste = new Error('tijdslimiet bereikt');
  for (let i = 0; i < pogingen && !tijdOp(); i++) {
    if (i > 0) await new Promise((res) => setTimeout(res, [3000, 10000][i - 1]));
    try {
      const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(60_000) });
      const tekst = await r.text();
      if (r.ok) return tekst;
      // 400 met "No matching data" is geen fout: er is (nog) niets.
      if (r.status === 400 && /No matching data|999/.test(tekst)) return '';
      laatste = new Error(`HTTP ${r.status}`);
      if (![429, 500, 502, 503, 504].includes(r.status)) break;
    } catch (e) {
      laatste = e;
    }
  }
  throw laatste;
}

function entsoeUrl(params, token) {
  return `${ENTSOE}?${new URLSearchParams({ ...params, securityToken: token })}`;
}

const tag = (xml, naam) => {
  const m = xml.match(new RegExp(`<${naam}[^>]*>([^<]*)</${naam}>`));
  return m ? m[1].trim() : null;
};

// Parseert een ENTSO-E-document naar [{psr, inZone, outZone, punten: [{t, v}]}].
// t = begin van het punt in UTC-ms. curveType A03 (prijzen): weggelaten posities
// hebben dezelfde waarde als de vorige; dat vullen we hier op.
export function parseEntsoe(xml) {
  if (!xml || xml.includes('Acknowledgement_MarketDocument')) return [];
  const reeksen = [];
  for (const ts of xml.split('<TimeSeries>').slice(1)) {
    const body = ts.split('</TimeSeries>')[0];
    const reeks = {
      psr: tag(body, 'psrType'),
      inZone: tag(body, 'inBiddingZone_Domain.mRID') || tag(body, 'in_Domain.mRID'),
      outZone: tag(body, 'outBiddingZone_Domain.mRID') || tag(body, 'out_Domain.mRID'),
      curve: tag(body, 'curveType'),
      punten: [],
      resMin: 60,
    };
    for (const per of body.split('<Period>').slice(1)) {
      const p = per.split('</Period>')[0];
      const start = Date.parse(tag(p, 'start'));
      const eind = Date.parse(tag(p, 'end'));
      const res = tag(p, 'resolution') || 'PT60M';
      const m = res.match(/PT(\d+)([MH])/);
      const resMin = m ? (+m[1]) * (m[2] === 'H' ? 60 : 1) : 60;
      reeks.resMin = resMin;
      const stap = resMin * 60e3;
      const gegeven = new Map();
      for (const pt of p.split('<Point>').slice(1)) {
        const pos = +tag(pt, 'position');
        const v = tag(pt, 'price.amount') ?? tag(pt, 'quantity');
        if (pos && v !== null) gegeven.set(pos, +v);
      }
      const n = Math.round((eind - start) / stap);
      let vorige = null;
      for (let pos = 1; pos <= n; pos++) {
        let v = gegeven.get(pos);
        if (v === undefined) {
          if (reeks.curve === 'A03' && vorige !== null) v = vorige;
          else continue;
        }
        vorige = v;
        reeks.punten.push({ t: start + (pos - 1) * stap, v, stap });
      }
    }
    reeksen.push(reeks);
  }
  return reeksen;
}

// Zet punten (elke resolutie) om naar een array met één waarde per kwartier.
export function naarKwartieren(punten, dag, n) {
  const uit = new Array(n).fill(null);
  for (const { t, v, stap } of punten) {
    const eerste = Math.floor((t - dag.start) / SLOT_MS);
    const aantal = Math.max(1, Math.round(stap / SLOT_MS));
    for (let k = 0; k < aantal; k++) {
      const i = eerste + k;
      if (i >= 0 && i < n) uit[i] = v;
    }
  }
  return uit;
}

const rond = (a, dec = 0) => a.map((v) => (v === null || Number.isNaN(v) ? null : +v.toFixed(dec)));

async function prijsEntsoe(zone, dag, n, token) {
  const xml = await haal(entsoeUrl({
    documentType: 'A44', in_Domain: zone, out_Domain: zone,
    periodStart: entsoeTijd(dag.start), periodEnd: entsoeTijd(dag.eind),
  }, token));
  // Sommige zones publiceren zowel uur- als kwartierreeksen: grof eerst, fijn overschrijft.
  const reeksen = parseEntsoe(xml).sort((a, b) => b.resMin - a.resMin);
  return rond(naarKwartieren(reeksen.flatMap((r) => r.punten.length ? r.punten : []), dag, n), 2);
}

async function vraagEntsoe(gebied, dag, n, token, processType) {
  const xml = await haal(entsoeUrl({
    documentType: 'A65', processType, outBiddingZone_Domain: gebied,
    periodStart: entsoeTijd(dag.start), periodEnd: entsoeTijd(dag.eind),
  }, token));
  const reeksen = parseEntsoe(xml).sort((a, b) => b.resMin - a.resMin);
  return rond(naarKwartieren(reeksen.flatMap((r) => r.punten), dag, n));
}

// De laatste kwartieren zijn vaak maar door een deel van de centrales gemeld. Kijk in
// het laatste uur met metingen naar de eerste daling van meer dan 10% ten opzichte van
// het kwartier ervoor, en gooi dat kwartier en alles erna weg. Zo vallen ook twee of
// drie onvolledige kwartieren op rij weg, niet alleen het allerlaatste.
export function knipOnvolledigeStaart(totaal, mix, venster = 4) {
  let laatste = totaal.length - 1;
  while (laatste >= 0 && totaal[laatste] === null) laatste--;
  for (let i = Math.max(1, laatste - venster + 1); i <= laatste; i++) {
    if (totaal[i] === null || totaal[i - 1] === null) continue;
    if (totaal[i] < 0.9 * totaal[i - 1]) {
      for (let j = i; j <= laatste; j++) {
        totaal[j] = null;
        for (const b of Object.keys(mix)) mix[b][j] = null;
      }
      return;
    }
  }
}

async function opwekEntsoe(gebied, dag, n, token) {
  const xml = await haal(entsoeUrl({
    documentType: 'A75', processType: 'A16', in_Domain: gebied,
    periodStart: entsoeTijd(dag.start), periodEnd: entsoeTijd(dag.eind),
  }, token));
  const mix = Object.fromEntries(BRONNEN.map((b) => [b, new Array(n).fill(null)]));
  for (const r of parseEntsoe(xml)) {
    // Reeksen met alleen outBiddingZone zijn verbruik (bijv. pompcentrales die pompen).
    if (r.outZone && !r.inZone) continue;
    const bron = BRON[r.psr] || 'overig';
    const q = naarKwartieren(r.punten, dag, n);
    q.forEach((v, i) => { if (v !== null) mix[bron][i] = (mix[bron][i] ?? 0) + v; });
  }
  const totaal = new Array(n).fill(null);
  for (const b of BRONNEN) mix[b].forEach((v, i) => { if (v !== null) totaal[i] = (totaal[i] ?? 0) + v; });
  knipOnvolledigeStaart(totaal, mix);
  const leeg = totaal.every((v) => v === null);
  return leeg ? null : { totaal: rond(totaal), mix: Object.fromEntries(BRONNEN.map((b) => [b, rond(mix[b])])) };
}

async function stroomEntsoe(nl, buur, dag, n, token) {
  // A11 met in_Domain=X, out_Domain=Y: fysieke stroom van Y naar X.
  const een = async (inD, outD) => {
    const xml = await haal(entsoeUrl({
      documentType: 'A11', in_Domain: inD, out_Domain: outD,
      periodStart: entsoeTijd(dag.start), periodEnd: entsoeTijd(dag.eind),
    }, token));
    const reeksen = parseEntsoe(xml).sort((a, b) => b.resMin - a.resMin);
    return naarKwartieren(reeksen.flatMap((r) => r.punten), dag, n);
  };
  const [imp, exp] = await Promise.all([een(nl, buur), een(buur, nl)]);
  // Positief = import naar Nederland, negatief = export.
  return rond(imp.map((v, i) => (v === null && exp[i] === null ? null : (v ?? 0) - (exp[i] ?? 0))));
}

// ---------------------------------------------------------------- Energy-Charts (zonder token)

async function prijsEc(bzn, dag, n) {
  const d = JSON.parse(await haal(`${EC}/price?${new URLSearchParams({ bzn, start: dag.datum, end: dag.datum })}`));
  const punten = (d.unix_seconds || []).map((s, i) => ({ t: s * 1000, v: d.price[i], stap: SLOT_MS }))
    .filter((p) => p.v !== null);
  // Uurprijzen herkennen aan de afstand tussen tijdstippen.
  if ((d.unix_seconds || []).length > 1 && d.unix_seconds[1] - d.unix_seconds[0] === 3600) punten.forEach((p) => { p.stap = 3600e3; });
  return rond(naarKwartieren(punten, dag, n), 2);
}

async function stromenEc(dag, n) {
  const d = JSON.parse(await haal(`${EC}/cbpf?${new URLSearchParams({ country: 'nl', start: dag.datum, end: dag.datum })}`));
  const uit = {};
  const landen = d.countries || [];
  for (const [code, g] of Object.entries(NL_GRENZEN)) {
    const c = landen.find((x) => x.name === g.ec);
    if (!c) continue;
    // De laatste tijdstippen staan bij Energy-Charts op precies 0 zolang ze nog niet
    // gemeten zijn. Nullen aan het eind behandelen we daarom als "nog geen meting".
    for (let i = c.data.length - 1; i >= 0 && !c.data[i]; i--) c.data[i] = null;
    // Energy-Charts: GW, positief = import naar NL.
    const punten = d.unix_seconds.map((s, i) => ({ t: s * 1000, v: c.data[i] === null ? null : c.data[i] * 1000, stap: SLOT_MS }))
      .filter((p) => p.v !== null);
    uit[code] = rond(naarKwartieren(punten, dag, n));
  }
  return uit;
}

// ---------------------------------------------------------------- hoofdprogramma

async function beperkt(taken, max = 6) {
  const res = new Array(taken.length);
  let volgende = 0;
  await Promise.all(Array.from({ length: max }, async () => {
    while (volgende < taken.length) {
      const i = volgende++;
      try { res[i] = { ok: true, v: await taken[i].fn() }; }
      catch (e) { res[i] = { ok: false, e }; console.warn(`[warn] ${taken[i].naam}: ${e.message}`); }
    }
  }));
  return res;
}

function optie(naam) {
  const i = process.argv.indexOf(naam);
  return i > 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const token = process.env.ENTSOE_TOKEN;
  const dag = amsterdamVandaag(optie('--datum'));
  const output = optie('--uit') ? path.resolve(optie('--uit')) : OUTPUT;
  const n = Math.round((dag.eind - dag.start) / SLOT_MS);
  const landen = {};
  for (const [code, l] of Object.entries(LANDEN)) {
    landen[code] = { naam: l.naam, zone: l.zoneNaam || null, prijs: null, vraag: null, vraagVoorspeld: null, opwek: null };
  }
  let stromen = {};

  if (token) {
    const taken = [];
    for (const [code, l] of Object.entries(LANDEN)) {
      const gebied = l.gebied === undefined ? l.zone : l.gebied;
      if (l.zone) taken.push({ naam: `prijs ${code}`, fn: async () => { landen[code].prijs = await prijsEntsoe(l.zone, dag, n, token); } });
      if (gebied) {
        taken.push({ naam: `vraag ${code}`, fn: async () => { landen[code].vraag = await vraagEntsoe(gebied, dag, n, token, 'A16'); } });
        taken.push({ naam: `vraagvoorspelling ${code}`, fn: async () => { landen[code].vraagVoorspeld = await vraagEntsoe(gebied, dag, n, token, 'A01'); } });
        taken.push({ naam: `opwek ${code}`, fn: async () => { landen[code].opwek = await opwekEntsoe(gebied, dag, n, token); } });
      }
    }
    for (const [code, g] of Object.entries(NL_GRENZEN)) {
      taken.push({ naam: `stroom NL-${code}`, fn: async () => { stromen[code] = await stroomEntsoe(LANDEN.NL.zone, g.gebied, dag, n, token); } });
    }
    const res = await beperkt(taken);
    let gelukt = res.filter((r) => r.ok).length;
    console.log(`ENTSO-E: ${gelukt}/${taken.length} aanvragen gelukt`);
    const over = taken.filter((_, i) => !res[i].ok);
    if (over.length && !tijdOp()) {
      pogingen = 1;
      const extra = (await beperkt(over, 3)).filter((r) => r.ok).length;
      gelukt += extra;
      console.log(`Tweede ronde: ${extra}/${over.length} alsnog gelukt`);
    }
    if (gelukt === 0) throw new Error('geen enkele ENTSO-E-aanvraag gelukt');
  } else {
    console.log('Geen ENTSOE_TOKEN: Energy-Charts (alleen prijzen en NL-grensstromen).');
    const taken = Object.entries(LANDEN).filter(([, l]) => l.ec).map(([code, l]) => ({
      naam: `prijs ${code}`, fn: async () => { landen[code].prijs = await prijsEc(l.ec, dag, n); },
    }));
    taken.push({ naam: 'stromen NL', fn: async () => { stromen = await stromenEc(dag, n); } });
    // Energy-Charts geeft snel HTTP 429: één aanvraag tegelijk, met een korte pauze.
    for (const t of taken) {
      await beperkt([t], 1);
      await new Promise((res) => setTimeout(res, 1500));
    }
  }

  // Lege arrays (alleen null) als null opslaan: scheelt ruimte en is duidelijker.
  const leegNaarNull = (a) => (Array.isArray(a) && a.some((v) => v !== null) ? a : null);
  for (const l of Object.values(landen)) {
    l.prijs = leegNaarNull(l.prijs);
    l.vraag = leegNaarNull(l.vraag);
    l.vraagVoorspeld = leegNaarNull(l.vraagVoorspeld);
  }
  for (const k of Object.keys(stromen)) if (!leegNaarNull(stromen[k])) delete stromen[k];

  // Komt een reeks deze run niet binnen, dan die uit het vorige bestand van dezelfde dag
  // houden. Prijzen veranderen binnen de dag niet meer; vraag, opwek en stromen houden dan
  // eerder op, en de pagina zet de meettijd erbij. Op 10 dec 2026 overschreef een run
  // zonder één prijs de goede versie en stond /europa uren leeg.
  let bewaard = 0;
  try {
    const oud = JSON.parse(fs.readFileSync(output, 'utf8'));
    if (oud.datum === dag.datum) {
      for (const [code, l] of Object.entries(landen)) {
        for (const soort of ['prijs', 'vraag', 'vraagVoorspeld', 'opwek']) {
          if (!l[soort] && oud.landen?.[code]?.[soort]) { l[soort] = oud.landen[code][soort]; bewaard++; }
        }
      }
      for (const code of Object.keys(NL_GRENZEN)) {
        if (!stromen[code] && oud.stromen?.[code]) { stromen[code] = oud.stromen[code]; bewaard++; }
      }
    }
  } catch { /* geen of onleesbaar vorig bestand */ }
  if (bewaard) console.warn(`[warn] ${bewaard} reeks(en) niet binnengekomen; vorige versie gehouden`);

  const uit = {
    generated_at: new Date().toISOString(),
    bron: token ? 'entsoe' : 'energy-charts',
    datum: dag.datum,
    start: new Date(dag.start).toISOString(),
    kwartieren: n,
    eenheden: { prijs: 'EUR/MWh', vraag: 'MW', opwek: 'MW', stroom: 'MW (+ = import naar NL)' },
    grenzen: Object.fromEntries(Object.entries(NL_GRENZEN).map(([c, g]) => [c, { kabel: g.kabel }])),
    landen,
    stromen,
  };
  fs.writeFileSync(output, JSON.stringify(uit));
  const metPrijs = Object.values(landen).filter((l) => l.prijs).length;
  console.log(`${dag.datum}: ${metPrijs} landen met prijs, ${Object.keys(stromen).length} grensstromen, `
    + `${(fs.statSync(output).size / 1024).toFixed(0)} KB -> ${output}`);
}

// Alleen draaien als script, niet bij importeren (tests).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
