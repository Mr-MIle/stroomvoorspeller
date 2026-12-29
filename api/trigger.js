// Start een GitHub-workflow vanuit Vercel Schedules (sinds 19 dec 2026; van 18 dec
// tot dan via Vercel Cron Jobs, daarvoor via Pipedream).
//
// GET /api/trigger?workflow=check-prices   (alle namen: zie WORKFLOWS hieronder)
//
// Alleen de Vercel-scheduler mag dit aanroepen: die stuurt zelf
// "Authorization: Bearer <CRON_SECRET>" mee. Zonder die header: 401.
//
// Env-variabelen in Vercel:
//   CRON_SECRET          willekeurige lange string (Vercel stuurt hem mee)
//   GH_DISPATCH_TOKEN    fine-grained token, alleen deze repo, alleen
//                        "Actions: Read and write"
//
// De tijden staan in vercel.json onder "schedules": Nederlandse tijd waar "timezone" staat,
// anders UTC. Bij elke regel staat "requestMethod": "GET", want zonder dat veld stuurt
// Vercel een POST. Op het Pro-plan valt een run binnen 1 minuut na het opgegeven tijdstip.
// Vercel probeert een mislukte start niet opnieuw. Daarom houden de belangrijkste workflows
// (prijzen, voorspelling, dagwissel, veiling, live-controle) een GitHub-cron als reserve.
// Verloopt GH_DISPATCH_TOKEN, dan ziet de live-controle van GitHub dat data oud wordt.

const REPO = 'Mr-MIle/stroomvoorspeller';
const WORKFLOWS = {
  'rollover-ha': 'rollover-ha.yml',
  'update-arbitrage': 'update-arbitrage.yml',
  'teller-aanbieders': 'teller-aanbieders.yml',
  'live-controle': 'live-controle.yml',
  'update-forecast': 'update-forecast.yml',
  'preauction-forecast': 'preauction-forecast.yml',
  'check-prices': 'check-prices.yml',
  'update-prices': 'update-prices.yml',
  'alert-tweet': 'alert-tweet.yml',
  'update-europa': 'update-europa.yml',
  'refit-model-v5': 'refit-model-v5.yml',
  'compute-bias': 'compute-bias.yml',
  'weekly-tweet': 'weekly-tweet.yml',
  'feitencontrole': 'feitencontrole.yml',
};

export default async function handler(req, res) {
  const geheim = process.env.CRON_SECRET;
  if (!geheim || req.headers.authorization !== `Bearer ${geheim}`) {
    return res.status(401).json({ fout: 'niet toegestaan' });
  }

  const bestand = WORKFLOWS[req.query.workflow];
  if (!bestand) {
    return res.status(400).json({ fout: 'onbekende workflow' });
  }

  const token = process.env.GH_DISPATCH_TOKEN;
  if (!token) {
    return res.status(500).json({ fout: 'GH_DISPATCH_TOKEN ontbreekt' });
  }

  const r = await fetch(
    `https://api.github.com/repos/${REPO}/actions/workflows/${bestand}/dispatches`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'stroomvoorspeller-cron',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ref: 'main' }),
    },
  );

  // GitHub geeft 204 bij succes. Een fout laten we als 502 terugkomen, zodat hij
  // in de Vercel-logs (Schedules) als mislukt zichtbaar is.
  if (r.status !== 204) {
    const tekst = (await r.text()).slice(0, 300);
    console.error(`dispatch ${bestand}: ${r.status} ${tekst}`);
    return res.status(502).json({ fout: `github ${r.status}` });
  }

  console.log(`dispatch ${bestand}: gestart`);
  return res.status(200).json({ gestart: bestand });
}
