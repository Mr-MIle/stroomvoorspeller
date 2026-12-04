// Aanmelden en afmelden voor de pushmelding "prijzen van morgen" (backlog #101 stap 2).
//
// POST /api/push   body: {"actie":"aan","abonnement":<PushSubscription.toJSON()>}
// POST /api/push   body: {"actie":"uit","endpoint":"https://..."}
// GET  /api/push?token=...   aantal abonnees (zelfde sleutel als /api/ha-stats)
//
// Opslag: Upstash Redis (dezelfde als de HA-telling), hash "push:abo".
// Sleutel = sha256 van het endpoint, waarde = {endpoint, keys, sinds}.
// Er gaat geen IP-adres, mailadres of andere bezoekersinformatie mee de opslag in.
//
// Versturen gebeurt in GitHub Actions (scripts/push_morgen.mjs), niet hier.

const HASH = 'push:abo';
const MAX_PER_UUR = 20; // aanmeldingen per IP per uur

// Alleen echte pushdiensten van browsers. Zo kan niemand een willekeurige URL
// opslaan waar de verzendstap daarna verzoeken naartoe zou sturen.
const DIENSTEN = [
  /^fcm\.googleapis\.com$/,               // Chrome, Edge op Android, Samsung, Opera
  /^updates\.push\.services\.mozilla\.com$/, // Firefox
  /^web\.push\.apple\.com$/,              // Safari (macOS, iOS-beginscherm)
  /\.notify\.windows\.com$/,              // Edge op Windows
  /\.push\.apple\.com$/,
];

async function redis(cmds) {
  const r = await fetch(`${process.env.KV_REST_API_URL}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.KV_REST_API_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(cmds),
  });
  if (!r.ok) throw new Error(`redis ${r.status}`);
  return r.json();
}

async function sha256(tekst) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(tekst));
  return Buffer.from(buf).toString('hex');
}

// Datum in Nederland (YYYY-MM-DD), zelfde als scripts/push_morgen.mjs logt.
function nlDatum(d) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam' }).format(d);
}

function geldigEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > 1000) return false;
  let u;
  try { u = new URL(endpoint); } catch (e) { return false; }
  return u.protocol === 'https:' && DIENSTEN.some((re) => re.test(u.hostname));
}

function geldigeSleutel(s, min, max) {
  return typeof s === 'string' && s.length >= min && s.length <= max && /^[A-Za-z0-9_-]+={0,2}$/.test(s);
}

export default async function handler(req, res) {
  if (!process.env.KV_REST_API_URL || !process.env.KV_REST_API_TOKEN) {
    res.status(503).json({ error: 'opslag niet ingesteld' });
    return;
  }

  if (req.method === 'GET') {
    const url = new URL(req.url, 'http://x');
    const token = url.searchParams.get('token') || (req.headers.authorization || '').replace(/^Bearer /, '');
    if (!process.env.HA_STATS_TOKEN || token !== process.env.HA_STATS_TOKEN) {
      res.status(401).json({ error: 'niet geautoriseerd' });
      return;
    }
    const dagen = [];
    for (let i = 0; i < 14; i++) dagen.push(nlDatum(new Date(Date.now() - i * 86400000)));
    const uit = await redis([
      ['HLEN', HASH],
      ...dagen.map((d) => ['HGETALL', `push:log:${d}`]),
    ]);
    const perDag = {};
    dagen.forEach((d, i) => {
      const vlak = uit[i + 1].result || [];
      const o = {};
      for (let j = 0; j < vlak.length; j += 2) o[vlak[j]] = Number(vlak[j + 1]);
      if (Object.keys(o).length) perDag[d] = o;
    });
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ abonnees: uit[0].result, per_dag: perDag });
    return;
  }

  if (req.method !== 'POST') {
    res.status(405).end();
    return;
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = null; }
  }
  if (!body || typeof body !== 'object') {
    res.status(400).end();
    return;
  }

  const dag = nlDatum(new Date());

  try {
    if (body.actie === 'uit') {
      if (!geldigEndpoint(body.endpoint)) {
        res.status(400).end();
        return;
      }
      const id = await sha256(body.endpoint);
      await redis([
        ['HDEL', HASH, id],
        ['HINCRBY', `push:log:${dag}`, 'uit', 1],
        ['EXPIRE', `push:log:${dag}`, 60 * 60 * 24 * 400],
      ]);
      res.status(204).end();
      return;
    }

    if (body.actie === 'aan') {
      const a = body.abonnement || {};
      const keys = a.keys || {};
      if (!geldigEndpoint(a.endpoint) || !geldigeSleutel(keys.p256dh, 80, 100) || !geldigeSleutel(keys.auth, 16, 30)) {
        res.status(400).end();
        return;
      }

      // Limiet per IP per uur. Het IP-adres zelf wordt niet bewaard, alleen een
      // hash met de datum en het uur erin, die na een uur verloopt.
      const ip = String(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || '').split(',')[0].trim();
      const uur = new Date().toISOString().slice(0, 13);
      const ipSleutel = `push:ip:${(await sha256(`${process.env.HA_SALT || ''}|${uur}|${ip}`)).slice(0, 32)}`;
      const [teller] = await redis([['INCR', ipSleutel], ['EXPIRE', ipSleutel, 3600]]);
      if (teller.result > MAX_PER_UUR) {
        res.status(429).end();
        return;
      }

      const id = await sha256(a.endpoint);
      const waarde = JSON.stringify({ endpoint: a.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, sinds: dag });
      await redis([
        ['HSET', HASH, id, waarde],
        ['HINCRBY', `push:log:${dag}`, 'aan', 1],
        ['EXPIRE', `push:log:${dag}`, 60 * 60 * 24 * 400],
      ]);
      res.status(204).end();
      return;
    }
  } catch (e) {
    res.status(502).json({ error: 'opslag onbereikbaar' });
    return;
  }

  res.status(400).end();
}
