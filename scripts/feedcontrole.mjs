// Kloppen de prijsbestanden met elkaar? Gebruikt door tests/feeds.test.js (bestanden in de repo)
// en scripts/live_controle.mjs (bestanden op de site). Geeft een lijst fouten in gewone taal.
const DAG = (t) => t.slice(0, 10);
const eb = (cfg, t) => {
  const j = t.slice(0, 4), tx = cfg.taxes;
  if (String(tx.year) === j) return tx.energiebelasting_per_kwh;
  const n = (tx.per_jaar || {})[j]; if (n) return n.energiebelasting_per_kwh;
  const r = ((cfg.belasting_per_jaar || {}).jaren || {})[j]; return r ? r.eb + (r.ode || 0) : tx.energiebelasting_per_kwh;
};
const urenIn = (dag) => { // 23, 24 of 25 door zomer- en wintertijd
  const off = (h) => { const u = new Date(`${dag}T${h}:00:00Z`); return +new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Amsterdam", hour: "2-digit", hourCycle: "h23" }).format(u) - +h; };
  return 24 - (off("12") - off("00"));
};

export function feedFouten(d) {
  const fout = [], cfg = d.config, opslag = (cfg.suppliers.find((s) => s.id === "average") || {}).markup_per_kwh;
  const allin = (m, t) => (m + opslag + eb(cfg, t)) * cfg.taxes.btw_factor;
  const uur = new Map(d.prices.prices.map((p) => [Date.parse(p.time), p.price / 1000]));

  const perDag = {}; for (const p of d.prices.prices) (perDag[DAG(p.time)] ??= new Set()).add(p.time);
  for (const [dag, s] of Object.entries(perDag)) if (s.size !== urenIn(dag)) fout.push(`prices.json: ${dag} heeft ${s.size} uren in plaats van ${urenIn(dag)}`);
  const kw = {}; for (const p of d.prices.prices_15m || []) (kw[p.time.slice(0, 13) + p.time.slice(19)] ??= []).push(p.price);
  const laatste = Object.keys(perDag).sort().pop();
  for (const [k, a] of Object.entries(kw)) {
    // Komt morgen van de achtervang (EnergyZero), dan staat er per uur 1 regel met de uurprijs tot
    // ENTSO-E de kwartieren levert. Dat mag alleen op de laatste dag en als het echt de uurprijs is.
    const uurprijs = uur.get(Date.parse(k.slice(0, 13) + ":00:00" + k.slice(13)));
    if (a.length === 1 && DAG(k) === laatste && uurprijs != null && Math.abs(uurprijs - a[0] / 1000) < 1e-6) continue;
    if (a.length !== 4) fout.push(`prices.json: ${k} heeft ${a.length} kwartieren`);
  }

  const reeks = (naam, lijst, marge) => {
    let vorig = 0, n = 0;
    for (const h of lijst) {
      const t = Date.parse(h.start); if (t <= vorig) fout.push(`${naam}: tijden lopen niet op bij ${h.start}`); vorig = t;
      if (Math.abs(h.all_in - allin(h.market, h.start)) > marge && !n++) fout.push(`${naam}: all_in klopt niet op ${h.start}: ${h.all_in}, verwacht ${allin(h.market, h.start).toFixed(4)}`);
    }
  };
  const uurGelijk = (naam, lijst) => { for (const h of lijst) { const m = uur.get(Date.parse(h.start)); if (m != null && Math.abs(m - h.market) > 0.0001) { fout.push(`${naam}: marktprijs ${h.start} wijkt af van prices.json`); break; } } };
  for (const k of ["today", "tomorrow"]) {
    const x = d.ha[k]; if (!x || !x.available) continue;
    if (x.hours.length !== urenIn(x.date)) fout.push(`ha.json ${k}: ${x.hours.length} uren`);
    reeks(`ha.json ${k}`, x.hours, 0.00005); uurGelijk(`ha.json ${k}`, x.hours);
    if (x.cheapest.market !== Math.min(...x.hours.map((h) => h.market))) fout.push(`ha.json ${k}: goedkoopste uur klopt niet`);
  }
  reeks("ha-v2.json", d["ha-v2"].day_ahead, 0.0002); uurGelijk("ha-v2.json", d["ha-v2"].day_ahead);
  reeks("ha-kwartier.json", d["ha-kwartier"].quarters, 0.0002);
  const tm = d["tarief-markt"]; for (let i = 1; i < tm.length; i++) if (Date.parse(tm[i].start) !== Date.parse(tm[i - 1].end)) { fout.push(`tarief-markt.json: gat bij ${tm[i].start}`); break; }

  const ds = d["display-v1"], E5 = 1e5;
  for (const dag of ds.days) {
    const naam = `display-v1.json ${new Date(dag.t0 * 1000).toISOString()}`, datum = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Amsterdam" }).format(dag.t0 * 1000);
    if (dag.p.length * dag.step !== urenIn(datum) * 3600) fout.push(`${naam}: ${dag.p.length} prijzen`);
    if (dag.tax !== Math.round(eb(cfg, datum) * E5)) fout.push(`${naam}: energiebelasting klopt niet`);
    const n = 3600 / dag.step; // het gemiddelde van de kwartieren is de uurprijs
    for (let i = 0; i < dag.p.length; i += n) {
      const m = uur.get((dag.t0 + i * dag.step) * 1000), g = dag.p.slice(i, i + n);
      if (m == null || g.includes(null) || Math.abs(g.reduce((a, b) => a + b, 0) / n - m * E5) > 1) { fout.push(`${naam}: uur ${i / n} ontbreekt of wijkt af van prices.json`); break; }
    }
  }

  let v = 0;
  for (const f of d.forecast.forecasts) {
    const t = Date.parse(f.time); if (v && t - v !== 36e5) { fout.push(`forecast.json: gat bij ${f.time}`); break; } v = t;
    if (!Number.isFinite(f.predicted) || f.lower > f.predicted || f.upper < f.predicted) { fout.push(`forecast.json: band klopt niet bij ${f.time}`); break; }
  }
  return fout;
}
