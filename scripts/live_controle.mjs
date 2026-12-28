// Dagelijkse controle van de site zelf: is de data vers, klopt hij, en doen de pagina's het?
// Draait in .github/workflows/live-controle.yml. Bij een fout mislukt de run en mailt GitHub de eigenaar.
// Zelf draaien: node scripts/live_controle.mjs
import { feedFouten } from "./feedcontrole.mjs";
const SITE = process.env.SITE || "https://stroomvoorspeller.nl";
const KOP = { "user-agent": "live-controle (GitHub Actions)" };
const fout = [], nu = Date.now(), v = "?nocache=" + nu;
const nlDag = (t) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Amsterdam" }).format(new Date(t));
const klok = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Amsterdam", hour: "2-digit", minute: "2-digit" }).format(new Date(nu));
const vandaag = nlDag(nu), morgen = nlDag(Date.parse(vandaag + "T12:00:00Z") + 864e5);

// Drie pogingen, zodat een hapering of een deploy geen vals alarm geeft.
async function haal(pad) {
  let laatste;
  for (let i = 0; i < 3; i++) {
    try { const r = await fetch(SITE + pad, { headers: KOP, signal: AbortSignal.timeout(15000) }); if (r.ok) return r; laatste = "status " + r.status; }
    catch (e) { laatste = e.message; }
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error(`${pad}: ${laatste}`);
}
async function controleerFeeds() {
  const d = {};
  await Promise.all(["config", "prices", "forecast", "ha", "ha-v2", "ha-kwartier", "tarief-markt", "display-v1", "europa", "arbitrage-summary"].map(async (f) => { d[f] = await (await haal(`/data/${f}.json${v}`)).json(); }));
  return d;
}
const taken = [];
taken.push((async () => {
  let d = await controleerFeeds(), f = feedFouten(d);
  // De bestanden worden na elkaar ververst; bij een verschil een minuut later nog eens kijken.
  if (f.length) { await new Promise((r) => setTimeout(r, 60000)); d = await controleerFeeds(); f = feedFouten(d); }
  fout.push(...f);
  const oud = (naam, t, uren) => { const u = (nu - Date.parse(t)) / 36e5; if (!(u < uren)) fout.push(`${naam} is ${Math.round(u)} uur oud (hooguit ${uren})`); };
  oud("prices.json", d.prices.generated_at, 26); oud("forecast.json", d.forecast.generated_at, 14); oud("ha.json", d.ha.generated, 14);
  oud("europa.json", d.europa.generated_at, 30); oud("arbitrage-summary.json", d["arbitrage-summary"].generated_at, 50);
  const dagen = new Set(d.prices.prices.map((p) => p.time.slice(0, 10)));
  if (!dagen.has(vandaag)) fout.push(`prijzen van vandaag (${vandaag}) ontbreken`);
  if (klok >= "18:45" && !dagen.has(morgen)) fout.push(`prijzen van morgen (${morgen}) ontbreken om ${klok}`);
  if (d.ha.today.date !== vandaag || !d.ha.today.available) fout.push(`ha.json staat op ${d.ha.today.date}`);
  if (+d.config.taxes.year !== +vandaag.slice(0, 4)) fout.push(`config.json rekent nog met de belasting van ${d.config.taxes.year}`);
  const ver = (Date.parse(d.forecast.forecasts.at(-1).time) - nu) / 864e5;
  if (ver < 4) fout.push(`voorspelling loopt nog maar ${ver.toFixed(1)} dagen door`);
})());
taken.push((async () => {
  const urls = [...(await (await haal("/sitemap.xml")).text()).matchAll(/<loc>https:\/\/stroomvoorspeller\.nl([^<]*)<\/loc>/g)].map((m) => m[1] || "/");
  if (urls.length < 100) fout.push(`sitemap heeft maar ${urls.length} pagina's`);
  const kern = urls.filter((u) => !/^\/(kennisbank|historisch)\/./.test(u)), rest = urls.filter((u) => !kern.includes(u));
  const n = Math.floor(nu / 864e5), rij = kern.concat(rest.filter((_, i) => i % 7 === n % 7)); // elke week alles
  await Promise.all(Array.from({ length: 5 }, async () => {
    for (let u; (u = rij.shift()); ) {
      try { const t = await (await haal(u)).text(); if (!/<h1[\s>]/.test(t) || !t.includes("</html>")) fout.push(`${u}: pagina is niet compleet`); }
      catch (e) { fout.push(e.message); }
    }
  }));
  for (const [u, code] of [["/bestaat-niet-" + n, 404], ["/api/data-stats", 401]]) { const r = await fetch(SITE + u, { headers: KOP }); if (r.status !== code) fout.push(`${u}: status ${r.status} in plaats van ${code}`); }
})());
for (const r of await Promise.allSettled(taken)) if (r.status === "rejected") fout.push(r.reason.message);
if (fout.length) { console.log(`${fout.length} fout(en) op ${vandaag} ${klok}:`); for (const f of fout) { console.log(" - " + f); if (process.env.GITHUB_ACTIONS) console.log("::error::" + f); } process.exitCode = 1; }
else console.log(`Alles in orde (${vandaag} ${klok}).`);
