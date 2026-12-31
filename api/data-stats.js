// Leest uit wie /data/forecast.json ophaalt (zie middleware.js).
//
// GET /api/data-stats?token=...&dagen=14
// Beveiligd met HA_STATS_TOKEN (dezelfde sleutel als /api/ha-stats).
//
// Per UTC-dag:
//   browsers   geschat aantal verzoeken van gewone browsers (steekproef x SAMPLE)
//   overig     alle andere verzoeken per user-agent: t/m 31 dec 2026 volledig
//              geteld (fc:ua), daarna geschat (fc:ua6, steekproef x SAMPLE)
// Plus een totaal per user-agent over de hele periode, hoogste eerst.
//
// GET /api/data-stats?token=...&dagen=14&bestand=ha-v2.json
// Telling van een nieuw bestand (ha-v2.json, ha-kwartier.json, tarief-markt.json,
// stroomprijs.ics) of een blueprint (bestand=blueprint:auto-laden.yaml, of
// bestand=blueprints voor alle blueprints samen): per dag de geschatte unieke
// gebruikers en verzoeken per user-agent. Zonder 'bestand' is de uitvoer gelijk
// aan vroeger (forecast.json).
//
// GET /api/data-stats?token=...&dagen=30&domeinen=1
// Welke andere websites widget.js of een databestand laden (sinds 25 dec 2026):
// per domein het aantal keer laden per bestand en de laatste dag. Volledig geteld.

const SAMPLE = 6; // moet gelijk zijn aan SAMPLE in middleware.js
const NIEUW = ['ha-v2.json', 'ha-kwartier.json', 'tarief-markt.json', 'stroomprijs.ics'];
// Volledig geteld sinds 4 dec 2026 (moet gelijk zijn aan VOLLEDIG in middleware.js).
const VOLLEDIG = ['tarief-markt.json', 'stroomprijs.ics'];
const BLUEPRINTS = ['goedkoopste-blok.yaml', 'auto-laden.yaml', 'zonnepanelen-negatief.yaml',
  'batterij-signaal.yaml', 'melding-morgen.yaml'];

export default async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  const token = url.searchParams.get('token') || (req.headers.authorization || '').replace(/^Bearer /, '');
  const expected = process.env.HA_STATS_TOKEN;
  if (!expected || token !== expected) {
    res.status(401).json({ error: 'niet geautoriseerd' });
    return;
  }

  const kvUrl = process.env.KV_REST_API_URL;
  const kvToken = process.env.KV_REST_API_READ_ONLY_TOKEN || process.env.KV_REST_API_TOKEN;
  if (!kvUrl || !kvToken) {
    res.status(500).json({ error: 'Upstash-variabelen ontbreken' });
    return;
  }

  const n = Math.min(Math.max(parseInt(url.searchParams.get('dagen') || '14', 10) || 14, 1), 400);
  const dagen = [];
  const vandaag = Date.now();
  for (let i = 0; i < n; i++) {
    dagen.push(new Date(vandaag - i * 86400000).toISOString().slice(0, 10));
  }

  if (url.searchParams.get('domeinen')) {
    const r = await fetch(`${kvUrl}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${kvToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(dagen.map((d) => ['HGETALL', `dom:${d}`])),
    });
    if (!r.ok) {
      res.status(502).json({ error: `Upstash gaf ${r.status}` });
      return;
    }
    const per = new Map();
    (await r.json()).forEach((x, i) => {
      const l = Array.isArray(x.result) ? x.result : [];
      for (let j = 0; j < l.length; j += 2) {
        const [naam, domein] = l[j].split('|');
        const aantal = Number(l[j + 1]) || 0;
        // dagen loopt van nieuw naar oud: de eerste keer is de laatste dag.
        if (!per.has(domein)) per.set(domein, { domein, totaal: 0, laatst: dagen[i], bestanden: {} });
        const d = per.get(domein);
        d.totaal += aantal;
        d.bestanden[naam] = (d.bestanden[naam] || 0) + aantal;
      }
    });
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      toelichting:
        'Andere websites die widget.js of een databestand laden, aantal keer per bestand. Dag = UTC, geteld sinds 25 dec 2026. ' +
        'Alleen zichtbaar als de browser het domein meestuurt; een site die de data via een eigen server ophaalt staat hier niet bij.',
      domeinen: [...per.values()].sort((a, b) => b.totaal - a.totaal),
    });
    return;
  }

  const bestand = url.searchParams.get('bestand');
  if (bestand) {
    const namen = bestand === 'blueprints' ? BLUEPRINTS.map((b) => 'blueprint:' + b) : [bestand];
    const geldig = namen.every((x) => NIEUW.includes(x) || BLUEPRINTS.includes(x.replace(/^blueprint:/, '')));
    if (!geldig) {
      res.status(400).json({ error: 'onbekend bestand', bestanden: [...NIEUW, 'blueprints', ...BLUEPRINTS.map((b) => 'blueprint:' + b)] });
      return;
    }
    // PFCOUNT telt Redis als schrijfcommando: hier de schrijfsleutel (zoals /api/ha-stats).
    const schrijf = process.env.KV_REST_API_TOKEN;
    const uit = [];
    for (const naam of namen) {
      const c = dagen.flatMap((d) => [['PFCOUNT', `nf:${naam}:uniek:${d}`], ['HGETALL', `nf:${naam}:ua:${d}`]]);
      const rr = await fetch(`${kvUrl}/pipeline`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${schrijf}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(c),
      });
      if (!rr.ok) {
        res.status(502).json({ error: `Upstash gaf ${rr.status}` });
        return;
      }
      const o = await rr.json();
      const schaal = naam.startsWith('blueprint:') || VOLLEDIG.includes(naam) ? 1 : SAMPLE;
      const tot = {};
      const rij = dagen.map((dag, i) => {
        const [uniek, ua] = o.slice(i * 2, i * 2 + 2).map((x) => x.result);
        const per = {};
        const l = Array.isArray(ua) ? ua : [];
        for (let j = 0; j < l.length; j += 2) {
          const a = (Number(l[j + 1]) || 0) * schaal;
          per[l[j]] = a;
          tot[l[j]] = (tot[l[j]] || 0) + a;
        }
        return { dag, uniek: Number(uniek) || 0, verzoeken: Object.values(per).reduce((a, b) => a + b, 0), per_user_agent: per };
      });
      uit.push({
        bestand: naam,
        per_user_agent: Object.entries(tot).sort((a, b) => b[1] - a[1]).map(([user_agent, verzoeken]) => ({ user_agent, verzoeken })),
        dagen: rij,
      });
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      toelichting:
        'Dag = UTC. uniek = geschat aantal verschillende IP-adressen (ondergrens: meerdere gebruikers achter één IP tellen als één). ' +
        'Verzoeken van ha-v2.json en ha-kwartier.json zijn geschat uit een steekproef van 1 op ' + SAMPLE + '; ' + VOLLEDIG.join(', ') + ' (sinds 4 dec 2026) en blueprints zijn volledig geteld.',
      bestanden: uit,
    });
    return;
  }

  const cmds = dagen.flatMap((d) => [
    ['GET', `fc:browser:${d}`],
    ['HGETALL', `fc:ua:${d}`],
    ['HGETALL', `fc:ua6:${d}`],
  ]);

  const r = await fetch(`${kvUrl}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${kvToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmds),
  });
  if (!r.ok) {
    res.status(502).json({ error: `Upstash gaf ${r.status}` });
    return;
  }
  const out = await r.json();

  const totaal = {};
  const rijen = dagen.map((dag, i) => {
    const [browser, ua, ua6] = out.slice(i * 3, i * 3 + 3).map((x) => x.result);
    const overig = {};
    // Op de dag van de overgang bestaan beide sleutels; ze vullen elkaar aan.
    for (const [ruw, schaal] of [[ua, 1], [ua6, SAMPLE]]) {
      const lijst = Array.isArray(ruw) ? ruw : [];
      for (let j = 0; j < lijst.length; j += 2) {
        const aantal = (Number(lijst[j + 1]) || 0) * schaal;
        overig[lijst[j]] = (overig[lijst[j]] || 0) + aantal;
        totaal[lijst[j]] = (totaal[lijst[j]] || 0) + aantal;
      }
    }
    return { dag, browsers: (Number(browser) || 0) * SAMPLE, overig };
  });

  const perUserAgent = Object.entries(totaal)
    .sort((a, b) => b[1] - a[1])
    .map(([user_agent, verzoeken]) => ({ user_agent, verzoeken }));

  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    toelichting:
      'Verzoeken op /data/forecast.json. Dag = UTC. browsers is geschat uit een steekproef van 1 op ' +
      SAMPLE +
      '; overig (alles wat geen gewone browser is) per user-agent is t/m 31 dec 2026 volledig geteld en daarna uit dezelfde steekproef geschat, ingekort tot 160 tekens. Een scraper die zich als browser voordoet telt mee als browser.',
    per_user_agent: perUserAgent,
    dagen: rijen,
  });
}
