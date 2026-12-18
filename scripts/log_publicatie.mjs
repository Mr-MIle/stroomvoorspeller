// Legt per leverdag vast wanneer de site de prijzen van die dag binnenhaalde.
// Draait in check-prices.yml en update-prices.yml direct na fetch_prices.py.
// Uitvoer: public/data/publicatie.json, getoond onderaan /morgen (publicatie.js).
//
// Per leverdag:
//   eerst     generated_at van de eerste prices.json waarin de hele dag stond
//   bron      waar die eerste versie vandaan kwam (entsoe / energyzero / energy-charts)
//   kwartier  generated_at van de eerste prices.json met alle kwartieren van die dag
//             (gelijk aan `eerst` als ENTSO-E meteen kwartieren leverde)
//
// Het tijdstip is wanneer onze pipeline de prijzen ophaalde, niet wanneer de beurs of
// ENTSO-E ze publiceerde. De pipeline pollt elke 10 minuten; daarna duurt het nog een
// paar minuten tot de site is bijgewerkt.
//
// Alleen leverdagen ná vandaag (Amsterdam) worden nieuw opgenomen, zodat de historie
// in prices.json niet achteraf als "vandaag binnengekomen" wordt gelogd. Een
// bestaande `eerst` wordt nooit overschreven.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const BEWAAR_DAGEN = 90;

export function amsterdamDatum(iso) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam' }).format(new Date(iso));
}

// Telt per leverdag de uren en kwartieren in een prices.json-object.
function tel(prijzen) {
  const uren = {};
  const kwartieren = {};
  for (const p of prijzen.prices || []) uren[p.time.slice(0, 10)] = (uren[p.time.slice(0, 10)] || 0) + 1;
  for (const p of prijzen.prices_15m || []) kwartieren[p.time.slice(0, 10)] = (kwartieren[p.time.slice(0, 10)] || 0) + 1;
  return { uren, kwartieren };
}

// Werkt het log bij met één momentopname van prices.json. Geeft true als er iets wijzigde.
export function verwerk(log, prijzen) {
  const tijd = prijzen.generated_at;
  if (!tijd) return false;
  const vandaag = amsterdamDatum(tijd);
  const { uren, kwartieren } = tel(prijzen);
  let gewijzigd = false;

  for (const [datum, n] of Object.entries(uren)) {
    if (datum <= vandaag || n < 23) continue; // alleen complete toekomstige dagen
    let dag = log.dagen.find((d) => d.datum === datum);
    if (!dag) {
      const morgen = datum === Object.keys(uren).sort().at(-1);
      const bron = (morgen && prijzen.tomorrow_source) || prijzen.source || null;
      dag = { datum, eerst: tijd, bron, kwartier: null };
      log.dagen.push(dag);
      gewijzigd = true;
    }
    if (!dag.kwartier && (kwartieren[datum] || 0) >= n * 4) {
      dag.kwartier = tijd;
      gewijzigd = true;
    }
  }

  if (gewijzigd) {
    log.dagen.sort((a, b) => (a.datum < b.datum ? 1 : -1));
    log.dagen = log.dagen.slice(0, BEWAAR_DAGEN);
  }
  return gewijzigd;
}

export function leesLog(pad) {
  if (!existsSync(pad)) return { uitleg: '', dagen: [] };
  return JSON.parse(readFileSync(pad, 'utf8'));
}

export function schrijfLog(pad, log) {
  log.uitleg =
    'Per leverdag: wanneer stroomvoorspeller.nl de day-ahead-prijzen ophaalde (UTC). ' +
    "'eerst' = eerste complete dag, 'bron' = waar die vandaan kwam, " +
    "'kwartier' = eerste keer alle kwartierprijzen. Geen publicatietijd van de beurs.";
  writeFileSync(pad, JSON.stringify(log, null, 1) + '\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const PRIJZEN = 'public/data/prices.json';
  const LOG = 'public/data/publicatie.json';
  const log = leesLog(LOG);
  const prijzen = JSON.parse(readFileSync(PRIJZEN, 'utf8'));
  if (verwerk(log, prijzen)) {
    schrijfLog(LOG, log);
    console.log(`[publicatie] bijgewerkt: ${JSON.stringify(log.dagen[0])}`);
  } else {
    console.log('[publicatie] niets nieuws');
  }
}
