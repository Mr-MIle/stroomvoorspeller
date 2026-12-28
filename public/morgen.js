// morgen.js — Stroomvoorspeller.nl — dedicated pagina: stroomprijs morgen
// Laadt config.json + prices.json (+ optioneel forecast.json) en rendert alle
// morgen-specifieke secties: highlights, bar-chart, slimste momenten,
// per-aanbieder-tabel, waarom-sectie en dynamische FAQ.

(function () {
  "use strict";

  const STORAGE_KEYS = {
    mode:         "sv.viewMode",
    supplier:     "sv.supplierId",
    customMarkup: "sv.customMarkup",
    feedin:       "sv.feedinLine",
  };

  const state = {
    config:            null,
    tomorrowPrices:    [],   // {time, price} uurdata voor morgen
    tomorrowPrices15m: [],   // {time, price} kwartierdata voor morgen (PT15M)
    todayPrices:       [],   // {time, price} voor vandaag (vergelijking)
    allPrices:         [],   // alle uren in prices.json, voor het weekgemiddelde
    tomorrowForecasts: [],   // forecast-entries voor morgen (optioneel)
    hasPt15m:          false,
    chartRes:          "hourly",   // 'hourly' | 'quarter'
    showFeedin:        false,      // teruglever-lijn over de staven
    mode:              "inclusive",
    supplierId:        "average",
    customMarkup:      0.025,
    chart:             null,
    tomorrowDate:      null,
  };

  // ---- Storage ----
  function loadStored(key, fallback) {
    try { const v = localStorage.getItem(key); return v == null ? fallback : v; }
    catch (e) { return fallback; }
  }

  // ---- Leverancier ----
  function getSupplier() {
    const list = (state.config && state.config.suppliers) || [];
    return list.find(s => s.id === state.supplierId) || list[0] || { markup_per_kwh: 0.025 };
  }
  function effectiveMarkup() {
    const s = getSupplier();
    if (s.id === "custom") {
      const n = Number(state.customMarkup);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    }
    return Number(s.markup_per_kwh) || 0;
  }

  // ---- Prijsberekening ----
  // Energiebelasting (excl. btw) van het jaar waarin een uur valt. Rond 1 januari staan er
  // uren van twee belastingjaren naast elkaar. Zonder tijdstip: het actuele tarief.
  // Zelfde regel als scripts/belasting.py.
  function ebVoor(time) {
    const cfg = state.config, t = cfg.taxes, nu = t.energiebelasting_per_kwh || 0;
    const jaar = String(time || "").slice(0, 4);
    if (!jaar || Number(jaar) === Number(t.year)) return nu;
    const straks = (t.per_jaar || {})[jaar];
    if (straks) return straks.energiebelasting_per_kwh;
    const rij = ((cfg.belasting_per_jaar || {}).jaren || {})[jaar];
    return rij ? rij.eb + (rij.ode || 0) : nu;
  }
  // Deze pagina gaat over morgen: zonder tijdstip geldt het tarief van morgen.
  function ebMorgen(time) {
    return ebVoor(time || ((state.tomorrowPrices || [])[0] || {}).time);
  }
  function priceCents(eurMwh, mode, time) {
    mode = mode || state.mode;
    const epex = eurMwh / 1000;
    if (mode === "exclusive") return (epex + effectiveMarkup()) * 100;
    const t = state.config.taxes;
    // Zakelijk: met energiebelasting, zonder btw (die trekt een bedrijf af).
    if (mode === "business") return (epex + effectiveMarkup() + ebMorgen(time)) * 100;
    return (epex + effectiveMarkup() + ebMorgen(time)) * t.btw_factor * 100;
  }
  function priceCentsForSupplier(eurMwh, supplier) {
    const epex = eurMwh / 1000;
    const t = state.config.taxes;
    return (epex + (Number(supplier.markup_per_kwh) || 0) + ebMorgen()) * t.btw_factor * 100;
  }
  function priceCentsRaw(eurMwh) { return (eurMwh / 1000) * 100; }

  // ---- Teruglevering ----
  // vergoeding = kale uurprijs + opslag van je aanbieder, zonder energiebelasting
  // en zonder btw. Zonder zonnebonus, want die geldt niet voor batterijstroom.
  const cssVar = (naam, terugval) => {
    const v = getComputedStyle(document.documentElement).getPropertyValue(naam).trim();
    return v || terugval;
  };

  const FEEDIN_COLOR = () => cssVar("--c-feedin", "#a11b6b");
  function feedinInfo() {
    const s = getSupplier();
    return (s && s.teruglevering) || null;
  }
  function feedinAvailable() { return !!feedinInfo(); }
  function feedinCents(eurMwh) {
    const t = feedinInfo();
    const off = t && typeof t.opslag_per_kwh === "number" ? t.opslag_per_kwh : 0;
    return (eurMwh / 1000 + off) * 100;
  }

  // ---- Grenzen t.o.v. het gemiddelde van de afgelopen 7 dagen ----
  // Zelfde regels als weekAverage/effectiveThresholds in app.js, widget.js en
  // genereer_duiding.py: binnen 10% is rond het gemiddelde, vanaf 30% veel goedkoper of
  // duurder. Te weinig historie of een gemiddelde onder 5 ct valt terug op vaste grenzen.
  const WEEK_BANDS = { veryCheap: 0.70, cheap: 0.90, pricey: 1.10, veryPricey: 1.30 };
  let weekAvgCache = null;
  function weekAverage() {
    const all = state.allPrices || [];
    const now = Date.now();
    const key = state.supplierId + "|" + state.customMarkup + "|" + all.length + "|" + Math.floor(now / 3600000);
    if (weekAvgCache && weekAvgCache.key === key) return weekAvgCache.value;
    const from = now - 7 * 86400000;
    const cts = all
      .filter(p => { const t = new Date(p.time).getTime(); return t >= from && t < now; })
      .map(p => priceCents(p.price, "inclusive", p.time))
      .filter(Number.isFinite);
    let value = null;
    if (cts.length >= 72) {
      const avg = cts.reduce((a, b) => a + b, 0) / cts.length;
      if (avg >= 5) value = avg;
    }
    weekAvgCache = { key: key, value: value };
    return value;
  }
  function effectiveThresholds() {
    const thr = (state.config && state.config.thresholds_ct_kwh_inclusive) || {};
    const avg = weekAverage();
    if (avg == null) {
      return { relative: false, avg: null, very_cheap: thr.very_cheap ?? 14, cheap: thr.cheap ?? 22,
               pricey: thr.pricey ?? 28, very_pricey: thr.very_pricey ?? 38 };
    }
    return { relative: true, avg: avg, very_cheap: avg * WEEK_BANDS.veryCheap, cheap: avg * WEEK_BANDS.cheap,
             pricey: avg * WEEK_BANDS.pricey, very_pricey: avg * WEEK_BANDS.veryPricey };
  }
  function classifyCt(ct) {
    const eff = effectiveThresholds();
    if (ct < 0)               return "negative";
    if (ct < eff.very_cheap)  return "very_cheap";
    if (ct < eff.cheap)       return "cheap";
    if (ct > eff.very_pricey) return "very_pricey";
    if (ct > eff.pricey)      return "pricey";
    return "normal";
  }

  function classify(eurMwh, time) {
    return classifyCt(priceCents(eurMwh, "inclusive", time));
  }

  const CLASS_COLOR = {
    negative:   () => cssVar("--c-free", "#7048e8"),
    very_cheap: () => cssVar("--c-cheap-link", "#167352"),
    cheap:      () => cssVar("--c-cheap", "#1FA874"),
    normal:     () => cssVar("--c-normal", "#FFC83D"),
    pricey:     () => cssVar("--c-pricey", "#F2564A"),
    very_pricey:() => cssVar("--c-pricey-deep", "#c13628"),
  };
  const CLASS_LABEL = {
    negative:   "Negatief / gratis",
    very_cheap: "Ruim onder weekgemiddelde",
    cheap:      "Onder weekgemiddelde",
    normal:     "Rond weekgemiddelde",
    pricey:     "Boven weekgemiddelde",
    very_pricey:"Ruim boven weekgemiddelde",
  };
  // Terugval zonder weekhistorie.
  const CLASS_LABEL_VAST = {
    negative: "Negatief / gratis", very_cheap: "Uitstekend goedkoop", cheap: "Goedkoop",
    normal: "Normaal", pricey: "Duur", very_pricey: "Extreem duur",
  };
  function classLabel(c) { return (effectiveThresholds().relative ? CLASS_LABEL : CLASS_LABEL_VAST)[c] || c; }

  // ---- Format ----
  function fmtNum(v, d) {
    return Number(v).toLocaleString("nl-NL", { minimumFractionDigits: d, maximumFractionDigits: d });
  }
  function fmtCt(eurMwh, d)  { return fmtNum(priceCents(eurMwh), d == null ? 1 : d); }
  function fmtTime(iso) {
    return new Date(iso).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" });
  }
  function endTime(iso) {
    return new Date(new Date(iso).getTime() + 3_600_000)
      .toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" });
  }
  function modeLabel() {
    if (state.mode === "business") return "zakelijk, excl. btw";
    return state.mode === "exclusive" ? "excl. belasting" : "incl. belasting";
  }

  // ---- Datum ----
  function isSameLocalDay(iso, date) {
    const d = new Date(iso);
    return d.getFullYear() === date.getFullYear() &&
           d.getMonth()    === date.getMonth()    &&
           d.getDate()     === date.getDate();
  }
  function getTomorrow() {
    const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(0, 0, 0, 0); return d;
  }
  function getToday() {
    const d = new Date(); d.setHours(0, 0, 0, 0); return d;
  }

  // ---- Beste vensters ----
  function findBestMoments(prices, count, windowHours) {
    count = count || 3; windowHours = windowHours || 2;
    const candidates = [];
    for (let i = 0; i <= prices.length - windowHours; i++) {
      let sum = 0;
      for (let k = 0; k < windowHours; k++) sum += prices[i + k].price;
      candidates.push({ start: i, avg: sum / windowHours });
    }
    candidates.sort((a, b) => a.avg - b.avg);
    const chosen = [], used = new Set();
    for (const c of candidates) {
      let overlap = false;
      for (let k = 0; k < windowHours; k++) { if (used.has(c.start + k)) { overlap = true; break; } }
      if (overlap) continue;
      for (let k = 0; k < windowHours; k++) used.add(c.start + k);
      chosen.push(c);
      if (chosen.length >= count) break;
    }
    return chosen.map(c => ({
      startIso: prices[c.start].time,
      endIso:   prices[c.start + windowHours - 1].time,
      avg:      c.avg,
    }));
  }

  // ---- Teksthulp: drempels en uren in de lopende tekst ----
  // De grens voor goedkoop en duur schuift mee met het weekgemiddelde.
  // Noem in tekst daarom altijd de grens waarmee geteld is, nooit een vast getal.
  function fmtGrens(ct) { return fmtNum(ct, 1).replace(/,0$/, ""); }
  function isGoedkoop(p) { const c = classify(p.price, p.time); return c === "cheap" || c === "very_cheap"; }
  function isDuur(p)     { const c = classify(p.price, p.time); return c === "pricey" || c === "very_pricey"; }
  function goedkopeUrenTekst(n) {
    return `<strong>${n} ${n === 1 ? "goedkoop uur" : "goedkope uren"}</strong> (onder ${fmtGrens(effectiveThresholds().cheap)} ct/kWh)`;
  }
  // Niveau van de hele dag, als vergelijking met de afgelopen week.
  function dagNiveauTekst(cls) {
    if (!effectiveThresholds().relative) {
      return { very_cheap: "heel goedkoop", cheap: "goedkoop", normal: "normaal geprijsd",
               pricey: "duur", very_pricey: "heel duur" }[cls];
    }
    return { very_cheap: "veel goedkoper dan de afgelopen week", cheap: "goedkoper dan de afgelopen week",
             normal: "ongeveer even duur als de afgelopen week", pricey: "duurder dan de afgelopen week",
             very_pricey: "veel duurder dan de afgelopen week" }[cls];
  }
  // ", 9% onder het weekgemiddelde van 32,0 ct/kWh"
  function weekVergelijking(ct) {
    const avg = effectiveThresholds().avg;
    if (avg == null || ct < 0) return "";
    const pct = Math.round((ct / avg - 1) * 100);
    return pct === 0 ? `, gelijk aan het weekgemiddelde`
      : `, ${Math.abs(pct)}% ${pct > 0 ? "boven" : "onder"} het weekgemiddelde van ${fmtNum(avg, 1)} ct/kWh`;
  }
  // "12:00–15:00 en 22:00–23:00": losse blokken apart, zodat er geen betaalde uren tussen vallen.
  function blokkenTekst(uren) {
    const blokken = [];
    uren.forEach(p => {
      const t = new Date(p.time).getTime(), b = blokken[blokken.length - 1];
      if (b && t - b.eindT === 3_600_000) { b.eind = p.time; b.eindT = t; }
      else blokken.push({ start: p.time, eind: p.time, eindT: t });
    });
    const delen = blokken.map(b => `${fmtTime(b.start)}–${endTime(b.eind)}`);
    return delen.length < 2 ? delen.join("") : `${delen.slice(0, -1).join(", ")} en ${delen[delen.length - 1]}`;
  }
  // Verschil met vandaag in procenten; bij een gemiddelde rond of onder nul zegt een
  // percentage niets en staat er het verschil in centen.
  function verschilTekst(diffCt, basisCt) {
    return basisCt >= 5 ? `${fmtNum(Math.abs(diffCt / basisCt * 100), 0)}%` : `${fmtNum(Math.abs(diffCt), 1)} ct`;
  }

  // ---- Fetch ----
  async function fetchJSON(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return res.json();
  }

  // ---- DOM helpers ----
  function setText(id, txt) { const el = document.getElementById(id); if (el) el.textContent = txt; }
  function setHTML(id, html) { const el = document.getElementById(id); if (el) el.innerHTML = html; }

  // ---- No-data state ----
  function showNoDataState() {
    // De pushknop (push.js) hoort juist hier zichtbaar te blijven: wie vóór 13:00
    // kijkt, wil een seintje als de prijzen er zijn. Het blok verhuist mee, met
    // de koppelingen van push.js erop.
    const push = document.querySelector(".push-balk-wrap");
    setHTML("morgen-content", `
      <div class="morgen-no-data container">
        <p class="morgen-no-data-icon" aria-hidden="true">⏳</p>
        <h2>Morgen-prijzen nog niet beschikbaar</h2>
        <p>De day-ahead prijzen voor morgen worden elke dag rond <strong>13:00 uur</strong>
           gepubliceerd door ENTSO-E; deze pagina toont ze vanaf ongeveer 13:15 uur. Kom dan terug voor het volledige overzicht.</p>
        <p>Tot die tijd staat mijn voorspelling voor morgen in de grafiek op de homepage.</p>
        <p><a href="/#grafiek">Naar de voorspelling voor morgen →</a></p>
        <p><a href="/">← Bekijk de huidige stroomprijzen voor vandaag</a></p>
      </div>`);
    const main = document.getElementById("morgen-content");
    if (push && main) main.appendChild(push);
  }

  // ---- Render: datumlabels ----
  function renderDateLabels() {
    const d = state.tomorrowDate;
    const lang = d.toLocaleDateString("nl-NL", { weekday: "long", day: "numeric", month: "long" });
    const kort = d.toLocaleDateString("nl-NL", { day: "numeric", month: "long", year: "numeric" });
    setText("morgen-h1", `Stroomprijs morgen — ${lang}`);
    document.title = `Stroomprijs morgen ${kort} — alle 24 uren | Stroomvoorspeller.nl`;

    const descEl = document.querySelector('meta[name="description"]');
    if (descEl && state.tomorrowPrices.length) {
      const cheapest = state.tomorrowPrices.reduce((a, b) => a.price <= b.price ? a : b);
      descEl.content =
        `Stroomprijs per uur voor morgen, ${kort}. Goedkoopste uur: ` +
        `${fmtNum(priceCents(cheapest.price, "inclusive", cheapest.time), 1)} ct/kWh om ${fmtTime(cheapest.time)}. ` +
        `Bekijk wanneer stroom morgen goedkoop is voor je wasmachine, EV of warmtepomp.`;
    }
  }

  // ---- Render: mode toggle ----
  function renderModeToggle() {
    document.querySelectorAll("[data-mode-btn]").forEach(btn => {
      const active = btn.dataset.modeBtn === state.mode;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
    document.querySelectorAll("[data-mode-label]").forEach(el => el.textContent = modeLabel());
    document.querySelectorAll("[data-mode-hint]").forEach(el => { el.hidden = state.mode !== "business"; });
  }

  // ---- Render: highlight cards ----
  function renderHighlights() {
    const prices = state.tomorrowPrices;
    const cheapest = prices.reduce((a, b) => a.price <= b.price ? a : b);
    const priciest = prices.reduce((a, b) => a.price >= b.price ? a : b);
    const avg      = prices.reduce((s, p) => s + p.price, 0) / prices.length;
    const negHours = prices.filter(p => priceCents(p.price, "inclusive", p.time) < 0);

    setText("hl-cheapest-val",  `${fmtCt(cheapest.price)} ct`);
    setText("hl-cheapest-time", `om ${fmtTime(cheapest.time)}`);
    setText("hl-priciest-val",  `${fmtCt(priciest.price)} ct`);
    setText("hl-priciest-time", `om ${fmtTime(priciest.time)}`);
    setText("hl-avg-val",       `${fmtCt(avg)} ct`);

    const negEl = document.getElementById("hl-neg-val");
    const negCard = document.getElementById("hl-neg-card");
    if (negEl) {
      if (negHours.length > 0) {
        negEl.textContent = `${negHours.length} uur`;
      } else {
        negEl.textContent = "Geen";
      }
      if (negCard) negCard.classList.toggle("is-free", negHours.length > 0);
      setText("hl-neg-sub", negHours.length > 0 ? "gratis stroom" : "uren met gratis stroom");
    }

    // Vergelijking met vandaag
    const cmpEl = document.getElementById("morgen-compare");
    if (cmpEl && state.todayPrices.length) {
      const todayAvg = state.todayPrices.reduce((s, p) => s + p.price, 0) / state.todayPrices.length;
      const diffCt = priceCents(avg, "inclusive") - priceCents(todayAvg, "inclusive", state.todayPrices[0].time);
      const verschil = verschilTekst(diffCt, priceCents(todayAvg, "inclusive", state.todayPrices[0].time));
      if (Math.abs(diffCt) > 0.5) {
        const sign = diffCt < 0 ? "−" : "+";
        const word = diffCt < 0 ? "lager" : "hoger";
        cmpEl.innerHTML = `Morgen gemiddeld <strong>${sign}${verschil}</strong> ${word} dan vandaag`;
        cmpEl.className = `morgen-compare ${diffCt < 0 ? "is-cheaper" : "is-pricier"}`;
      } else {
        cmpEl.textContent = "Vergelijkbaar met vandaag";
        cmpEl.className = "morgen-compare";
      }
    }
  }

  // ---- Render: bar chart ----
  function renderChart() {
    const canvas = document.getElementById("morgenChart");
    document.querySelectorAll("[data-legend]").forEach(el => { el.textContent = classLabel(el.dataset.legend); });
    if (!canvas || !window.Chart) return;

    const isQuarter = state.chartRes === "quarter" && state.tomorrowPrices15m.length > 0;
    const prices  = isQuarter ? state.tomorrowPrices15m : state.tomorrowPrices;
    const labels  = prices.map(p => fmtTime(p.time));
    const values  = prices.map(p => priceCents(p.price, undefined, p.time));
    const classes = prices.map(p => classify(p.price, p.time));
    const colors  = classes.map(c => (CLASS_COLOR[c] || CLASS_COLOR.normal)());
    const intervalMs = isQuarter ? 900_000 : 3_600_000;

    if (state.chart) { state.chart.destroy(); state.chart = null; }

    state.chart = new Chart(canvas.getContext("2d"), {
      type: "bar",
      data: {
        labels,
        datasets: [{
          label: `ct/kWh (${modeLabel()})`,
          data: values,
          backgroundColor: colors.map(c => c + "bb"),
          borderColor: colors,
          borderWidth: isQuarter ? 0.5 : 1.5,
          borderRadius: isQuarter ? 1 : 4,
          order: 2,
        },
        ...(state.showFeedin && feedinAvailable() ? [{
          type: "line",
          label: "Teruglevering",
          data: prices.map(p => feedinCents(p.price)),
          borderColor: FEEDIN_COLOR(),
          borderDash: [5, 3],
          borderWidth: 2,
          pointRadius: 0,
          pointHoverRadius: 0,
          tension: 0.25,
          fill: false,
          order: 1,
        }] : []),
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            // Alleen het staaf-item toont een tooltip; de teruglever-regel hangt
            // daaronder, anders krijg je twee blokken met dezelfde titel.
            filter: item => item.datasetIndex === 0,
            callbacks: {
              title: items => {
                const i = items[0].dataIndex;
                const end = new Date(new Date(prices[i].time).getTime() + intervalMs);
                return `${labels[i]}–${end.toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" })}`;
              },
              label: item => {
                const i   = item.dataIndex;
                const p   = prices[i];
                const cls = classes[i];
                const lines = [
                  classLabel(cls),
                  `Incl. belasting: ${fmtNum(priceCents(p.price, "inclusive", p.time), 2)} ct/kWh`,
                  `Excl. belasting: ${fmtNum(priceCents(p.price, "exclusive", p.time), 2)} ct/kWh`,
                  `Kale EPEX: ${fmtNum(priceCentsRaw(p.price), 2)} ct/kWh`,
                ];
                if (state.showFeedin && feedinAvailable()) {
                  lines.push(`Teruglevering: ${fmtNum(feedinCents(p.price), 2)} ct/kWh`);
                }
                return lines;
              },
            },
          },
        },
        scales: {
          x: {
            grid: { display: false },
            ticks: {
              font: { size: 11 },
              maxRotation: 0,
              // Kwartier-modus: toon alleen uurlabels (elke 4e tick = elk heel uur)
              callback: isQuarter
                ? function(val, idx) { return idx % 4 === 0 ? this.getLabelForValue(val) : ""; }
                : undefined,
            },
          },
          y: {
            title: { display: true, text: `ct/kWh (${modeLabel()})` },
            ticks: { callback: v => fmtNum(v, 0) + " ct" },
          },
        },
      },
    });
  }

  // ---- Render: slimste momenten ----
  function renderMoments() {
    const moments = findBestMoments(state.tomorrowPrices, 3, 2);
    const list = document.getElementById("morgen-moments-list");
    if (!list) return;
    list.innerHTML = "";
    moments.forEach((m, i) => {
      const ct   = priceCents(m.avg, "inclusive");
      const isNeg = ct <= 0;
      const li   = document.createElement("li");
      li.className = `moment${isNeg ? " is-negative" : ""}`;
      const badge = isNeg ? `<span class="moment-badge-free">⚡ gratis</span>` : "";
      li.innerHTML = `
        <span class="moment-rank">${i + 1}</span>
        <span class="moment-when">${fmtTime(m.startIso)}–${endTime(m.endIso)}<small> (2 uur)</small></span>
        <span class="moment-price">${fmtNum(ct, 1)} ct/kWh${badge}</span>`;
      list.appendChild(li);
    });

    // Tip-box met het beste venster
    const tipEl = document.getElementById("morgen-best-tip");
    if (tipEl && moments.length) {
      const best = moments[0];
      const bestCt = fmtNum(priceCents(best.avg, "inclusive"), 1);
      tipEl.innerHTML = `<strong>Beste moment morgen: ${fmtTime(best.startIso)}–${endTime(best.endIso)}</strong>
        &nbsp;(${bestCt} ct/kWh)&nbsp;— het gunstigste moment voor wasmachine, droger, EV-laden of warmtepomp. <a href="/auto-laden" data-tip="morgen-autoladen">Plan het laden van je auto →</a>`;
      if (!tipEl.dataset.telt) {
        // GoatCounter: één keer per paginabezoek, zonder cookies of invoer
        tipEl.dataset.telt = "1";
        tipEl.addEventListener("click", function (e) {
          var a = e.target.closest && e.target.closest("a[data-tip]");
          if (!a || tipEl.dataset.geteld) return;
          tipEl.dataset.geteld = "1";
          try {
            fetch("/api/klik", { method: "POST", keepalive: true,
              body: JSON.stringify({ e: "tip-" + a.dataset.tip, t: "Tip op /morgen: " + a.dataset.tip }) }).catch(function () {});
          } catch (err) {}
        });
      }
    }
  }

  // ---- Render: aanbieder-tabel ----
  function renderSupplierTable() {
    const tbody = document.getElementById("morgen-suppliers-tbody");
    if (!tbody) return;
    const prices = state.tomorrowPrices;
    if (!prices.length) return;

    // Daggemiddelde EPEX als grondslag voor per-aanbieder-vergelijking
    const avgEpex = prices.reduce((s, p) => s + p.price, 0) / prices.length;

    const rows = (state.config.suppliers || [])
      .filter(s => s.id !== "custom")
      .map(s => ({ s, avgCt: priceCentsForSupplier(avgEpex, s) }))
      .sort((a, b) => a.avgCt - b.avgCt);

    tbody.innerHTML = "";
    rows.forEach(({ s, avgCt }) => {
      const tr = document.createElement("tr");
      if (s.id === state.supplierId) tr.className = "is-mine";

      const tdName = document.createElement("td");
      tdName.className = "td-supplier";
      if (s.website) {
        const a = document.createElement("a");
        a.href = s.website; a.target = "_blank"; a.rel = "noopener noreferrer";
        a.textContent = s.name; tdName.appendChild(a);
      } else { tdName.textContent = s.name; }
      if (s.id === state.supplierId) {
        const badge = document.createElement("span");
        badge.className = "supplier-mine-badge"; badge.textContent = "jouw keuze";
        tdName.appendChild(badge);
      }

      const tdPrice = document.createElement("td");
      tdPrice.className = "td-price morgen-td-avg";
      tdPrice.textContent = fmtNum(avgCt, 1);

      const tdMarkup = document.createElement("td");
      tdMarkup.className = "td-markup";
      tdMarkup.textContent = `€${fmtNum(s.markup_per_kwh, 4)}`;

      const tdFixed = document.createElement("td");
      tdFixed.className = "td-fixed";
      tdFixed.textContent = s.fixed_per_month > 0 ? `€${fmtNum(s.fixed_per_month, 2)}` : "—";
      if (!(s.fixed_per_month > 0)) tdFixed.classList.add("is-leeg");

      tr.append(tdName, tdPrice, tdMarkup, tdFixed);
      tbody.appendChild(tr);
    });
  }

  // ---- Render: "Morgen samengevat" prose-box (hero) ----
  function renderSummary() {
    const el = document.getElementById("morgen-summary-box");
    if (!el || !state.tomorrowPrices.length) return;

    const prices   = state.tomorrowPrices;
    const avgEpex  = prices.reduce((s, p) => s + p.price, 0) / prices.length;
    const avgCt    = priceCents(avgEpex, "inclusive");
    const negHours = prices.filter(p => priceCents(p.price, "inclusive", p.time) < 0);
    const cheapHrs = prices.filter(isGoedkoop);
    const valley   = prices.reduce((a, b) => a.price <= b.price ? a : b);
    const peak     = prices.reduce((a, b) => a.price >= b.price ? a : b);
    const cls      = classifyCt(avgCt);
    const bestM    = findBestMoments(prices, 1, 2)[0];

    const levelZin = cls === "negative" ? "Morgen is stroom gemiddeld gratis." : `Morgen is stroom ${dagNiveauTekst(cls)}.`;

    let parts = [
      `${levelZin} Het daggemiddelde bedraagt <strong>${fmtNum(avgCt, 1)} ct/kWh</strong> all-in${weekVergelijking(avgCt)}.`,
    ];

    if (negHours.length > 0) {
      parts.push(`Bijzonder: <strong>${negHours.length} uur${negHours.length > 1 ? "en" : ""} met negatieve prijs</strong>
        (${blokkenTekst(negHours)}). Stroom is dan gratis.`);
    } else if (cheapHrs.length > 0) {
      parts.push(`Er ${cheapHrs.length === 1 ? "is" : "zijn"} ${goedkopeUrenTekst(cheapHrs.length)}.
        Het goedkoopste uur is om <strong>${fmtTime(valley.time)}</strong>
        (${fmtNum(priceCents(valley.price, "inclusive", valley.time), 1)} ct/kWh).`);
    }

    if (bestM) {
      parts.push(`Het beste 2-uurs venster is van <strong>${fmtTime(bestM.startIso)} tot ${endTime(bestM.endIso)}</strong>
        (gem. ${fmtNum(priceCents(bestM.avg, "inclusive"), 1)} ct/kWh)
        — het gunstigste moment voor EV laden, wasmachine of warmtepomp.`);
    }

    if (isDuur(peak)) {
      const spreiding = priceCents(peak.price, "inclusive", peak.time) - priceCents(valley.price, "inclusive", valley.time);
      parts.push(`Het duurste uur is om <strong>${fmtTime(peak.time)}</strong>
        (${fmtNum(priceCents(peak.price, "inclusive", peak.time), 1)} ct/kWh)${spreiding >= 3
          ? ". Zet zware apparaten dan liever niet aan."
          : ". Het verschil met het goedkoopste uur is klein."}`);
    }

    el.className = `morgen-summary-box morgen-summary-${cls}`;
    el.innerHTML = parts.join(" ");
  }

  // ---- Render: vandaag vs. morgen vergelijkingstabel ----
  function renderTodayVsTomorrow() {
    const el = document.getElementById("morgen-today-vs-tomorrow");
    if (!el) return;

    if (!state.todayPrices.length) {
      const sec = document.getElementById("morgen-cmp-section");
      if (sec) sec.hidden = true;
      return;
    }

    function priceStats(prices) {
      const avg     = prices.reduce((s, p) => s + p.price, 0) / prices.length;
      const cheapest = prices.reduce((a, b) => a.price <= b.price ? a : b);
      const priciest = prices.reduce((a, b) => a.price >= b.price ? a : b);
      const negHrs  = prices.filter(p => priceCents(p.price, "inclusive", p.time) < 0).length;
      // Uren onder nul liggen ook onder de grens en tellen dus mee.
      const cheapHrs = prices.filter(p => isGoedkoop(p) || classify(p.price, p.time) === "negative").length;
      const expHrs  = prices.filter(isDuur).length;
      const spread  = priceCents(priciest.price, "inclusive", priciest.time) - priceCents(cheapest.price, "inclusive", cheapest.time);
      return { avg, cheapest, priciest, negHrs, cheapHrs, expHrs, spread };
    }

    const T = priceStats(state.todayPrices);
    const M = priceStats(state.tomorrowPrices);

    const todAvgCt = priceCents(T.avg, "inclusive", T.cheapest.time);
    const tomAvgCt = priceCents(M.avg, "inclusive");
    const diffCt   = tomAvgCt - todAvgCt;
    const grens    = effectiveThresholds();

    // helper: richting-pijl (groen/rood)
    function arrow(todNum, tomNum, lowerIsBetter) {
      const d = tomNum - todNum;
      if (Math.abs(d) < 0.05) return `<span class="cmp-neutral">≈</span>`;
      const better = lowerIsBetter ? d < 0 : d > 0;
      return `<span class="cmp-arrow ${better ? "cmp-better" : "cmp-worse"}">${d < 0 ? "↓" : "↑"}</span>`;
    }

    const rows = [];

    // Gemiddelde
    rows.push({
      label: "Daggemiddelde",
      today: `${fmtNum(todAvgCt, 1)} ct/kWh`,
      tomorrow: `${fmtNum(tomAvgCt, 1)} ct/kWh`,
      arrow: arrow(todAvgCt, tomAvgCt, true),
      diff: Math.abs(diffCt) > 0.5
        ? `<span class="${diffCt < 0 ? "cmp-diff-better" : "cmp-diff-worse"}">${diffCt < 0 ? "−" : "+"}${verschilTekst(diffCt, todAvgCt)}</span>`
        : `<span class="cmp-neutral">≈</span>`,
    });

    // Negatieve uren (alleen als minstens één dag ze heeft)
    if (T.negHrs > 0 || M.negHrs > 0) {
      rows.push({
        label: "Negatieve uren ⚡",
        today:    T.negHrs > 0 ? `${T.negHrs} uur` : "geen",
        tomorrow: M.negHrs > 0 ? `${M.negHrs} uur` : "geen",
        arrow:  arrow(T.negHrs, M.negHrs, false),
        diff:   M.negHrs !== T.negHrs
          ? `<span class="${M.negHrs > T.negHrs ? "cmp-diff-better" : "cmp-diff-worse"}">${M.negHrs > T.negHrs ? "+" : ""}${M.negHrs - T.negHrs} uur</span>`
          : `<span class="cmp-neutral">≈</span>`,
      });
    }

    // Goedkoopste uur
    rows.push({
      label: "Goedkoopste uur",
      today: `${fmtTime(T.cheapest.time)} · ${fmtNum(priceCents(T.cheapest.price, "inclusive", T.cheapest.time), 1)} ct`,
      tomorrow: `${fmtTime(M.cheapest.time)} · ${fmtNum(priceCents(M.cheapest.price, "inclusive", M.cheapest.time), 1)} ct`,
      arrow: arrow(priceCents(T.cheapest.price, "inclusive", T.cheapest.time), priceCents(M.cheapest.price, "inclusive", M.cheapest.time), true),
      diff: "",
    });

    // Duurste uur
    rows.push({
      label: "Duurste uur",
      today: `${fmtTime(T.priciest.time)} · ${fmtNum(priceCents(T.priciest.price, "inclusive", T.priciest.time), 1)} ct`,
      tomorrow: `${fmtTime(M.priciest.time)} · ${fmtNum(priceCents(M.priciest.price, "inclusive", M.priciest.time), 1)} ct`,
      arrow: arrow(priceCents(T.priciest.price, "inclusive", T.priciest.time), priceCents(M.priciest.price, "inclusive", M.priciest.time), true),
      diff: "",
    });

    // Spreiding
    rows.push({
      label: "Prijsspreiding (goedkoop↔duur)",
      today:    `${fmtNum(T.spread, 1)} ct`,
      tomorrow: `${fmtNum(M.spread, 1)} ct`,
      arrow: arrow(T.spread, M.spread, true),
      diff: "",
    });

    // Goedkope uren
    rows.push({
      label: `Goedkope uren (<${fmtGrens(grens.cheap)} ct)`,
      today:    `${T.cheapHrs} uur`,
      tomorrow: `${M.cheapHrs} uur`,
      arrow: arrow(T.cheapHrs, M.cheapHrs, false),
      diff: M.cheapHrs !== T.cheapHrs
        ? `<span class="${M.cheapHrs > T.cheapHrs ? "cmp-diff-better" : "cmp-diff-worse"}">${M.cheapHrs > T.cheapHrs ? "+" : ""}${M.cheapHrs - T.cheapHrs} uur</span>`
        : `<span class="cmp-neutral">≈</span>`,
    });

    // Dure uren
    rows.push({
      label: `Dure uren (>${fmtGrens(grens.pricey)} ct)`,
      today:    `${T.expHrs} uur`,
      tomorrow: `${M.expHrs} uur`,
      arrow: arrow(T.expHrs, M.expHrs, true),
      diff: M.expHrs !== T.expHrs
        ? `<span class="${M.expHrs < T.expHrs ? "cmp-diff-better" : "cmp-diff-worse"}">${M.expHrs > T.expHrs ? "+" : ""}${M.expHrs - T.expHrs} uur</span>`
        : `<span class="cmp-neutral">≈</span>`,
    });

    el.innerHTML = `
      <p class="scroll-hint" aria-hidden="true">Veeg opzij voor de verschil-kolom →</p>
      <div class="morgen-cmp-wrap scroll-x">
        <table class="morgen-cmp-table">
          <thead>
            <tr>
              <th scope="col" class="cmp-th-label"></th>
              <th scope="col" class="cmp-th-today">Vandaag</th>
              <th scope="col" class="cmp-th-tomorrow">Morgen</th>
              <th scope="col" class="cmp-th-diff">Verschil</th>
            </tr>
          </thead>
          <tbody>
            ${rows.map(r => `
              <tr>
                <th scope="row" class="cmp-row-label">${r.label}</th>
                <td class="cmp-today">${r.today}</td>
                <td class="cmp-tomorrow">${r.tomorrow} ${r.arrow}</td>
                <td class="cmp-diff">${r.diff}</td>
              </tr>`).join("")}
          </tbody>
        </table>
      </div>`;
  }

  // ---- Render: prijsanalyse als nieuwsbericht ----
  function renderNewsArticle() {
    const el = document.getElementById("morgen-why-content");
    if (!el) return;

    const prices   = state.tomorrowPrices;
    const avgEpex  = prices.reduce((s, p) => s + p.price, 0) / prices.length;
    const avgCt    = priceCents(avgEpex, "inclusive");
    const negHours = prices.filter(p => priceCents(p.price, "inclusive", p.time) < 0);
    const cheapHrs = prices.filter(isGoedkoop);
    const expHrs   = prices.filter(isDuur);
    const peak     = prices.reduce((a, b) => a.price >= b.price ? a : b);
    const valley   = prices.reduce((a, b) => a.price <= b.price ? a : b);
    const cls      = classifyCt(avgCt);
    const dateStr  = state.tomorrowDate.toLocaleDateString("nl-NL", { weekday: "long", day: "numeric", month: "long" });

    // — Alinea 1: openingszin + vergelijking met vandaag —
    const openingZin = cls === "negative"
      ? `Morgen, ${dateStr}, is stroom gemiddeld gratis: ${negHours.length} uur${negHours.length > 1 ? "en" : ""} met een prijs onder nul, ook na belasting.`
      : `Morgen, ${dateStr}, is stroom ${dagNiveauTekst(cls)}.`;

    let para1 = openingZin;
    if (state.todayPrices.length) {
      const todayEpex = state.todayPrices.reduce((s, p) => s + p.price, 0) / state.todayPrices.length;
      const todayCt   = priceCents(todayEpex, "inclusive", state.todayPrices[0].time);
      const diff      = avgCt - todayCt;
      const verschil  = verschilTekst(diff, todayCt);
      if (Math.abs(diff) > 1) {
        para1 += ` Het daggemiddelde van <strong>${fmtNum(avgCt, 1)} ct/kWh</strong> is
          <strong>${verschil} ${diff < 0 ? "lager" : "hoger"}</strong>
          dan het gemiddelde van vandaag (${fmtNum(todayCt, 1)} ct/kWh).`;
      } else {
        para1 += ` Met een daggemiddelde van <strong>${fmtNum(avgCt, 1)} ct/kWh</strong>
          is dat vrijwel gelijk aan vandaag (${fmtNum(todayCt, 1)} ct/kWh).`;
      }
    } else {
      para1 += ` Het daggemiddelde bedraagt <strong>${fmtNum(avgCt, 1)} ct/kWh</strong> all-in.`;
    }

    // — Alinea 2: goedkope uren / beste momenten —
    let para2 = "";
    const bestM = findBestMoments(prices, 1, 2)[0];
    const valCt = fmtNum(priceCents(valley.price, "inclusive", valley.time), 1);

    if (negHours.length > 0) {
      para2 = `Morgen ${negHours.length === 1 ? "is" : "zijn"} er <strong>${negHours.length} uur${negHours.length === 1 ? "" : "en"} met een prijs onder nul</strong>,
        ook na belasting: ${blokkenTekst(negHours)}. Je krijgt dan geld toe voor de stroom die je afneemt. Het laagste punt
        is om ${fmtTime(valley.time)} (${valCt} ct/kWh). Laad dan je auto en zet de wasmachine en droger aan.`;
    } else if (cheapHrs.length >= 2) {
      const bestCt = fmtNum(priceCents(bestM.avg, "inclusive"), 1);
      para2 = `Er zijn morgen ${goedkopeUrenTekst(cheapHrs.length)}.
        Het goedkoopste uur valt om ${fmtTime(valley.time)} (${valCt} ct/kWh). Het beste
        aaneengesloten blok van twee uur loopt van <strong>${fmtTime(bestM.startIso)}
        tot ${endTime(bestM.endIso)}</strong> met een gemiddelde van ${bestCt} ct/kWh —
        het ideale moment voor je wasmachine, EV of warmtepomp.`;
    } else {
      const bestCt = bestM ? fmtNum(priceCents(bestM.avg, "inclusive"), 1) : valCt;
      para2 = `De goedkoopste uren morgen vallen rond ${fmtTime(valley.time)} (${valCt} ct/kWh).
        ${bestM ? `Het beste blok van twee uur loopt van <strong>${fmtTime(bestM.startIso)}
        tot ${endTime(bestM.endIso)}</strong> (gem. ${bestCt} ct/kWh).` : ""}`;
    }

    // — Alinea 3: dure uren / spreiding —
    let para3 = "";
    if (expHrs.length > 0) {
      const peakCt = fmtNum(priceCents(peak.price, "inclusive", peak.time), 1);
      const spreadCt = priceCents(peak.price, "inclusive", peak.time) - priceCents(valley.price, "inclusive", valley.time);
      para3 = `Het duurste uur is om <strong>${fmtTime(peak.time)}</strong>
        (${peakCt} ct/kWh). Dat is <strong>${fmtNum(spreadCt, 1)} ct/kWh</strong> meer dan het goedkoopste uur.
        ${spreadCt >= 5
          ? "Gebruik de droger, de oven en de laadpaal liever niet in de dure uren."
          : "Dat verschil is klein, dus verschuiven levert morgen weinig op."}`;
    } else {
      const peakCt = fmtNum(priceCents(peak.price, "inclusive", peak.time), 1);
      const spread = fmtNum(priceCents(peak.price, "inclusive", peak.time) - priceCents(valley.price, "inclusive", valley.time), 1);
      para3 = `Het duurste uur valt om ${fmtTime(peak.time)} (${peakCt} ct/kWh),
        ${spread} ct/kWh meer dan het goedkoopste uur.`;
    }

    // — Alinea 4: forecast-factoren als verhaal —
    let para4 = "";
    if (state.tomorrowForecasts.length > 0) {
      const factorAcc = {};
      let hrs = 0;
      state.tomorrowForecasts.forEach(f => {
        hrs++;
        (f.factors || []).forEach(fc => {
          // v5: alleen de weer- en marktfactoren vertellen iets over morgen
          // v5.6: de aansluiting is een correctie op onszelf, geen reden voor de prijs
          if (fc.name === "aansluiting") return;
          // v5.1/5.4: patroon- en fundamentmodel zijn geen weer- of marktfactor met een eigen reden
          if (fc.name === "vergelijkbare dagen" || fc.name === "vaste correctie" ||
              fc.name === "patroonmodel" || fc.name === "fundamentmodel") return;
          if (!factorAcc[fc.name]) factorAcc[fc.name] = { name: fc.name, pts: 0, reason: fc.reason };
          factorAcc[fc.name].pts += fc.points;
        });
      });
      const factors = Object.values(factorAcc)
        .map(f => ({ ...f, avg: Math.round(f.pts / hrs) }))
        .filter(f => Math.abs(f.avg) >= 1)
        .sort((a, b) => Math.abs(b.avg) - Math.abs(a.avg))
        .slice(0, 3);

      if (factors.length) {
        const factorZinnen = factors.map(f => {
          const richting = f.avg > 0 ? "drukt de prijs omhoog" : "helpt de prijs laag houden";
          const reden = f.reason ? f.reason.charAt(0).toLowerCase() + f.reason.slice(1) : f.name;
          return `${reden} (${richting})`;
        });
        para4 = `Volgens het <a href="/over/voorspelling">transparante voorspellingsmodel</a>
          van Stroomvoorspeller.nl spelen morgen de volgende factoren de hoofdrol:
          ${factorZinnen.join("; ")}.
          De combinatie van deze factoren verklaart het grootste deel van het prijsverloop morgen.`;
      }
    }

    // Samenstellen
    let html = `<div class="morgen-news-article">`;
    html += `<p class="morgen-news-lead">${para1}</p>`;
    if (para2) html += `<p>${para2}</p>`;
    if (para3) html += `<p>${para3}</p>`;
    if (para4) {
      html += `<p class="morgen-news-model">${para4}</p>`;
    } else {
      html += `<p class="morgen-news-model">Meer weten over hoe de prijs tot stand komt?
        Lees de uitleg over het <a href="/over/voorspelling">transparante voorspellingsmodel</a>.</p>`;
    }
    html += `</div>`;

    el.innerHTML = html;
  }

  // ---- Render: FAQ (zichtbaar + JSON-LD) ----
  function renderFAQ() {
    const prices = state.tomorrowPrices;
    if (!prices.length) return;

    const avgEpex  = prices.reduce((s, p) => s + p.price, 0) / prices.length;
    const avgCt    = fmtNum(priceCents(avgEpex, "inclusive"), 1);
    const cheapest = prices.reduce((a, b) => a.price <= b.price ? a : b);
    const cheapCt  = fmtNum(priceCents(cheapest.price, "inclusive", cheapest.time), 1);
    const cheapT   = fmtTime(cheapest.time);
    const negHrs   = prices.filter(p => priceCents(p.price, "inclusive", p.time) < 0).length;

    const avgNum = priceCents(avgEpex, "inclusive");
    const cls    = classifyCt(avgNum);
    const begin  = cls === "negative" ? "Ja, morgen is stroom gemiddeld gratis."
      : cls === "very_cheap" || cls === "cheap" ? `Ja, morgen is stroom ${dagNiveauTekst(cls)}.`
      : cls === "normal" ? `Morgen is stroom ${dagNiveauTekst(cls)}.`
      : `Nee, morgen is stroom ${dagNiveauTekst(cls)}.`;
    const goedkoopAntw = `${begin} Het daggemiddelde is ${avgCt} ct/kWh (all-in)${weekVergelijking(avgNum)}. Het goedkoopste uur is om ${cheapT} (${cheapCt} ct/kWh).`;

    const bestM   = findBestMoments(prices, 1, 2)[0];
    const bestCt  = fmtNum(priceCents(bestM.avg, "inclusive"), 1);
    const bestVan = fmtTime(bestM.startIso);
    const bestTot = endTime(bestM.endIso);

    const negAntw = negHrs > 0
      ? `Morgen ${negHrs === 1 ? "is er 1 uur" : `zijn er ${negHrs} uren`} met een negatieve stroomprijs, ook na belasting. Je krijgt dan geld toe voor de stroom die je afneemt.`
      : "Nee, incl. belasting blijft de stroomprijs morgen de hele dag boven nul.";

    const faqItems = [
      {
        q: "Is stroom morgen goedkoop?",
        a: goedkoopAntw,
      },
      {
        q: "Wanneer is stroom morgen het goedkoopst?",
        a: `Het goedkoopste aaneengesloten 2-uurs blok morgen is van ${bestVan} tot ${bestTot} (gemiddeld ${bestCt} ct/kWh all-in). Dit is het ideale moment voor je wasmachine, droger, EV-laden of warmtepomp.`,
      },
      {
        q: "Zijn er morgen negatieve stroomprijzen?",
        a: negAntw,
      },
      {
        q: "Wat is de gemiddelde stroomprijs voor morgen?",
        a: `De gemiddelde stroomprijs voor morgen is ${avgCt} ct/kWh all-in (energiebelasting + btw + ${state.supplierId === "average" ? "gemiddelde leveranciersopslag" : "de opslag van je gekozen aanbieder"}). De exacte prijs hangt af van jouw leverancier en opslag.`,
      },
      {
        q: "Wat is de verwachting voor de stroomprijs morgen?",
        a: `Voor morgen ligt het daggemiddelde rond ${avgCt} ct/kWh all-in, met het goedkoopste uur om ${cheapT} (${cheapCt} ct/kWh). Een voorspelling voor de dagen daarna vind je op de voorpagina.`,
      },
    ];

    // Zichtbaar FAQ
    setHTML("morgen-faq-items", faqItems.map(item => `
      <div class="morgen-faq-item">
        <h3>${item.q}</h3>
        <p>${item.a}</p>
      </div>`).join(""));
    // Geen JSON-LD voor deze dagvragen: de FAQPage in de head bevat alleen de
    // vaste vragen, zodat zichtbaar en schema altijd gelijk blijven.
  }

  // ---- Render: aanbieder-keuzelijst ----
  function renderSupplierSelect() {
    const select = document.getElementById("morgen-supplier-select");
    if (!select) return;
    // Eenmalig vullen
    if (!select.dataset.populated) {
      // Plaatshouder 'Laden…' heeft ook value 'average' en won anders van de echte optie.
      select.innerHTML = "";
      (state.config.suppliers || [])
        .filter(s => s.id !== "custom")
        .forEach(s => {
          const opt = document.createElement("option");
          opt.value = s.id;
          opt.textContent = `${s.name} (${fmtNum(s.markup_per_kwh * (state.config.taxes.btw_factor || 1) * 100, 2)} ct)`;
          select.appendChild(opt);
        });
      select.dataset.populated = "1";
    }
    select.value = state.supplierId;
  }

  // ---- Init: aanbieder-keuzelijst ----
  function initSupplierSelect() {
    const select = document.getElementById("morgen-supplier-select");
    if (!select) return;
    select.addEventListener("change", () => {
      state.supplierId = select.value;
      try { localStorage.setItem(STORAGE_KEYS.supplier, state.supplierId); } catch (e) {}
      renderAll();
    });
  }

  // ---- Init: kwartier-toggle (PT15M checkbox) ----
  function initResolutionToggle() {
    const wrap = document.getElementById("morgen-quarter-wrap");
    const cb   = document.getElementById("morgen-quarter-toggle");
    if (!cb) return;
    // Verberg toggle als er geen PT15M-data beschikbaar is voor morgen
    if (wrap) wrap.hidden = !(state.hasPt15m && state.tomorrowPrices15m.length > 0);
    cb.addEventListener("change", () => {
      state.chartRes = cb.checked ? "quarter" : "hourly";
      const heading = document.getElementById("morgen-chart-heading");
      if (heading) heading.textContent = cb.checked
        ? "Stroomprijs per kwartier morgen"
        : "Stroomprijs per uur morgen";
      renderChart();
    });
  }

  // ---- Teruglever-toggle ----
  function renderFeedinToggle() {
    const wrap = document.getElementById("morgen-feedin-wrap");
    const cb   = document.getElementById("morgen-feedin-toggle");
    const note = document.getElementById("morgen-feedin-note");
    const leg  = document.getElementById("morgen-feedin-legend");
    if (!wrap || !cb) return;

    wrap.hidden = !feedinAvailable();
    cb.checked = state.showFeedin;
    if (leg) leg.hidden = !(state.showFeedin && feedinAvailable());
    if (!note) return;
    note.hidden = !(state.showFeedin && feedinAvailable());
    if (note.hidden) return;

    const t = feedinInfo();
    const sup = getSupplier();
    const ct = Math.abs(t.opslag_per_kwh) * 100;
    let regel;
    if (!t.opslag_per_kwh) {
      regel = `${sup.name} betaalt je de kale beursprijs, zonder opslag en zonder inhouding.`;
    } else if (t.opslag_per_kwh > 0) {
      regel = `${sup.name} betaalt je de kale beursprijs plus ${fmtNum(ct, 2)} ct per kWh.`;
    } else {
      regel = `${sup.name} betaalt je de kale beursprijs min ${fmtNum(ct, 2)} ct per kWh.`;
    }
    const staat = t.voorlopig ? " <em>Dit bedrag is nog een aanname; de aanbieder maakt het niet openbaar.</em>" : "";
    note.innerHTML =
      `<span class="feedin-note-dot" aria-hidden="true"></span>` +
      `<strong>Teruglevering:</strong> ${regel} Over teruglevering betaal je geen energiebelasting en geen btw. ` +
      `Zakt de lijn onder nul, dan betaal je op dat moment bij als je teruglevert — ontlaad je batterij dan liever in huis. ` +
      `De lijn rekent zonder zonnebonus: Frank, NextEnergy en Zonneplan betalen die alleen over zonnestroom, niet over stroom uit een thuisbatterij. ` +
      `<a href="/kennisbank/teruglevertarief-vergelijken">Hoe zit dat per aanbieder?</a>${staat}`;
  }

  function initFeedinToggle() {
    const cb = document.getElementById("morgen-feedin-toggle");
    if (!cb) return;
    cb.addEventListener("change", () => {
      state.showFeedin = cb.checked;
      try { localStorage.setItem(STORAGE_KEYS.feedin, state.showFeedin ? "1" : "0"); } catch (e) {}
      renderFeedinToggle();
      renderChart();
    });
  }

  // ---- Render: alles ----
  function renderAll() {
    renderDateLabels();
    renderModeToggle();
    renderSupplierSelect();
    renderHighlights();
    renderSummary();
    renderFeedinToggle();
    renderChart();
    renderMoments();
    renderSupplierTable();
    renderTodayVsTomorrow();
    renderNewsArticle();
    renderFAQ();
  }

  // ---- Mode toggle ----
  function initModeToggle() {
    document.querySelectorAll("[data-mode-btn]").forEach(btn => {
      btn.addEventListener("click", () => {
        state.mode = btn.dataset.modeBtn;
        try { localStorage.setItem(STORAGE_KEYS.mode, state.mode); } catch (e) {}
        renderAll();
      });
    });
  }

  // ---- Bootstrap ----
  async function init() {
    state.mode       = loadStored(STORAGE_KEYS.mode, "inclusive");
    if (["inclusive", "exclusive", "business"].indexOf(state.mode) < 0) state.mode = "inclusive";
    state.supplierId = loadStored(STORAGE_KEYS.supplier, "average");
    state.showFeedin = loadStored(STORAGE_KEYS.feedin, "0") === "1";
    const cm = parseFloat(loadStored(STORAGE_KEYS.customMarkup, "0.025"));
    state.customMarkup = Number.isFinite(cm) && cm >= 0 ? cm : 0.025;

    try {
      const [config, pricesData] = await Promise.all([
        fetchJSON("/data/config.json"),
        fetchJSON("/data/prices.json"),
      ]);

      // Deelknoppen (share.js) rekenen met dezelfde data, zonder eigen fetch.
      try {
        window.svPrijsdata = { config: config, prices: pricesData.prices || [] };
        document.dispatchEvent(new CustomEvent("sv:prijsdata"));
      } catch (e) { /* deelrij blijft dan verborgen */ }

      state.config      = config;
      state.allPrices   = pricesData.prices || [];
      state.tomorrowDate = getTomorrow();
      const today        = getToday();

      state.tomorrowPrices = pricesData.prices.filter(p => isSameLocalDay(p.time, state.tomorrowDate));
      state.todayPrices    = pricesData.prices.filter(p => isSameLocalDay(p.time, today));

      // PT15M kwartierdata (alleen vandaag + morgen, al gefilterd door backend)
      state.hasPt15m          = pricesData.has_pt15m === true;
      state.tomorrowPrices15m = (pricesData.prices_15m || [])
        .filter(p => isSameLocalDay(p.time, state.tomorrowDate));

      // Forecast optioneel (geen harde fout als niet beschikbaar)
      try {
        const fc = await fetchJSON("/data/forecast.json");
        state.tomorrowForecasts = (fc.forecasts || []).filter(p => isSameLocalDay(p.time, state.tomorrowDate));
      } catch (_) { /* niet kritisch */ }

      if (!state.tomorrowPrices.length) { showNoDataState(); return; }

      initModeToggle();
      initSupplierSelect();
      initResolutionToggle();
      initFeedinToggle();
      renderAll();

    } catch (e) {
      console.error("Laad-fout morgen.js:", e);
      setHTML("morgen-content", `<div class="container morgen-no-data">
        <p class="morgen-no-data-icon" aria-hidden="true">⚠</p>
        <h2>Data kon niet worden geladen</h2>
        <p>Probeer de pagina te vernieuwen. Lukt het niet, kom dan later terug.</p>
        <p><a href="/">← Terug naar de homepage</a></p>
      </div>`);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  // Grafiek opnieuw tekenen bij een wissel tussen lichte en donkere modus.
  window.matchMedia("(prefers-color-scheme: dark)")
    .addEventListener("change", () => init());
})();
