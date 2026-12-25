// Vergelijkt de bedragen en regels uit data/feiten.json met de teksten op de site.
// Gebruik: node scripts/feitencontrole.mjs [datum]   bijvoorbeeld 2027-01-02, om vooruit te kijken.
// Draait bij elke push (tests/feiten.test.js) en elke maand (.github/workflows/feitencontrole.yml).
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUB = path.join(ROOT, "public");

// Tekst zoals een bezoeker hem leest: 1 regel per alinea, kop of tabelrij. Tekst in de gestructureerde
// data (antwoorden voor Google) telt mee, want daar blijven oude bedragen makkelijk staan.
export function alineas(html) {
  const ld = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].flatMap((m) => {
    const uit = [], loop = (x) => { if (typeof x === "string") uit.push(x); else if (x && typeof x === "object") Object.values(x).forEach(loop); };
    try { loop(JSON.parse(m[1])); } catch { /* tests/site.test.js meldt dit */ }
    return uit.filter((t) => / /.test(t));
  });
  const meta = [...html.matchAll(/<meta (?:name|property)="(?:og:|twitter:)?description"\s+content="([^"]*)"/g)].map((m) => m[1]);
  const kaal = html.replace(/<!--[\s\S]*?-->|<(script|style|svg)\b[\s\S]*?<\/\1>/g, " ")
    // Een jaartal in de kop van een tabel geldt voor elke rij: zet het achter de rij.
    .replace(/<table[\s\S]*?<\/table>/g, (tb) => { const j = [...new Set((tb.match(/<th[\s\S]*?<\/th>|<caption[\s\S]*?<\/caption>/g) || []).join(" ").match(/\b20[12]\d\b/g) || [])]; return j.length ? tb.replace(/<\/tr>/g, ` {${j.join(" ")}}</tr>`) : tb; })
    .replace(/\s+/g, " ").replace(/<\/t[dh]>/g, " | ").replace(/<(?:\/(?:p|li|h\d|tr|div|summary|details|figcaption|dd|dt|section)|br\s*\/?)>/g, "\n").replace(/<[^>]+>/g, "");
  return [...kaal.split("\n"), ...ld, ...meta].map((t) => t
    .replace(/&nbsp;|&thinsp;|\u00a0|\u202f/g, " ").replace(/&euro;/g, "€").replace(/&amp;/g, "&").replace(/&minus;/g, "−").replace(/&[a-z]+;/g, " ")
    .replace(/\s+/g, " ").trim()).filter(Boolean);
}
const bestanden = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? (/^(historisch|uit|beheer|embed|data|over)$/.test(e.name) ? [] : bestanden(path.join(d, e.name))) : e.name.endsWith(".html") ? [path.join(d, e.name)] : []);
export const leesTeksten = () => Object.fromEntries(bestanden(PUB).map((f) => [path.relative(PUB, f).replace(/\\/g, "/"), alineas(fs.readFileSync(f, "utf8"))]));
const json = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, f), "utf8"));

export function controleer({ datum, teksten, feiten = json("data/feiten.json"), records = json("public/data/records.json"), config = json("public/data/config.json") }) {
  const mis = [], jaar = +datum.slice(0, 4), kort = (t, i = 0) => t.slice(Math.max(0, i - 50), i + 90).trim();
  const alles = (fn, alleen) => { for (const [f, ts] of Object.entries(teksten)) if (!alleen || alleen.includes(f)) for (const t of ts) fn(f, t); };

  for (const b of feiten.bedragen) {
    const re = new RegExp(b.zoek, "i"), j = b.van.slice(0, 4);
    if (b.config) { // staat het bedrag in de lijst gelijk aan dat waarmee de site rekent?
      const t = +config.taxes.year === +b.config ? config.taxes : config.taxes.per_jaar?.[b.config];
      const ct = t && (t.energiebelasting_per_kwh * 100).toFixed(2).replace(".", ",");
      if (ct && !re.test(ct + " ct")) mis.push({ soort: "bedrag", wat: `${b.id}: config.json rekent met ${ct} ct`, waar: "data/feiten.json" });
    }
    if (datum <= b.tot) continue;
    // "van 72,68 naar 74,57 cent" is een vergelijking: staat het bedrag van een ander jaar erbij, dan is het goed.
    const ander = feiten.bedragen.filter((x) => x !== b && x.id.replace(/-\d{4}$/, "") === b.id.replace(/-\d{4}$/, "")).map((x) => new RegExp(x.zoek, "i"));
    alles((f, t) => { const m = re.exec(t); if (m && !/\b20[12]\d\b/.test(t) && !ander.some((a) => a.test(t))) mis.push({ soort: "verlopen", wat: `${b.wat}: geldt niet meer, noem ${j} erbij of zet het nieuwe bedrag neer`, waar: f, tekst: kort(t, m.index) }); });
  }
  const neg = Object.fromEntries(records.negatieve_uren_per_jaar.map((r) => [r.jaar, r.negatieve_uren]));
  const data = { "hoogste-uur": records.hoogste_uurprijs, "laagste-uur": records.laagste_uurprijs };
  for (const c of feiten.cijfers) {
    const re = new RegExp(c.zoek, "gi");
    if (c.soort === "negatief-per-jaar") {
      const goed = new Set(Object.values(neg));
      alles((f, t) => { if (new RegExp(c.alinea, "i").test(t)) for (const m of t.matchAll(re)) { const n = +m[1]; if (n >= c.getallen[0] && n <= c.getallen[1] && n % 100 && !goed.has(n)) mis.push({ soort: "cijfer", wat: `${n} negatieve uren klopt met geen enkel jaar in records.json`, waar: f, tekst: kort(t, m.index) }); } });
    } else if (c.soort === "negatief-tabel") {
      alles((f, t) => { for (const m of t.matchAll(re)) if (+m[1] < jaar && +m[2] !== neg[m[1]]) mis.push({ soort: "cijfer", wat: `negatieve uren ${m[1]}: ${m[2]} in de tekst, ${neg[m[1]]} in records.json`, waar: f, tekst: kort(t) }); }, c.bestanden);
    } else {
      const r = data[c.soort];
      if (Math.abs(r.eur_mwh - c.verwacht_eur_mwh) > 0.01) {
        const waar = new Set(); alles((f, t) => { if (new RegExp(c.zoek, "i").test(t) && /record|ooit|duurste|laagste/i.test(t)) waar.add(f); });
        mis.push({ soort: "cijfer", wat: `${c.wat} is nu ${r.eur_mwh} EUR/MWh op ${r.tijd.slice(0, 10)}, de teksten noemen ${c.dag}`, waar: [...waar].join(", ") || "data/feiten.json" });
      }
    }
  }
  for (const r of feiten.fout) alles((f, t) => { const m = new RegExp(r.fout, "i").exec(t); if (m) mis.push({ soort: "fout", wat: r.goed, waar: f, tekst: kort(t, m.index) }); });
  const open = feiten.nakijken.filter((n) => n.op <= datum).map((n) => ({ soort: "nakijken", wat: `${n.wat} (${n.bron})`, waar: n.artikelen.join(", ") }));
  return { mis, open };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const datum = process.argv[2] || new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Amsterdam" }).format(new Date());
  const { mis, open } = controleer({ datum, teksten: leesTeksten() });
  for (const x of [...mis, ...open]) {
    console.log(`- [${x.soort}] ${x.wat}\n    ${x.waar}${x.tekst ? `: "…${x.tekst}…"` : ""}`);
    if (process.env.GITHUB_ACTIONS) console.log(`::error::[${x.soort}] ${x.wat} | ${x.waar}`);
  }
  console.log(`${mis.length} tekst(en) aanpassen, ${open.length} bron(nen) opnieuw openen (peildatum ${datum}).`);
  process.exitCode = mis.length || open.length ? 1 : 0;
}
