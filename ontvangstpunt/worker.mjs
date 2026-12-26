// Ontvangstpunt voor /batterij-besparing (Cloudflare Worker met een D1-database).
// Bewaart meterstanden per koppeling en geeft ze terug aan wie de geheime sleutel heeft.
// De eigen cijfers rekent de pagina zelf uit (public/batterij-besparing-model.js). Alleen voor wie zijn
// dagcijfers deelt, rekent delen.mjs hier met hetzelfde model.
// Ontwerp: één sleutel, geen account. Van de sleutel bewaren we alleen de SHA-256.

import { GROOTTES, NODIG, STANDEN, bouw, werkBij } from "./delen.mjs";

const DAG = 86400;
export const BEWAAR_DAGEN = 396;        // 13 maanden
export const STIL_DAGEN = 92;           // 3 maanden niets ontvangen: alles van die sleutel weg
export const ONGEBRUIKT_DAGEN = 14;     // aangemaakt maar nooit gebruikt
export const MAX_KOPPELINGEN = 400;
const MAX_BYTES = 64 * 1024, MAX_REGELS = 1000, MAX_SPREIDING = 45;

const SITES = ["https://stroomvoorspeller.nl"];

function cors(req, env) {
  const o = req.headers.get("Origin");
  const mag = o && (SITES.includes(o) || (env.LOKAAL === "1" && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o)));
  return mag ? {
    "Access-Control-Allow-Origin": o, "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, POST, DELETE", "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
  } : { "Vary": "Origin" };
}
class Fout extends Error { constructor(status, code) { super(code); this.status = status; } }

export async function sleutelId(sleutel) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sleutel));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function idUit(req) {
  const m = /^Bearer (sv1_[A-Za-z0-9_-]{43})$/i.exec(req.headers.get("Authorization") || "");
  if (!m) throw new Fout(401, "sleutel_ontbreekt");
  return sleutelId(m[1]);
}
async function rem(limiet, key) {
  if (limiet && !(await limiet.limit({ key })).success) throw new Fout(429, "te_vaak");
}

// Opslag per dag: {b:[tijd, 4 standen in Wh], r:[[seconden erbij, 4x Wh erbij, lading], ...]}.
// Verschillen in plaats van volle standen: scheelt meer dan de helft aan ruimte.
export function codeer(regels) {
  const b = regels[0].slice(0, 5);
  let vorige = b;
  const r = regels.map((x) => {
    const y = [0, 1, 2, 3, 4].map((i) => x[i] - vorige[i]);
    vorige = x;
    if (x[5] != null) y.push(x[5]);
    return y;
  });
  return JSON.stringify({ b, r });
}
export function decodeer(tekst) {
  const { b, r } = JSON.parse(tekst);
  let s = b;
  return r.map((d) => { s = [0, 1, 2, 3, 4].map((i) => s[i] + d[i]); return [...s, d[5] ?? null]; });
}

export function keur(body, nu) {
  if (!body || body.v !== 1 || !Array.isArray(body.standen)) throw new Fout(400, "onbekend_formaat");
  const n = body.standen.length;
  if (!n) throw new Fout(400, "geen_standen");
  if (n > MAX_REGELS) throw new Fout(413, "te_veel_regels");
  let van = Infinity, tot = -Infinity;
  const uit = body.standen.map((x) => {
    if (!Array.isArray(x) || x.length < 5 || x.length > 6) throw new Fout(400, "regel_onjuist");
    const t = x[0], soc = x[5] ?? null;
    if (!Number.isInteger(t)) throw new Fout(400, "tijd_onjuist");
    if (t > nu + 300) throw new Fout(400, "tijd_in_toekomst");
    if (t < nu - BEWAAR_DAGEN * DAG) throw new Fout(400, "tijd_te_oud");
    for (let i = 1; i < 5; i++) if (typeof x[i] !== "number" || !(x[i] >= 0 && x[i] < 1e8)) throw new Fout(400, "stand_onjuist");
    if (soc !== null && !(typeof soc === "number" && soc >= 0 && soc <= 100)) throw new Fout(400, "lading_onjuist");
    van = Math.min(van, t); tot = Math.max(tot, t);
    return [t, ...x.slice(1, 5).map((v) => Math.round(v * 1000)), soc === null ? null : Math.round(soc)];
  });
  if (tot - van > MAX_SPREIDING * DAG) throw new Fout(400, "te_lange_periode");
  return uit;
}

async function lees(req) {
  if (+(req.headers.get("Content-Length") || 0) > MAX_BYTES) throw new Fout(413, "te_groot");
  const tekst = await req.text();
  if (tekst.length > MAX_BYTES) throw new Fout(413, "te_groot");
  try { return JSON.parse(tekst); } catch { throw new Fout(400, "geen_json"); }
}
async function bestaat(env, id) {
  const r = await env.DB.prepare("SELECT gemaakt, laatst FROM sleutels WHERE id = ?").bind(id).first();
  if (!r) throw new Fout(401, "sleutel_onbekend");
  return r;
}

async function nieuweSleutel(req, env, nu) {
  await rem(env.LIMIET_NIEUW, req.headers.get("CF-Connecting-IP") || "onbekend");
  const id = await idUit(req);
  if (await env.DB.prepare("SELECT 1 AS x FROM sleutels WHERE id = ?").bind(id).first()) return { ok: true };
  const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM sleutels").first();
  if (n >= MAX_KOPPELINGEN) throw new Fout(503, "vol");
  await env.DB.prepare("INSERT OR IGNORE INTO sleutels (id, gemaakt) VALUES (?, ?)").bind(id, nu).run();
  return { ok: true };
}

async function standenErbij(req, env, nu) {
  const id = await idUit(req);
  await rem(env.LIMIET_SLEUTEL, id);
  await bestaat(env, id);
  const body = await lees(req), nieuw = keur(body, nu);
  const via = /^(ha|homey)\b/.exec(typeof body.bron === "string" ? body.bron : "")?.[1] ?? "anders";
  const perDag = new Map();
  for (const x of nieuw) {
    const d = Math.floor(x[0] / DAG);
    if (!perDag.has(d)) perDag.set(d, new Map());
    perDag.get(d).set(x[0], x);
  }
  const dagen = [...perDag.keys()];
  const { results } = await env.DB.prepare("SELECT dag, data FROM dagen WHERE id = ? AND dag BETWEEN ? AND ?")
    .bind(id, Math.min(...dagen), Math.max(...dagen)).all();
  for (const o of results) {
    const m = perDag.get(o.dag);
    if (m) for (const x of decodeer(o.data)) if (!m.has(x[0])) m.set(x[0], x);
  }
  const zet = env.DB.prepare("INSERT INTO dagen (id, dag, data) VALUES (?, ?, ?) ON CONFLICT (id, dag) DO UPDATE SET data = excluded.data");
  const opdrachten = dagen.map((d) => {
    const regels = [...perDag.get(d).values()].sort((a, b) => a[0] - b[0]);
    if (regels.length > 400) throw new Fout(413, "te_veel_regels_per_dag");
    return zet.bind(id, d, codeer(regels));
  });
  opdrachten.push(env.DB.prepare("UPDATE sleutels SET laatst = ?, via = ? WHERE id = ?").bind(nu, via, id));
  await env.DB.batch(opdrachten);
  return { ok: true, ontvangen: nieuw.length };
}

async function geefStanden(req, env, nu) {
  const id = await idUit(req);
  await rem(env.LIMIET_SLEUTEL, id);
  const s = await bestaat(env, id);
  const q = new URL(req.url).searchParams;
  const deel = await env.DB.prepare("SELECT kwh, zon, stand FROM delen WHERE id = ?").bind(id).first();
  const van = Number(q.get("van") || nu - BEWAAR_DAGEN * DAG), tot = Number(q.get("tot") || nu);
  if (!Number.isFinite(van) || !Number.isFinite(tot)) throw new Fout(400, "periode_onjuist");
  const { results } = await env.DB.prepare("SELECT data FROM dagen WHERE id = ? AND dag BETWEEN ? AND ? ORDER BY dag")
    .bind(id, Math.floor(van / DAG), Math.floor(tot / DAG)).all();
  // De dagen gaan ongewijzigd door: uitpakken kost rekentijd en kan net zo goed in de browser.
  return `{"laatst":${s.laatst ?? null},"delen":${JSON.stringify(deel ? { kwh: deel.kwh, zon: !!deel.zon, stand: deel.stand ?? null } : null)},"dagen":[${results.map((r) => r.data).join(",")}]}`;
}

async function deelAan(req, env, nu) {
  const id = await idUit(req);
  await rem(env.LIMIET_SLEUTEL, id);
  await bestaat(env, id);
  const b = await lees(req);
  if (!b || b.v !== 1 || !GROOTTES.includes(b.kwh) || typeof b.zon !== "boolean" || !(b.stand == null || STANDEN.includes(b.stand))) throw new Fout(400, "onbekend_formaat");
  // Een andere grootte: opnieuw rekenen, want de grenzen voor een geloofwaardige dag hangen ervan af. Anders blijven de dagen staan.
  await env.DB.prepare(`INSERT INTO delen (id, sinds, kwh, zon, stand) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET zon = excluded.zon, stand = excluded.stand,
    tot = CASE WHEN kwh = excluded.kwh THEN tot END, data = CASE WHEN kwh = excluded.kwh THEN data ELSE '{}' END, kwh = excluded.kwh`)
    .bind(id, nu, b.kwh, b.zon ? 1 : 0, b.stand ?? null).run();
  await bouw(env, nu);
  return { ok: true };
}
async function deelUit(req, env, nu) {
  const id = await idUit(req);
  await rem(env.LIMIET_SLEUTEL, id);
  await env.DB.prepare("DELETE FROM delen WHERE id = ?").bind(id).run();
  await bouw(env, nu);
  return { ok: true };
}

async function wisAlles(req, env, nu) {
  const id = await idUit(req);
  await rem(env.LIMIET_SLEUTEL, id);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM dagen WHERE id = ?").bind(id),
    env.DB.prepare("DELETE FROM delen WHERE id = ?").bind(id),
    env.DB.prepare("DELETE FROM sleutels WHERE id = ?").bind(id),
  ]);
  await bouw(env, nu);
  return { ok: true };
}

// Alleen aantallen, voor de tegel op de statistiekpagina. Gekoppeld = er kwam minstens één keer een stand binnen.
async function tel(env, nu) {
  const r = await env.DB.prepare(`SELECT COUNT(laatst) AS gekoppeld, COALESCE(SUM(via = 'ha'), 0) AS ha, COALESCE(SUM(via = 'homey'), 0) AS homey,
    COALESCE(SUM(via = 'anders'), 0) AS anders, COALESCE(SUM(laatst IS NOT NULL AND gemaakt > ?), 0) AS nieuw7, COUNT(*) - COUNT(laatst) AS wacht,
    (SELECT COUNT(*) FROM delen) AS delen FROM sleutels`).bind(nu - 7 * DAG).first();
  return { v: 1, ...r };
}

export async function ruimOp(env, nu) {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM dagen WHERE dag < ?").bind(Math.floor(nu / DAG) - BEWAAR_DAGEN),
    env.DB.prepare("DELETE FROM sleutels WHERE COALESCE(laatst, gemaakt - ?) < ?").bind((STIL_DAGEN - ONGEBRUIKT_DAGEN) * DAG, nu - STIL_DAGEN * DAG),
    env.DB.prepare("DELETE FROM dagen WHERE id NOT IN (SELECT id FROM sleutels)"),
    env.DB.prepare("DELETE FROM delen WHERE id NOT IN (SELECT id FROM sleutels)"),
    env.DB.prepare("DELETE FROM prijsdagen WHERE datum < ?").bind(new Date((nu - 60 * DAG) * 1000).toISOString().slice(0, 10)),
  ]);
}

export default {
  async fetch(req, env) {
    const kop = { ...cors(req, env), "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
    const nu = Math.floor(Date.now() / 1000);
    try {
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: kop });
      const wat = req.method + " " + new URL(req.url).pathname;
      let uit;
      if (wat === "POST /v1/sleutel") uit = await nieuweSleutel(req, env, nu);
      else if (wat === "GET /v1/sleutel") uit = { ok: true, laatst: (await bestaat(env, await idUit(req))).laatst };
      else if (wat === "POST /v1/standen") uit = await standenErbij(req, env, nu);
      else if (wat === "GET /v1/standen") uit = await geefStanden(req, env, nu);
      else if (wat === "DELETE /v1/alles") uit = await wisAlles(req, env, nu);
      else if (wat === "POST /v1/delen") uit = await deelAan(req, env, nu);
      else if (wat === "DELETE /v1/delen") uit = await deelUit(req, env, nu);
      else if (wat === "GET /v1/aantal") uit = await tel(env, nu);
      else if (wat === "GET /v1/overzicht") {
        // Openbaar en voor iedereen gelijk, dus de browser mag het een uur bewaren.
        uit = (await env.DB.prepare("SELECT json FROM overzicht WHERE id = 1").first())?.json ?? { v: 1, n: 0, nodig: NODIG };
        kop["Cache-Control"] = "public, max-age=3600";
      }
      else throw new Fout(404, "onbekend_adres");
      return new Response(typeof uit === "string" ? uit : JSON.stringify(uit), { headers: kop });
    } catch (e) {
      const bekend = e instanceof Fout;
      if (!bekend) console.error("fout:", e && e.message);   // nooit sleutels of standen loggen
      return new Response(JSON.stringify({ ok: false, fout: bekend ? e.message : "storing" }), { status: bekend ? e.status : 500, headers: kop });
    }
  },
  async scheduled(event, env) {
    const nu = Math.floor(Date.now() / 1000);
    if (event.cron === "23 2 * * *") await ruimOp(env, nu); else await werkBij(env, nu, decodeer);
  },
};
