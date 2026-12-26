// Websitestatistieken voor de privépagina /beheer/statistieken.
//
// GET /api/site-stats?periode=30     (periode = 7 of 30 dagen)
// Header: Authorization: Bearer <HA_STATS_TOKEN>  (of ?token=..., zoals /api/ha-stats)
//
// Haalt live op, bij elke aanvraag, uit een paar bronnen. Faalt één bron, dan
// komen de andere gewoon mee en staat bij die bron een foutmelding.
//
// 0. Vercel Web Analytics (REST): bezoekers en paginaweergaven, hoofdbron sinds
//    16 dec 2026. Het script staat op het eigen domein, dus adblockers houden
//    het minder tegen dan Cloudflare, en Vercel samplet niet.
//    Nodig in Vercel: VERCEL_ANALYTICS_TOKEN (persoonlijk access token).
//    Beperking Hobby-plan: alleen de laatste 31 dagen, dus bij 30 dagen geen
//    vergelijking met de vorige periode.
//    Faalt Vercel, dan valt de pagina terug op Cloudflare (1).
// 1. Cloudflare Web Analytics (GraphQL): bezoeken en paginaweergaven per dag
//    over twee periodes (huidig + vorige, voor de vergelijking), en voor de
//    huidige periode de verdeling per pagina, verwijzer en apparaat.
//    Nodig in Vercel: CF_API_TOKEN (Account Analytics: Read), CF_ACCOUNT_ID,
//    CF_SITE_TAG. Dezelfde waarden als de GitHub-secrets van teller-aanbieders.
// 2. GoatCounter: de events uit /api/klik (rekentool-*, bp-*, tip-*,
//    interesse-*), huidige en vorige periode.
//    Nodig in Vercel: GOATCOUNTER_READ_TOKEN, een API-token met het recht
//    "Read statistics". Het bestaande GOATCOUNTER_TOKEN mag alleen schrijven.
// 3. /api/ha-stats?overzicht=1: de Home Assistant- en datafeed-cijfers.
// 4. /api/push (GET): aantal abonnees op de pushmelding en de dagtellingen
//    (aan, uit, verlopen, verstuurd) van de laatste 14 dagen.
// 5. /api/data-stats?domeinen=1: andere websites die de widget of data laden.
//
// Er wordt niets opgeslagen. De repo is openbaar; daarom geen JSON-bestand
// met bezoekcijfers in public/data, maar deze beveiligde route.

const CF_ENDPOINT = 'https://api.cloudflare.com/client/v4/graphql';
const GC_BASIS = 'https://stroomvoorspeller.goatcounter.com/api/v0';

// Rekentools: event in GoatCounter → pagina waar de tool op staat.
export const TOOLS = [
  { naam: 'Batterij berekenen', event: 'rekentool-batterij', pad: '/batterij-berekenen' },
  { naam: 'Dynamisch contract berekenen', event: 'rekentool-dynamisch', pad: '/dynamisch-berekenen' },
  { naam: 'Salderen berekenen', event: 'rekentool-salderen', pad: '/salderen-berekenen' },
  { naam: 'Jaarafrekening-check', event: 'rekentool-jaarafrekening', pad: '/jaarafrekening-check' },
  { naam: 'Auto laden', event: 'rekentool-autoladen', pad: '/auto-laden' },
  { naam: 'ERE vergelijken', event: 'rekentool-ere', pad: '/ere-vergelijken' },
  { naam: 'Bespaarplan', event: 'bp-start', pad: '/bespaarplan' },
];

const CF_QUERY = `
query ($account: string!, $vorig: AccountRumPageloadEventsAdaptiveGroupsFilter_InputObject,
       $huidig: AccountRumPageloadEventsAdaptiveGroupsFilter_InputObject,
       $gisterNu: AccountRumPageloadEventsAdaptiveGroupsFilter_InputObject) {
  viewer {
    accounts(filter: {accountTag: $account}) {
      vorig: rumPageloadEventsAdaptiveGroups(limit: 100, filter: $vorig) {
        count sum { visits } dimensions { date }
      }
      huidig: rumPageloadEventsAdaptiveGroups(limit: 100, filter: $huidig) {
        count sum { visits } dimensions { date }
      }
      gisterNu: rumPageloadEventsAdaptiveGroups(limit: 5, filter: $gisterNu) {
        count sum { visits } dimensions { date }
      }
      paginas: rumPageloadEventsAdaptiveGroups(limit: 1000, filter: $huidig, orderBy: [count_DESC]) {
        count sum { visits } dimensions { requestPath }
      }
      verwijzers: rumPageloadEventsAdaptiveGroups(limit: 25, filter: $huidig, orderBy: [sum_visits_DESC]) {
        count sum { visits } dimensions { refererHost }
      }
      apparaten: rumPageloadEventsAdaptiveGroups(limit: 10, filter: $huidig, orderBy: [sum_visits_DESC]) {
        count sum { visits } dimensions { deviceType }
      }
    }
  }
}`;

const iso = (d) => d.toISOString().slice(0, 10);
const plusDagen = (d, n) => new Date(d.getTime() + n * 86400000);

// "/batterij-berekenen.html", "/batterij-berekenen/" en "/batterij-berekenen" zijn één pagina.
export function normaalPad(p) {
  let x = String(p || '/').split('?')[0];
  x = x.replace(/\.html$/, '').replace(/\/index$/, '/');
  if (x.length > 1) x = x.replace(/\/+$/, '');
  return x || '/';
}

function periodes(n) {
  const morgen = plusDagen(new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z'), 1);
  const start = plusDagen(morgen, -n); // huidige periode: laatste n dagen incl. vandaag
  const vorigStart = plusDagen(start, -n);
  return { morgen, start, vorigStart };
}

function dagenReeks(van, tot) {
  const uit = [];
  for (let d = van; d < tot; d = plusDagen(d, 1)) uit.push(iso(d));
  return uit;
}

async function cloudflare(n) {
  const token = process.env.CF_API_TOKEN;
  const account = process.env.CF_ACCOUNT_ID;
  const site = process.env.CF_SITE_TAG;
  if (!token || !account || !site) throw new Error('CF_API_TOKEN, CF_ACCOUNT_ID of CF_SITE_TAG ontbreekt in Vercel');

  const { morgen, start, vorigStart } = periodes(n);
  const filter = (van, tot) => ({
    AND: [{ datetime_geq: van.toISOString(), datetime_lt: tot.toISOString() }, { siteTag: site }],
  });
  const r = await fetch(CF_ENDPOINT, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query: CF_QUERY,
      variables: {
        account,
        vorig: filter(vorigStart, start),
        huidig: filter(start, morgen),
        // Gisteren tot hetzelfde tijdstip als nu: eerlijke vergelijking voor "vandaag tot nu toe".
        gisterNu: filter(plusDagen(morgen, -2), new Date(Date.now() - 86400000)),
      },
    }),
  });
  if (!r.ok) throw new Error(`Cloudflare gaf ${r.status}`);
  const data = await r.json();
  if (data.errors && data.errors.length) throw new Error('Cloudflare: ' + (data.errors[0].message || 'onbekende fout'));
  const acc = data.data.viewer.accounts[0] || {};

  const perDag = (groepen, dagen) => {
    const m = {};
    for (const g of groepen || []) {
      const d = g.dimensions.date;
      m[d] = m[d] || { weergaven: 0, bezoeken: 0 };
      m[d].weergaven += Number(g.count) || 0;
      m[d].bezoeken += Number(g.sum && g.sum.visits) || 0;
    }
    return dagen.map((dag) => ({ dag, weergaven: 0, bezoeken: 0, ...m[dag] }));
  };

  const paginas = {};
  for (const g of acc.paginas || []) {
    const p = normaalPad(g.dimensions.requestPath);
    paginas[p] = paginas[p] || { pad: p, weergaven: 0, bezoeken: 0 };
    paginas[p].weergaven += Number(g.count) || 0;
    paginas[p].bezoeken += Number(g.sum && g.sum.visits) || 0;
  }
  const groep = (lijst, veld, leeg) => (lijst || []).map((g) => ({
    naam: g.dimensions[veld] || leeg,
    weergaven: Number(g.count) || 0,
    bezoeken: Number(g.sum && g.sum.visits) || 0,
  }));

  return {
    per_dag: perDag(acc.huidig, dagenReeks(start, morgen)),
    per_dag_vorig: perDag(acc.vorig, dagenReeks(vorigStart, start)),
    gisteren_tot_nu: (acc.gisterNu || []).reduce((a, g) => ({
      weergaven: a.weergaven + (Number(g.count) || 0),
      bezoeken: a.bezoeken + (Number(g.sum && g.sum.visits) || 0),
    }), { weergaven: 0, bezoeken: 0 }),
    paginas: Object.values(paginas).sort((a, b) => b.weergaven - a.weergaven),
    verwijzers: groep(acc.verwijzers, 'refererHost', '(direct of onbekend)'),
    apparaten: groep(acc.apparaten, 'deviceType', '(onbekend)'),
  };
}

// Vercel Web Analytics. "bezoeken" is hier het aantal unieke bezoekers (per dag
// in de grafiek, over de hele periode in de totalen), net als in het
// Vercel-dashboard. Totalen gaan via een opsplitsing naar apparaat: elke
// bezoeker heeft één apparaattype, dus de som is het aantal unieke bezoekers.
const VC_BASIS = 'https://api.vercel.com/v1/query/web-analytics/visits/aggregate';
const VC_PROJECT = 'prj_GK3nYR7Td6pojdotWaYW0cyiy0t0';
const VC_TEAM = 'team_lY3dwaxAHcMpwW71MXITmNVN';
const VC_MAX_DAGEN = 31;

async function vcGet(token, params) {
  const q = new URLSearchParams({ projectId: VC_PROJECT, teamId: VC_TEAM, limit: '100', ...params });
  const r = await fetch(`${VC_BASIS}?${q}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    let msg = t.slice(0, 200);
    try { msg = JSON.parse(t).error.message || msg; } catch (e) { /* tekst houden */ }
    throw new Error(`Vercel gaf ${r.status} ${msg}`.trim());
  }
  return (await r.json()).data || [];
}

async function vercel(n) {
  const token = process.env.VERCEL_ANALYTICS_TOKEN;
  if (!token) throw new Error('VERCEL_ANALYTICS_TOKEN ontbreekt in Vercel');
  const { morgen, start, vorigStart } = periodes(n);
  const nu = new Date();
  const vroegst = plusDagen(morgen, -VC_MAX_DAGEN);
  const vorigVolledig = vorigStart >= vroegst;
  const ms = (d) => String(d.getTime());
  const tot = (d) => ms(new Date(d.getTime() - 1)); // until is inclusief

  const som = (rijen) => rijen.reduce((a, r) => ({
    bezoeken: a.bezoeken + (Number(r.visitors) || 0),
    weergaven: a.weergaven + (Number(r.pageviews) || 0),
  }), { bezoeken: 0, weergaven: 0 });
  const rij = (r, veld, leeg) => ({
    naam: r[veld] === 'Others' ? '(overig)' : r[veld] || leeg,
    weergaven: Number(r.pageviews) || 0,
    bezoeken: Number(r.visitors) || 0,
  });

  const [dagen, apparaten, vorig, standGisteren, gisterNu, paginas, uit, verwijzers] = await Promise.all([
    vcGet(token, { by: 'day', since: ms(vorigVolledig ? vorigStart : vroegst), until: ms(nu) }),
    vcGet(token, { by: 'deviceType', since: ms(start), until: ms(nu), limit: '10' }),
    vorigVolledig ? vcGet(token, { by: 'deviceType', since: ms(vorigStart), until: tot(start), limit: '10' }) : null,
    // Zelfde periode, één dag eerder (de dag die er nu af valt zit nog in de 31 dagen).
    vcGet(token, { by: 'deviceType', since: ms(plusDagen(start, -1)), until: tot(plusDagen(morgen, -1)), limit: '10' }),
    // Gisteren tot hetzelfde tijdstip als nu (Vercel rondt af op het hele uur).
    vcGet(token, { by: 'deviceType', since: ms(plusDagen(morgen, -2)), until: ms(new Date(nu.getTime() - 86400000)), limit: '10' }),
    vcGet(token, { by: 'requestPath', since: ms(start), until: ms(nu) }),
    vcGet(token, { by: 'requestPath', since: ms(start), until: ms(nu), filter: "startswith(requestPath,'/uit/')" }),
    vcGet(token, { by: 'referrerHostname', since: ms(start), until: ms(nu), limit: '25' }),
  ]);

  const perDagMap = {};
  for (const r of dagen) perDagMap[String(r.timestamp).slice(0, 10)] = { weergaven: Number(r.pageviews) || 0, bezoeken: Number(r.visitors) || 0 };
  const reeks = (van, totDag) => dagenReeks(van, totDag).map((dag) => ({ dag, weergaven: 0, bezoeken: 0, ...perDagMap[dag] }));

  const pag = {};
  for (const r of [...paginas, ...uit]) {
    if (r.requestPath === 'Others') continue;
    const p = normaalPad(r.requestPath);
    // De /uit/-query overlapt met de top 100: per pad de hoogste telling houden.
    const oud = pag[p];
    const nieuw = { pad: p, weergaven: Number(r.pageviews) || 0, bezoeken: Number(r.visitors) || 0 };
    if (!oud || nieuw.weergaven > oud.weergaven) pag[p] = nieuw;
  }

  return {
    bron: 'Vercel Web Analytics',
    per_dag: reeks(start, morgen),
    per_dag_vorig: reeks(vorigVolledig ? vorigStart : plusDagen(start, -1), start),
    vorig_volledig: vorigVolledig,
    totaal: som(apparaten),
    totaal_vorig: vorig ? som(vorig) : null,
    totaal_gisteren: som(standGisteren),
    gisteren_tot_nu: som(gisterNu),
    paginas: Object.values(pag).sort((a, b) => b.weergaven - a.weergaven),
    verwijzers: verwijzers.map((r) => rij(r, 'referrerHostname', '(direct of onbekend)')),
    apparaten: apparaten.map((r) => rij(r, 'deviceType', '(onbekend)')),
  };
}

// Alle events in een periode: { naam: aantal }. GoatCounter geeft maximaal 100
// paden per keer; de rest volgt via exclude_paths. De API-spec zegt niet hoe
// die lijst in de URL moet (komma's of herhaalde sleutel); we proberen beide.
// Geeft een volgend blok toch een fout, dan stoppen we met wat er al is en
// melden we dat de lijst onvolledig is (info).
const tijd = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z'); // op het hele uur, zoals de API vraagt

// GoatCounter geeft af en toe een losse fout (op 16 dec een 404 "not found" die
// een minuut later weg was). Daarom één nieuwe poging na een korte pauze,
// behalve bij een fout token (401/403): die gaat niet vanzelf over.
async function gcGet(token, q, poging = 1) {
  const r = await fetch(`${GC_BASIS}/stats/hits?${q}`, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
  if (r.ok) return { ok: true, data: await r.json() };
  if (poging === 1 && r.status !== 401 && r.status !== 403) {
    await new Promise((klaar) => setTimeout(klaar, 800));
    return gcGet(token, q, 2);
  }
  return { ok: false, status: r.status, tekst: (await r.text().catch(() => '')).slice(0, 200) };
}

async function goatPeriode(token, van, tot, info, perDag) {
  const uit = {};
  const gezien = [];
  for (let ronde = 0; ronde < 6; ronde++) {
    const basis = { start: tijd(van), end: tijd(tot), limit: '100' };
    let r;
    if (!gezien.length) {
      r = await gcGet(token, new URLSearchParams(basis));
    } else {
      const komma = new URLSearchParams({ ...basis, exclude_paths: gezien.join(',') });
      r = await gcGet(token, komma);
      if (!r.ok) {
        const herhaald = new URLSearchParams(basis);
        gezien.forEach((id) => herhaald.append('exclude_paths', String(id)));
        r = await gcGet(token, herhaald);
      }
    }
    if (!r.ok) {
      if (ronde === 0) throw new Error(`GoatCounter gaf ${r.status} ${r.tekst}`.trim());
      info.push(`${tijd(van).slice(0, 10)}: na ${gezien.length} events gestopt (GoatCounter gaf ${r.status} op het volgende blok)`);
      break;
    }
    const data = r.data;
    for (const h of data.hits || []) {
      if (h.path_id != null) gezien.push(h.path_id);
      const naam = String(h.path || '').replace(/^\//, '');
      uit[naam] = (uit[naam] || 0) + (Number(h.count != null ? h.count : h.count_unique) || 0);
      for (const st of h.stats || []) {
        if (!st || !st.day || !st.daily) continue;
        const dag = String(st.day).slice(0, 10);
        perDag[naam] = perDag[naam] || {};
        perDag[naam][dag] = (perDag[naam][dag] || 0) + Number(st.daily);
      }
    }
    if (!data.more || !(data.hits || []).length) break;
  }
  return uit;
}

async function goatcounter(n) {
  const token = process.env.GOATCOUNTER_READ_TOKEN;
  if (!token) throw new Error('GOATCOUNTER_READ_TOKEN ontbreekt in Vercel');
  const { morgen, start, vorigStart } = periodes(n);
  // Na elkaar, niet tegelijk: GoatCounter staat 4 verzoeken per seconde toe.
  const info = [];
  const perDag = {};
  const huidig = await goatPeriode(token, start, morgen, info, perDag);
  const vorig = await goatPeriode(token, vorigStart, start, info, perDag);
  const namen = [...new Set([...Object.keys(huidig), ...Object.keys(vorig)])];
  return {
    info,
    // Per event per dag (alleen als GoatCounter dagcijfers meegeeft), voor de vergelijking met gisteren.
    per_dag: perDag,
    events: namen
      .map((naam) => ({ naam, aantal: huidig[naam] || 0, vorig: vorig[naam] || 0 }))
      .sort((a, b) => b.aantal - a.aantal || a.naam.localeCompare(b.naam)),
  };
}

async function homeAssistant(req, token) {
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const r = await fetch(`https://${host}/api/ha-stats?overzicht=1&dagen=9`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!r.ok) throw new Error(`/api/ha-stats gaf ${r.status}`);
  const d = await r.json();
  // Zelfde gemiddelde, één dag eerder (dag 2 t/m 8 terug): voor de vergelijking met gisteren.
  const eerder = (d.dagen || []).slice(2, 9);
  const gem = eerder.length ? Math.round((eerder.reduce((a, r) => a + (r.ha_totaal || 0), 0) / eerder.length) * 10) / 10 : null;
  return { gemiddeld_7_dagen: d.gemiddeld_7_dagen || {}, ha_totaal_gemiddeld_gisteren: gem, vandaag: (d.dagen || [])[0] || null };
}

async function push(req, token) {
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const r = await fetch(`https://${host}/api/push`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!r.ok) throw new Error(`/api/push gaf ${r.status}`);
  return r.json();
}

async function websites(req, token, n) {
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const r = await fetch(`https://${host}/api/data-stats?domeinen=1&dagen=${n}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!r.ok) throw new Error(`/api/data-stats gaf ${r.status}`);
  return r.json();
}

// Aantal gekoppelde batterijen (/batterij-besparing). Het ontvangstpunt bij Cloudflare geeft alleen aantallen.
async function batterijen() {
  const r = await fetch('https://batterij.ontvangstpunt.workers.dev/v1/aantal', { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`Ontvangstpunt gaf ${r.status}`);
  return r.json();
}

const veilig = (p) => p.then((data) => ({ ok: true, data }), (e) => ({ ok: false, fout: String(e.message || e) }));

export default async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  const token = url.searchParams.get('token') || (req.headers.authorization || '').replace(/^Bearer /, '');
  const expected = process.env.HA_STATS_TOKEN;
  if (!expected || token !== expected) {
    res.status(401).json({ error: 'niet geautoriseerd' });
    return;
  }

  const n = url.searchParams.get('periode') === '7' ? 7 : 30;
  const [vc, gc, ha, pu, ws, ba] = await Promise.all([
    veilig(vercel(n)),
    veilig(goatcounter(n)),
    veilig(homeAssistant(req, expected)),
    veilig(push(req, expected)),
    veilig(websites(req, expected, n)),
    veilig(batterijen()),
  ]);
  // Cloudflare alleen als terugval, als Vercel faalt.
  const cf = vc.ok ? { ok: false, fout: 'niet opgehaald (Vercel werkt)' } : await veilig(cloudflare(n));
  if (cf.ok) cf.data.bron = 'Cloudflare Web Analytics';

  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.status(200).json({
    periode_dagen: n,
    gemaakt: new Date().toISOString(),
    tools: TOOLS,
    vercel: vc,
    cloudflare: cf,
    goatcounter: gc,
    home_assistant: ha,
    push: pu,
    websites: ws,
    batterijen: ba,
  });
}
