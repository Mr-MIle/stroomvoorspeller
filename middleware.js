// Telt Home Assistant-installaties die /data/ha.json ophalen.
//
// Draait alleen op dat ene pad. Het bestand zelf blijft statisch uit de CDN
// komen: deze middleware geeft niets terug en telt op de achtergrond
// (waitUntil), dus gebruikers merken geen vertraging.
//
// Opslag: Upstash Redis via de REST-API (KV_REST_API_URL/TOKEN, gezet door
// de Vercel-integratie). Er worden geen IP-adressen bewaard: het IP gaat
// gehasht (met geheime sleutel + datum) een HyperLogLog in, die alleen een
// schatting van het aantal unieke waarden bijhoudt.
//
// Steekproef: 1 op de SAMPLE verzoeken wordt geteld, om binnen het gratis
// Upstash-tegoed te blijven. Een installatie met de standaard scan_interval
// van 30 min komt 48x per dag langs; de kans dat die een hele dag gemist
// wordt is (5/6)^48 ≈ 0,02%. Totalen worden in /api/ha-stats teruggeschaald.
//
// Daarnaast: wie haalt /data/forecast.json op? Gewone browsers (de eigen
// site) worden met dezelfde steekproef als één getal geteld. Alles wat geen
// gewone browser is (bots, scripts, andere sites) wordt geteld per user-agent,
// zodat te zien is welke partijen de voorspelling ophalen. Tot 31 dec 2026
// volledig (fc:ua:<dag>), daarna met dezelfde steekproef (fc:ua6:<dag>): de
// volledige telling kostte de helft van het gratis Upstash-tegoed.
// Ook hier geen IP-adressen. Uitlezen via /api/data-stats.
//
// Verloopdatum: niet bij elke telling een EXPIRE, dat was de helft van alle
// commando's. Zie upstash() onderaan.
//
// Sinds dec 2026 ook de nieuwe feeds (ha-v2.json, ha-kwartier.json,
// tarief-markt.json, stroomprijs.ics) en de blueprints in /blueprints/: per
// bestand een HyperLogLog van het gehashte IP (schatting unieke gebruikers) en
// een teller per user-agent, met dezelfde steekproef van 1 op SAMPLE (blueprints
// volledig: die worden alleen bij het importeren opgehaald).
// Uitlezen via /api/data-stats?bestand=<naam>.
//
// Sinds 4 dec 2026 (backlog HA6) per integratie apart te tellen:
// - Bij de nieuwe feeds een extra HyperLogLog voor HomeAssistant-user-agents
//   (nf:<naam>:ha:<dag>) en een voor de HACS-integratie (nf:<naam>:hacs:<dag>,
//   herkend aan "stroomvoorspeller-ha/<versie>" in de user-agent, met verdeling
//   per versie in nf:hacs:versie:<dag>).
// - Bij forecast.json een HyperLogLog voor HomeAssistant-user-agents
//   (fc:ha:uniek:<dag>, steekproef 1 op SAMPLE).
// - De agenda (stroomprijs.ics) en het evcc-tarief worden een paar keer per dag
//   opgehaald; met een steekproef zouden we gebruikers missen. Die tellen volledig.
// Alle HyperLogLogs gebruiken dezelfde hash (geheime sleutel|dag|IP), zodat
// /api/ha-stats?overzicht=1 ze kan samentellen zonder dubbeltellingen.
//
// Sinds 25 dec 2026: welke andere websites laden widget.js of een databestand?
// Een browser stuurt daarbij het domein van die site mee (Origin of Referer).
// Alleen dat domein wordt geteld, per bestand en per dag (dom:<dag>): geen
// pagina, geen IP-adres, geen browser. Onze eigen site telt niet mee.
// Uitlezen via /api/data-stats?domeinen=1.

export const NIEUW = ['ha-v2.json', 'ha-kwartier.json', 'tarief-markt.json', 'stroomprijs.ics'];
// Volledig geteld (geen steekproef); moet gelijk zijn aan VOLLEDIG in api/data-stats.js.
export const VOLLEDIG = ['tarief-markt.json', 'stroomprijs.ics'];
const HA_UA = /^HomeAssistant\//;
const HACS_UA = /stroomvoorspeller-ha\/(\d+(?:\.\d+){0,2})/;

export const config = {
  matcher: [
    '/data/ha.json',
    '/data/forecast.json',
    '/data/ha-v2.json',
    '/data/ha-kwartier.json',
    '/data/tarief-markt.json',
    '/data/stroomprijs.ics',
    '/data/prices.json',
    '/widget.js',
    '/blueprints/:path*',
  ],
};

export const SAMPLE = 6;
const TTL = 400 * 86400; // sleutels verlopen na ruim een jaar
const UA_MAX = 160; // user-agent ingekort opslaan

export default function middleware(request, context) {
  if (!process.env.KV_REST_API_URL || !process.env.KV_REST_API_TOKEN) return;

  const pad = new URL(request.url).pathname;
  const taken = [];
  const domein = externDomein(request);
  if (domein) taken.push(telDomein(pad, domein).catch(() => {}));
  // widget.js en prices.json tellen alleen per domein, niet per gebruiker.
  if (!ALLEEN_DOMEIN.includes(pad)) {
    const task = telGebruik(request, pad);
    if (task) taken.push(task);
  }
  if (taken.length && context && typeof context.waitUntil === 'function') context.waitUntil(Promise.all(taken));
}

// Bestaande tellingen per bestand; geeft niets terug als het verzoek buiten de steekproef valt.
function telGebruik(request, pad) {
  let task;
  const naam = bestandsnaam(pad);
  if (naam) {
    // Blueprints worden zelden opgehaald (alleen bij importeren): volledig tellen.
    if (!naam.startsWith('blueprint:') && !VOLLEDIG.includes(naam) && Math.random() * SAMPLE >= 1) return;
    task = telBestand(request, naam).catch(() => {});
  } else if (pad === '/data/forecast.json') {
    if (Math.random() * SAMPLE >= 1) return;
    const ua = request.headers.get('user-agent') || '';
    const browser = isBrowser(ua);
    // HA-installaties ook uniek tellen, zoals bij ha.json.
    const ip = !browser && HA_UA.test(ua) ? ipVan(request) : null;
    task = telForecast(ua, browser, new Date(), ip).catch(() => {});
  } else {
    if (Math.random() * SAMPLE >= 1) return;
    task = tel(request).catch(() => {});
  }
  return task;
}

const ALLEEN_DOMEIN = ['/widget.js', '/data/prices.json'];
const EIGEN = /(^|\.)stroomvoorspeller\.(nl|online)$/;
// Diensten waar particulieren een eigen subdomein hebben: dat subdomein kan naar
// een persoon wijzen, dus alleen de dienst zelf wordt geteld.
const PERSOONLIJK = /(?:^|\.)(duckdns\.org|nabu\.casa|synology\.me|myqnapcloud\.com|ddns\.net|no-ip\.org|hopto\.org|ts\.net)$/;

// Domein van de andere website die dit bestand laadt, of null (eigen site, script, onbekend).
export function externDomein(request) {
  for (const kop of ['origin', 'referer']) {
    const waarde = request.headers.get(kop);
    if (!waarde || waarde === 'null') continue;
    let u;
    try { u = new URL(waarde); } catch { continue; }
    if (/-extension:$/.test(u.protocol)) return '(browserextensie)';
    if (!/^https?:$/.test(u.protocol)) return '(app)';
    const host = u.hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
    if (EIGEN.test(host) || host === new URL(request.url).hostname.replace(/^www\./, '')) return null;
    // Thuisnetwerk of los IP-adres: nooit het adres zelf bewaren.
    if (/^[\d.]+$/.test(host) || host.startsWith('[') || !host.includes('.') || /\.(local|lan|home|internal|localdomain|arpa)$/.test(host)) return '(thuisnetwerk of IP-adres)';
    const p = host.match(PERSOONLIJK);
    if (p) return '*.' + p[1];
    return /^[a-z0-9.-]{3,100}$/.test(host) ? host : null;
  }
  return null;
}

export async function telDomein(pad, domein, now = new Date()) {
  const k = `dom:${now.toISOString().slice(0, 10)}`;
  const cmds = [['HINCRBY', k, `${pad.replace(/^\/(data\/)?/, '')}|${domein}`, 1], ['EXPIRE', k, TTL]];
  await upstash(cmds);
  return cmds;
}

// Naam waaronder een nieuw bestand geteld wordt, of null voor ha.json/forecast.json.
export function bestandsnaam(pad) {
  const m = pad.match(/^\/data\/([\w.-]+)$/);
  if (m && NIEUW.includes(m[1])) return m[1];
  const b = pad.match(/^\/blueprints\/([\w-]+\.yaml)$/);
  return b ? 'blueprint:' + b[1] : null;
}

export async function telBestand(request, naam, now = new Date()) {
  const ruw = request.headers.get('user-agent') || '';
  const ua = (ruw || '(geen user-agent)').slice(0, UA_MAX);
  const dag = now.toISOString().slice(0, 10);
  const h = await hashVan(ipVan(request), dag);
  const kUniek = `nf:${naam}:uniek:${dag}`;
  const kUa = `nf:${naam}:ua:${dag}`;
  const cmds = [
    ['PFADD', kUniek, h],
    ['HINCRBY', kUa, ua, 1],
    ['EXPIRE', kUniek, TTL],
    ['EXPIRE', kUa, TTL],
  ];
  if (!naam.startsWith('blueprint:') && HA_UA.test(ruw)) {
    const kHa = `nf:${naam}:ha:${dag}`;
    cmds.push(['PFADD', kHa, h], ['EXPIRE', kHa, TTL]);
    const hacs = ruw.match(HACS_UA);
    if (hacs) {
      const kHacs = `nf:${naam}:hacs:${dag}`;
      const kVersie = `nf:hacs:versie:${dag}`;
      cmds.push(['PFADD', kHacs, h], ['HINCRBY', kVersie, hacs[1], 1], ['EXPIRE', kHacs, TTL], ['EXPIRE', kVersie, TTL]);
    }
  }
  await upstash(cmds);
  return cmds;
}

export function ipVan(request) {
  return (
    request.headers.get('x-real-ip') ||
    (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
    'onbekend'
  );
}

// Zelfde hash voor alle tellingen, zodat HyperLogLogs samen te tellen zijn.
export async function hashVan(ip, dag) {
  const hash = await sha256(`${process.env.HA_SALT || process.env.KV_REST_API_TOKEN}|${dag}|${ip}`);
  return hash.slice(0, 32);
}

// Gewone browser = Mozilla-UA met een bekende engine en zonder bot-/scriptkenmerk.
// Een scraper die zich als browser voordoet valt hier ook onder; dat is niet
// te onderscheiden.
export function isBrowser(ua) {
  if (!/^Mozilla\/5\.0 /.test(ua)) return false;
  if (!/(Chrome|Safari|Firefox|Edg)\//.test(ua)) return false;
  return !/bot|crawl|spider|slurp|headless|lighthouse|python|curl|wget|httpx|axios|node|go-http|java|okhttp|scrapy|preview|monitor/i.test(ua);
}

// ip alleen meegeven voor een HA-verzoek: dan telt het ook als unieke
// installatie (fc:ha:uniek).
export async function telForecast(ua, browser, now = new Date(), ip = null) {
  const dag = now.toISOString().slice(0, 10);
  let cmds;
  if (browser) {
    const k = `fc:browser:${dag}`;
    cmds = [['INCR', k], ['EXPIRE', k, TTL]];
  } else {
    const k = `fc:ua6:${dag}`; // 6 = steekproef 1 op SAMPLE
    const naam = (ua || '(geen user-agent)').slice(0, UA_MAX);
    cmds = [['HINCRBY', k, naam, 1], ['EXPIRE', k, TTL]];
    if (ip) {
      const kHa = `fc:ha:uniek:${dag}`;
      cmds.push(['PFADD', kHa, await hashVan(ip, dag)], ['EXPIRE', kHa, TTL]);
    }
  }
  await upstash(cmds);
  return cmds;
}

// Verstuurt de tellingen en zet de verloopdatum alleen als een teller nog op 1
// of 2 staat. Elke sleutel hoort bij een teller (INCR/HINCRBY) in hetzelfde
// pakket die bij het ontstaan van de sleutel op 1 begint, dus elke sleutel
// krijgt zijn verloopdatum; de tweede keer is een vangnet als de eerste mislukt.
// Nieuwe sleutel zonder zo'n teller toevoegen? Dan zou die nooit verlopen.
export async function upstash(cmds) {
  const tellingen = cmds.filter((c) => c[0] !== 'EXPIRE');
  const uit = await verstuur(tellingen);
  const nieuw = tellingen.some((c, i) => /^H?INCR/.test(c[0]) && !(Number(uit[i] && uit[i].result) > 2));
  if (nieuw) await verstuur(cmds.filter((c) => c[0] === 'EXPIRE'));
}

async function verstuur(cmds) {
  const r = await fetch(`${process.env.KV_REST_API_URL}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.KV_REST_API_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(cmds),
  });
  if (!r.ok) throw new Error(`Upstash gaf ${r.status}`);
  return r.json();
}

export async function tel(request, now = new Date()) {
  const ua = request.headers.get('user-agent') || '';
  const dag = now.toISOString().slice(0, 10); // UTC-dag

  const m = ua.match(/^HomeAssistant\/(\d+)\.(\d+)/);
  let cmds;
  if (m) {
    const versie = `${m[1]}.${m[2]}`;
    const kUniek = `ha:uniek:${dag}`;
    const kReq = `ha:req:${dag}`;
    const kVersie = `ha:versie:${dag}`;
    cmds = [
      ['PFADD', kUniek, await hashVan(ipVan(request), dag)],
      ['INCR', kReq],
      ['HINCRBY', kVersie, versie, 1],
      ['EXPIRE', kUniek, TTL],
      ['EXPIRE', kReq, TTL],
      ['EXPIRE', kVersie, TTL],
    ];
  } else {
    const kOverig = `ha:overig:${dag}`;
    cmds = [
      ['INCR', kOverig],
      ['EXPIRE', kOverig, TTL],
    ];
  }

  await upstash(cmds);
  return cmds;
}

async function sha256(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
