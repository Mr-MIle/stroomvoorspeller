// Leest uit wie /data/forecast.json ophaalt (zie middleware.js).
//
// GET /api/data-stats?token=...&dagen=14
// Beveiligd met HA_STATS_TOKEN (dezelfde sleutel als /api/ha-stats).
//
// Per UTC-dag:
//   browsers   geschat aantal verzoeken van gewone browsers (steekproef x SAMPLE)
//   overig     alle andere verzoeken, volledig geteld, per user-agent
// Plus een totaal per user-agent over de hele periode, hoogste eerst.

const SAMPLE = 6; // moet gelijk zijn aan SAMPLE in middleware.js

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

  const cmds = dagen.flatMap((d) => [
    ['GET', `fc:browser:${d}`],
    ['HGETALL', `fc:ua:${d}`],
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
    const [browser, ua] = out.slice(i * 2, i * 2 + 2).map((x) => x.result);
    const overig = {};
    const lijst = Array.isArray(ua) ? ua : [];
    for (let j = 0; j < lijst.length; j += 2) {
      const aantal = Number(lijst[j + 1]) || 0;
      overig[lijst[j]] = aantal;
      totaal[lijst[j]] = (totaal[lijst[j]] || 0) + aantal;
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
      '; overig (alles wat geen gewone browser is) is volledig geteld per user-agent, ingekort tot 160 tekens. Een scraper die zich als browser voordoet telt mee als browser.',
    per_user_agent: perUserAgent,
    dagen: rijen,
  });
}
