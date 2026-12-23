// push_morgen.mjs — stuurt de pushmelding "prijzen van morgen" (backlog #101 stap 2).
//
// Gebruik:
//   node scripts/push_morgen.mjs --dry-run     # alleen de tekst tonen, niets versturen
//   node scripts/push_morgen.mjs               # versturen (workflow push-morgen.yml)
//   node scripts/push_morgen.mjs --force       # opnieuw versturen, ook als het al gebeurd is
//   node scripts/push_morgen.mjs --test        # testmelding met de prijzen van vandaag; raakt push_state.json niet
//
// Omgeving: KV_REST_API_URL, KV_REST_API_TOKEN (Upstash, dezelfde als op Vercel),
// VAPID_PRIVATE_KEY (GitHub-secret). De publieke sleutel staat hieronder en in public/push.js.
//
// Abonnementen staan in Redis-hash "push:abo" (zie api/push.js). Een pushdienst die
// 404 of 410 antwoordt, kent het abonnement niet meer; dat wordt dan verwijderd.
// public/data/push_state.json onthoudt voor welke datum al verstuurd is.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRICES = path.join(ROOT, 'public/data/prices.json');
const CONFIG = path.join(ROOT, 'public/data/config.json');
const STATE = path.join(ROOT, 'public/data/push_state.json');

const VAPID_PUBLIC = 'BOBbg36ncOF8rusHq16UqUaecLj4fQbmOFBwx2oXOg0dWbvF4DSpApZ6RlB90nYc6pXZZSDrI_jxZvWm1_od_tM';
const VAPID_SUBJECT = 'https://stroomvoorspeller.nl/privacy';

const DAGEN = ['zo', 'ma', 'di', 'wo', 'do', 'vr', 'za'];
const MAANDEN = ['jan', 'feb', 'mrt', 'apr', 'mei', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'];

const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const FORCE = args.has('--force');
const TEST = args.has('--test');

function lees(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }
function ct(x) { return x.toFixed(1).replace('.', ','); }

// Datum in Nederland, als YYYY-MM-DD.
function nlDatum(d) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam' }).format(d);
}

export function bouwBericht(prijzen, config, nu = new Date(), dagenVooruit = 1) {
  const morgen = nlDatum(new Date(nu.getTime() + dagenVooruit * 86400000));
  const venster = prijzen.filter((p) => p.time.slice(0, 10) === morgen);
  if (venster.length < 20) return null;

  // Zelfde rekenwijze als daily_post.py: gemiddelde aanbieder, all-in incl. btw.
  const s = (config.suppliers || []).find((x) => x.id === 'average') || config.suppliers[0];
  const opslag = Number(s.markup_per_kwh || 0);
  // Tarief van het jaar waarin morgen valt (op 31 december is dat al het nieuwe jaar).
  const jaar = morgen.slice(0, 4);
  const eb = Number((String(config.taxes?.year) === jaar ? null : config.taxes?.per_jaar?.[jaar]?.energiebelasting_per_kwh)
    ?? config.taxes?.energiebelasting_per_kwh ?? 0);
  const btw = Number(config.taxes?.btw_factor || 1);
  const rijen = venster.map((p) => ({
    uur: Number(p.time.slice(11, 13)),
    epex: Number(p.price),
    ct: ((Number(p.price) / 1000) + opslag + eb) * btw * 100,
  }));
  const gem = rijen.reduce((a, r) => a + r.ct, 0) / rijen.length;
  const goedkoop = rijen.reduce((a, r) => (r.ct < a.ct ? r : a));
  const duur = rijen.reduce((a, r) => (r.ct > a.ct ? r : a));
  const onderNul = rijen.filter((r) => r.epex < 0).length;

  const [j, m, d] = morgen.split('-').map(Number);
  const dag = new Date(Date.UTC(j, m - 1, d));
  const datum = `${DAGEN[dag.getUTCDay()]} ${d} ${MAANDEN[m - 1]}`;
  const hh = (u) => `${String(u).padStart(2, '0')}:00`;

  let body = `Goedkoopst ${hh(goedkoop.uur)}: ${ct(goedkoop.ct)} ct. Duurst ${hh(duur.uur)}: ${ct(duur.ct)} ct.`;
  if (onderNul === 1) body += ' 1 uur onder nul op de beurs.';
  else if (onderNul > 1) body += ` ${onderNul} uur onder nul op de beurs.`;

  return {
    datum: morgen,
    bericht: {
      title: `Stroom ${dagenVooruit === 0 ? 'vandaag' : 'morgen'} (${datum}): gemiddeld ${ct(gem)} ct`,
      body,
      url: '/morgen?bron=push',
      tag: `morgen-${morgen}`,
    },
  };
}

async function redis(cmds) {
  const r = await fetch(`${process.env.KV_REST_API_URL}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.KV_REST_API_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmds),
  });
  if (!r.ok) throw new Error(`redis ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

async function main() {
  const uit = bouwBericht(lees(PRICES).prices || [], lees(CONFIG), new Date(), TEST ? 0 : 1);
  if (uit && TEST) { uit.bericht.title = 'Test: ' + uit.bericht.title; uit.bericht.tag = 'test'; }
  if (!uit) {
    console.log('SKIP: prijzen van morgen nog niet compleet in prices.json.');
    return;
  }
  console.log(`Bericht voor ${uit.datum}:\n  ${uit.bericht.title}\n  ${uit.bericht.body}`);
  if (DRY) return;

  const state = fs.existsSync(STATE) ? lees(STATE) : {};
  if (!TEST && !FORCE && state.laatst_verstuurd === uit.datum) {
    console.log(`SKIP: al verstuurd voor ${uit.datum} (push_state.json).`);
    return;
  }

  for (const k of ['KV_REST_API_URL', 'KV_REST_API_TOKEN', 'VAPID_PRIVATE_KEY']) {
    if (!process.env[k]) throw new Error(`${k} ontbreekt`);
  }

  const { default: webpush } = await import('web-push');
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, process.env.VAPID_PRIVATE_KEY);

  const [{ result: vlak }] = await redis([['HGETALL', 'push:abo']]);
  const abos = [];
  for (let i = 0; i < (vlak || []).length; i += 2) {
    try { abos.push({ id: vlak[i], ...JSON.parse(vlak[i + 1]) }); } catch (e) { /* kapot item overslaan */ }
  }
  console.log(`${abos.length} abonnementen.`);

  const payload = JSON.stringify(uit.bericht);
  let ok = 0; let fout = 0; const weg = [];
  // Kleine porties tegelijk; de pushdiensten zijn snel, maar we hoeven niet te jagen.
  for (let i = 0; i < abos.length; i += 20) {
    await Promise.all(abos.slice(i, i + 20).map(async (a) => {
      try {
        await webpush.sendNotification({ endpoint: a.endpoint, keys: a.keys }, payload, {
          TTL: 6 * 3600, // na 6 uur is "morgen" bijna vandaag; dan niet meer afleveren
          urgency: 'normal',
          topic: 'morgen',
        });
        ok++;
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) weg.push(a.id);
        else { fout++; console.log(`fout bij ${new URL(a.endpoint).hostname}: ${e.statusCode || ''} ${String(e.body || e.message || '').slice(0, 120)}`); }
      }
    }));
  }

  const vandaag = nlDatum(new Date());
  const cmds = [
    ['HINCRBY', `push:log:${vandaag}`, 'verstuurd', ok],
    ['HINCRBY', `push:log:${vandaag}`, 'mislukt', fout],
    ['HINCRBY', `push:log:${vandaag}`, 'verlopen', weg.length],
    ['EXPIRE', `push:log:${vandaag}`, 60 * 60 * 24 * 400],
  ];
  if (weg.length) cmds.push(['HDEL', 'push:abo', ...weg]);
  await redis(cmds);

  // Alles mislukt (bijvoorbeeld een storing)? Dan niet als verstuurd markeren, zodat
  // een handmatige run het opnieuw kan proberen.
  if (abos.length && !ok && fout === abos.length - weg.length && fout > 0) {
    console.log(`Alles mislukt: ${fout} fouten. Niet gemarkeerd als verstuurd.`);
    process.exitCode = 1;
    return;
  }
  if (TEST) { console.log(`Test klaar: ${ok} verstuurd, ${fout} mislukt, ${weg.length} verlopen.`); return; }
  fs.writeFileSync(STATE, JSON.stringify({ laatst_verstuurd: uit.datum, verstuurd: ok, mislukt: fout, verlopen: weg.length }, null, 2) + '\n');
  console.log(`Klaar: ${ok} verstuurd, ${fout} mislukt, ${weg.length} verlopen en verwijderd.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
