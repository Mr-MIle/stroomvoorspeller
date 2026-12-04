// Leest de Home Assistant-telling uit (zie middleware.js).
//
// GET /api/ha-stats?token=...&dagen=30
// Beveiligd met HA_STATS_TOKEN (Vercel-omgevingsvariabele).
//
// Per UTC-dag:
//   installaties  unieke IP's met een HomeAssistant-user-agent (≈ installaties)
//   verzoeken     geschat totaal aantal HA-verzoeken (steekproef x SAMPLE)
//   overig        geschat aantal verzoeken zonder HA-user-agent
//   versies       aandeel per HA-versie (op basis van verzoeken)
//
// Met &overzicht=1: alle routes (ha.json, forecast.json, ha-v2, HACS, agenda,
// evcc, blueprints) naast elkaar, zie overzicht() onderaan.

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
  // Geen read-only token: Redis telt PFCOUNT als schrijfcommando (het werkt
  // de cache in de HyperLogLog bij), dus de read-only token weigert het.
  const kvToken = process.env.KV_REST_API_TOKEN;
  if (!kvUrl || !kvToken) {
    res.status(500).json({ error: 'Upstash-variabelen ontbreken' });
    return;
  }

  const n = Math.min(Math.max(parseInt(url.searchParams.get('dagen') || '30', 10) || 30, 1), 400);
  const dagen = [];
  const vandaag = Date.now();
  for (let i = 0; i < n; i++) {
    dagen.push(new Date(vandaag - i * 86400000).toISOString().slice(0, 10));
  }

  if (url.searchParams.get('overzicht')) {
    await overzicht(res, kvUrl, kvToken, dagen);
    return;
  }

  const cmds = dagen.flatMap((d) => [
    ['PFCOUNT', `ha:uniek:${d}`],
    ['GET', `ha:req:${d}`],
    ['GET', `ha:overig:${d}`],
    ['HGETALL', `ha:versie:${d}`],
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

  const rijen = dagen.map((dag, i) => {
    const [uniek, req, overig, versie] = out.slice(i * 4, i * 4 + 4).map((x) => x.result);
    const versies = {};
    const lijst = Array.isArray(versie) ? versie : [];
    let totaal = 0;
    for (let j = 0; j < lijst.length; j += 2) totaal += Number(lijst[j + 1]);
    for (let j = 0; j < lijst.length; j += 2) {
      versies[lijst[j]] = Math.round((Number(lijst[j + 1]) / totaal) * 1000) / 10;
    }
    return {
      dag,
      installaties: Number(uniek) || 0,
      verzoeken: (Number(req) || 0) * SAMPLE,
      overig: (Number(overig) || 0) * SAMPLE,
      versies_pct: versies,
    };
  });

  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    toelichting:
      'Dag = UTC. installaties = unieke IP-adressen met HomeAssistant-user-agent (ondergrens: meerdere installaties achter één IP tellen als één). verzoeken en overig zijn geschat uit een steekproef van 1 op ' +
      SAMPLE +
      '.',
    dagen: rijen,
  });
}

// GET /api/ha-stats?token=...&dagen=14&overzicht=1  (backlog HA6, sinds 4 dec 2026)
// Alle routes naast elkaar, per UTC-dag. Alle HyperLogLogs gebruiken dezelfde
// hash (zie middleware.js), dus PFCOUNT over meerdere sleutels geeft het aantal
// zonder dubbeltellingen. Cijfers vóór 4 dec 2026 zijn alleen voor ha.json compleet.
const BLUEPRINTS = ['goedkoopste-blok.yaml', 'auto-laden.yaml', 'zonnepanelen-negatief.yaml',
  'batterij-signaal.yaml', 'melding-morgen.yaml'];

async function overzicht(res, kvUrl, kvToken, dagen) {
  const sleutels = (d) => ({
    ha: `ha:uniek:${d}`,
    fc: `fc:ha:uniek:${d}`,
    v2: `nf:ha-v2.json:ha:${d}`,
    hacs: `nf:ha-v2.json:hacs:${d}`,
    kw: `nf:ha-kwartier.json:ha:${d}`,
  });
  const perDag = (d) => {
    const k = sleutels(d);
    return [
      ['PFCOUNT', k.ha],
      ['PFCOUNT', k.fc],
      ['PFCOUNT', k.v2],
      ['PFCOUNT', k.hacs],
      ['PFCOUNT', k.kw],
      ['PFCOUNT', `nf:stroomprijs.ics:uniek:${d}`],
      ['PFCOUNT', `nf:tarief-markt.json:uniek:${d}`],
      ['PFCOUNT', k.ha, k.fc, k.v2, k.kw],
      ['PFCOUNT', k.ha, k.v2],
      ['HGETALL', `nf:hacs:versie:${d}`],
      ...BLUEPRINTS.map((b) => ['PFCOUNT', `nf:blueprint:${b}:uniek:${d}`]),
    ];
  };
  const breedte = perDag('x').length;

  const r = await fetch(`${kvUrl}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${kvToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(dagen.flatMap(perDag)),
  });
  if (!r.ok) {
    res.status(502).json({ error: `Upstash gaf ${r.status}` });
    return;
  }
  const out = await r.json();

  const rijen = dagen.map((dag, i) => {
    const v = out.slice(i * breedte, (i + 1) * breedte).map((x) => x.result);
    const getal = (x) => Number(x) || 0;
    const [haJson, fc, v2, hacs, kw, ics, evcc, totaal, haEnV2] = v.slice(0, 9).map(getal);
    const versies = {};
    const lijst = Array.isArray(v[9]) ? v[9] : [];
    for (let j = 0; j < lijst.length; j += 2) versies[lijst[j]] = getal(lijst[j + 1]);
    const blueprints = {};
    BLUEPRINTS.forEach((b, j) => {
      blueprints[b.replace(/\.yaml$/, '')] = getal(v[10 + j]);
    });
    return {
      dag,
      ha_totaal: totaal,
      yaml_ha_json: haJson,
      yaml_forecast_json: fc,
      yaml_ha_v2: Math.max(v2 - hacs, 0),
      hacs,
      ha_kwartier: kw,
      overlap_ha_json_en_ha_v2: Math.max(haJson + v2 - haEnV2, 0),
      agenda_ics: ics,
      evcc_tarief: evcc,
      blueprint_imports: blueprints,
      hacs_versies_verzoeken: versies,
    };
  });

  // Gemiddelde over de laatste 7 volledige dagen (vandaag telt nog niet mee).
  const vol = rijen.slice(1, 8);
  const gemiddeld = {};
  if (vol.length) {
    for (const veld of ['ha_totaal', 'yaml_ha_json', 'yaml_forecast_json', 'yaml_ha_v2', 'hacs', 'ha_kwartier',
      'overlap_ha_json_en_ha_v2', 'agenda_ics', 'evcc_tarief']) {
      gemiddeld[veld] = Math.round((vol.reduce((a, rij) => a + rij[veld], 0) / vol.length) * 10) / 10;
    }
  }

  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    toelichting:
      'Dag = UTC. Alle getallen zijn geschatte unieke IP-adressen per dag (ondergrens: meerdere installaties achter één IP tellen als één). ' +
      'ha_totaal = HA-installaties op ha.json, forecast.json, ha-v2.json of ha-kwartier.json samen, zonder dubbeltellingen. ' +
      'yaml_* = HA met een REST-sensor; yaml_forecast_json en de nieuwe routes worden pas sinds 4 dec 2026 zo geteld. ' +
      'hacs = de HACS-integratie (user-agent stroomvoorspeller-ha). overlap = installaties die zowel ha.json als ha-v2.json ophalen. ' +
      'agenda_ics en evcc_tarief tellen alle ophalers, volledig. blueprint_imports = unieke IP-adressen die de blueprint downloadden (import, geen gebruik). ' +
      'HA-routes zijn geteld met een steekproef van 1 op ' + SAMPLE + '; een installatie die zelden ophaalt kan op een dag gemist worden.',
    gemiddeld_7_dagen: gemiddeld,
    dagen: rijen,
  });
}
