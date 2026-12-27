// Openbaar overzicht (/batterijen-van-anderen): dagcijfers van wie daar zelf ja tegen zei.
// Elk kwartier een klein stukje werk, want het gratis pakket van Cloudflare geeft weinig rekentijd per keer.
// Er gaat nooit een sleutel, id, tijdstip binnen de dag of exacte grootte naar buiten.
import model from "../public/batterij-besparing-model.js";

const DAG = 86400, SITE = "https://stroomvoorspeller.nl";
export const GROOTTES = [3, 5, 10, 15, 20, 30];   // kWh, afgerond door de gebruiker zelf
export const STANDEN = ["leverancier", "handelen", "evenwicht", "eigen"];   // hoe de batterij is ingesteld, door de gebruiker gekozen
export const WACHT_DAGEN = 7, TOON_DAGEN = 30, MIN_DAGEN = 20, NODIG = 10;
const PER_KEER = 3;

const nlDatum = (t) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Amsterdam", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t * 1000));
const dagNr = (d) => Date.parse(d + "T00:00:00Z") / 1000 / DAG, datum = (n) => new Date(n * DAG * 1000).toISOString().slice(0, 10);
export function periode(nu) {
  const tot = dagNr(nlDatum(nu)) - WACHT_DAGEN;
  return Array.from({ length: TOON_DAGEN }, (_, i) => datum(tot - TOON_DAGEN + 1 + i));
}
const rond = (x, stap) => Math.round(x / stap) * stap;

// Prijzen en tarief per dag, eenmalig opgehaald bij de site en daarna uit de database.
async function haalPrijzen(env, dagen) {
  const maand = dagen[0].slice(0, 7), haal = async (p) => { const r = await (env.HAAL || fetch)(SITE + p); if (r.status === 404) return { prices: [] }; if (!r.ok) throw new Error("prijzen " + r.status); return r.json(); };
  const wil = new Set(dagen.filter((d) => d.startsWith(maand))), pas = (j) => j.prices.filter((p) => wil.has(p.time.slice(0, 10)));
  const config = await haal("/data/config.json"), tabel = model.prijsTabel(pas(await haal(`/data/archief15/${maand}.json`)));
  model.vulMetUurprijs(pas(await haal(`/data/archief/${maand}.json`)), tabel);
  const per = new Map([...wil].map((d) => [d, []]));
  for (const [t, p] of tabel) per.get(p[1]).push([t, p[0]]);
  const tarief = model.tarieven(config, { leverancier: "average" });
  if (!tabel.size) throw new Error("nog geen prijzen voor " + maand);
  // Deze dagen zijn minstens een week oud. Een gat blijft dus een gat: opslaan, anders halen we het elk kwartier opnieuw op.
  await env.DB.batch([...per].map(([d, p]) => env.DB.prepare("INSERT INTO prijsdagen (datum, data) VALUES (?, ?) ON CONFLICT (datum) DO UPDATE SET data = excluded.data")
    .bind(d, JSON.stringify({ p, t: tarief(+d.slice(0, 4)) }))));
}

export function dagcijfers(standen, prijsdagen, kwh) {
  const tabel = new Map(), tarief = new Map(), uit = {};
  for (const [d, x] of prijsdagen) { tarief.set(+d.slice(0, 4), x.t); for (const [t, p] of x.p) tabel.set(t, [p, d, 0]); }
  for (const d of model.bereken(standen, tabel, (j) => tarief.get(j)).dagen) {
    // Alleen hele dagen die bij een batterij van deze grootte kunnen horen.
    if (d.kwartieren < 92 || Math.abs(d.bespaard) > kwh || d.geladen > kwh * 5 || d.ontladen > kwh * 5) continue;
    uit[d.datum] = [Math.round(rond(d.bespaard * 100, 5)), rond(d.geladen, .5), rond(d.ontladen, .5)];
  }
  return uit;
}

const mid = (l) => { const a = [...l].sort((x, y) => x - y), n = a.length; return n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2; };
export function maakOverzicht(rijen, dagen) {
  const batterijen = [];
  for (const r of rijen) {
    const data = JSON.parse(r.data), d = dagen.map((x) => data[x] || null), v = d.filter(Boolean), som = (i) => v.reduce((a, x) => a + x[i], 0);
    // Te weinig dagen, een batterij die niets doet, of laden en ontladen omgewisseld: niet tonen.
    if (v.length < MIN_DAGEN || som(1) < 3 || som(2) > som(1) * 1.1 + 5) continue;
    batterijen.push({ kwh: r.kwh, zon: !!r.zon, stand: r.stand ?? null, som: Math.round(som(0) / v.length * TOON_DAGEN), d });
  }
  if (batterijen.length < NODIG) return { v: 1, n: batterijen.length, nodig: NODIG };
  batterijen.sort((a, b) => b.som - a.som);
  return {
    v: 1, n: batterijen.length, nodig: NODIG, van: dagen[0], tot: dagen[dagen.length - 1],
    mid: Math.round(mid(batterijen.map((b) => b.som))), midKwh: Math.round(mid(batterijen.map((b) => b.som / b.kwh))),
    dagen: dagen.map((_, i) => { const l = batterijen.map((b) => b.d[i]).filter(Boolean); return l.length >= NODIG / 2 ? Math.round(mid(l.map((x) => x[0]))) : null; }),
    batterijen,
  };
}
export async function bouw(env, nu) {
  const dagen = periode(nu), { results } = await env.DB.prepare("SELECT kwh, zon, stand, data FROM delen").all();
  await env.DB.prepare("INSERT INTO overzicht (id, tot, json) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET tot = excluded.tot, json = excluded.json")
    .bind(dagen[TOON_DAGEN - 1], JSON.stringify(maakOverzicht(results, dagen))).run();
}

export async function werkBij(env, nu, decodeer) {
  const dagen = periode(nu), tot = dagen[TOON_DAGEN - 1];
  const { results: delers } = await env.DB.prepare("SELECT id, kwh, tot, data FROM delen WHERE tot IS NULL OR tot < ? ORDER BY tot LIMIT ?").bind(tot, PER_KEER).all();
  if (delers.length) {
    const vroegst = delers.reduce((a, r) => (r.tot && r.tot >= dagen[0] ? (r.tot < a ? r.tot : a) : dagen[0]), tot), wil = dagen.filter((d) => d >= vroegst);
    const { results: er } = await env.DB.prepare("SELECT datum, data FROM prijsdagen WHERE datum BETWEEN ? AND ?").bind(wil[0], tot).all();
    const mis = wil.filter((d) => !er.some((e) => e.datum === d));
    if (mis.length) return haalPrijzen(env, mis);          // rekenen volgt bij de volgende beurt
    const prijzen = er.map((e) => [e.datum, JSON.parse(e.data)]);
    for (const r of delers) {
      const mijn = prijzen.filter(([d]) => !r.tot || d > r.tot), van = dagNr(mijn[0][0]) - 1;
      const { results } = await env.DB.prepare("SELECT data FROM dagen WHERE id = ? AND dag BETWEEN ? AND ? ORDER BY dag").bind(r.id, van, dagNr(tot) + 1).all();
      const data = { ...JSON.parse(r.data), ...dagcijfers(results.flatMap((x) => decodeer(x.data)), mijn, r.kwh) };
      for (const d of Object.keys(data)) if (d < dagen[0]) delete data[d];
      // Alleen bijwerken als er in de tussentijd niets veranderd is; stopte iemand, dan blijft hij weg.
      await env.DB.prepare("UPDATE delen SET tot = ?, data = ? WHERE id = ? AND kwh = ?").bind(tot, JSON.stringify(data), r.id, r.kwh).run();
    }
  }
  const o = await env.DB.prepare("SELECT tot FROM overzicht WHERE id = 1").first();
  if (delers.length || !o || o.tot !== tot) await bouw(env, nu);
}
