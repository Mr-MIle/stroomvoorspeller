/**
 * stroomvoorspeller.nl — embed widget v1.0
 *
 * Gebruik:
 *   <div id="sv-widget"></div>
 *   <script src="https://stroomvoorspeller.nl/widget.js"></script>
 *
 * Of met data-attributen voor aanpassing:
 *   <div id="sv-widget"
 *        data-supplier="frank"
 *        data-theme="dark"
 *        data-lang="nl"></div>
 *
 * Ondersteunde data-attributen:
 *   data-supplier  — aanbieder-id uit config.json (default: "average")
 *                    opties: average, tibber, frank, energyzero, anwb,
 *                            vandebron, zonneplan, easy
 *   data-theme     — "light" (default) of "dark"
 *   data-lang      — "nl" (default) of "en"
 *   data-compact   — "true" voor compacte weergave zonder slimste uren
 */
(function () {
  'use strict';

  var DATA_URL = 'https://stroomvoorspeller.nl/data/prices.json';
  var CONFIG_URL = 'https://stroomvoorspeller.nl/data/config.json';
  var SITE_URL = 'https://stroomvoorspeller.nl';
  var VERSION = '1.0';

  // ── Vertalingen ──────────────────────────────────────────────────────────
  var i18n = {
    nl: {
      now: 'Nu',
      cheapest: 'Goedkoopst vandaag',
      cheapest_upcoming: 'Goedkoopste komende uren',
      at: 'om',
      source: 'Bron',
      negative: 'Gratis (negatief)',
      very_cheap: 'Heel goedkoop',
      cheap: 'Goedkoop',
      normal: 'Normaal',
      pricey: 'Duur',
      very_pricey: 'Heel duur',
      week: { very_cheap: 'Ruim onder weekgemiddelde', cheap: 'Onder weekgemiddelde', normal: 'Rond weekgemiddelde', pricey: 'Boven weekgemiddelde', very_pricey: 'Ruim boven weekgemiddelde' },
      no_data: 'Geen data beschikbaar',
      loading: 'Laden…',
      per_kwh: '/kWh',
      toggle_incl: 'Incl. belasting',
      toggle_excl: 'Excl. belasting',
      tomorrow_available: 'Morgen ook beschikbaar',
    },
    en: {
      now: 'Now',
      cheapest: 'Cheapest today',
      cheapest_upcoming: 'Cheapest upcoming hours',
      at: 'at',
      source: 'Source',
      negative: 'Free (negative)',
      very_cheap: 'Very cheap',
      cheap: 'Cheap',
      normal: 'Normal',
      pricey: 'Expensive',
      very_pricey: 'Very expensive',
      week: { very_cheap: 'Well below weekly average', cheap: 'Below weekly average', normal: 'Around weekly average', pricey: 'Above weekly average', very_pricey: 'Well above weekly average' },
      no_data: 'No data available',
      loading: 'Loading…',
      per_kwh: '/kWh',
      toggle_incl: 'Incl. tax',
      toggle_excl: 'Excl. tax',
      tomorrow_available: 'Tomorrow also available',
    }
  };

  // ── Kleuren per classificatie ─────────────────────────────────────────────
  var COLORS = {
    negative:   { bg: '#f0ebff', border: '#7048e8', text: '#4c2db5', dot: '#7048e8' },
    very_cheap: { bg: '#e2f6ec', border: '#1FA874', text: '#0e5239', dot: '#1FA874' },
    cheap:      { bg: '#f0faf5', border: '#9fe0c2', text: '#167352', dot: '#2BC48A' },
    normal:     { bg: '#FFF3D6', border: '#ffe08f', text: '#6e4d00', dot: '#FFC83D' },
    pricey:     { bg: '#fff5f3', border: '#ffbcb3', text: '#c13628', dot: '#FF6B5B' },
    very_pricey:{ bg: '#ffece9', border: '#F2564A', text: '#8c2318', dot: '#F2564A' },
  };

  var COLORS_DARK = {
    negative:   { bg: '#2d1f55', border: '#7048e8', text: '#c4b5fd', dot: '#7048e8' },
    very_cheap: { bg: '#10291f', border: '#2BC48A', text: '#b4efd5', dot: '#2BC48A' },
    cheap:      { bg: '#0d2219', border: '#1f5640', text: '#5fdcab', dot: '#2BC48A' },
    normal:     { bg: '#2b2412', border: '#5c4a1c', text: '#ffe3a0', dot: '#FFC83D' },
    pricey:     { bg: '#2a1716', border: '#63302b', text: '#ff9a8f', dot: '#FF6B5B' },
    very_pricey:{ bg: '#311a1a', border: '#FF6B5B', text: '#ffcdc6', dot: '#FF6B5B' },
  };

  // ── Helpers ───────────────────────────────────────────────────────────────

  // Zelfde regels als effectiveThresholds in app.js: de prijs t.o.v. het gemiddelde van
  // de afgelopen 7 dagen. Te weinig historie of een gemiddelde onder 5 ct: vaste grenzen.
  function grenzen(entries) {
    var nu = Date.now(), van = nu - 7 * 86400000, som = 0, n = 0;
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      if (!e._dt || !isFinite(e._inclCt)) continue;
      var t = e._dt.getTime();
      if (t >= van && t < nu) { som += e._inclCt; n++; }
    }
    var gem = n >= 72 ? som / n : 0;
    if (gem < 5) return { rel: false, vc: 14, c: 22, p: 28, vp: 38 };
    return { rel: true, vc: gem * 0.70, c: gem * 0.90, p: gem * 1.10, vp: gem * 1.30 };
  }

  function classify(inclCt, g) {
    if (inclCt < 0)    return 'negative';
    if (inclCt < g.vc) return 'very_cheap';
    if (inclCt < g.c)  return 'cheap';
    if (inclCt > g.vp) return 'very_pricey';
    if (inclCt > g.p)  return 'pricey';
    return 'normal';
  }

  // Energiebelasting van het jaar waarin het uur valt (zelfde regel als ebVoor in app.js):
  // rond 1 januari staan er uren van twee belastingjaren in de data.
  function ebVoor(config, taxes, time) {
    var jaar = String(time || '').slice(0, 4);
    if (!jaar || Number(jaar) === Number(taxes.year)) return taxes.energiebelasting_per_kwh;
    var straks = (taxes.per_jaar || {})[jaar];
    if (straks) return straks.energiebelasting_per_kwh;
    var rij = ((config.belasting_per_jaar || {}).jaren || {})[jaar];
    return rij ? rij.eb + (rij.ode || 0) : taxes.energiebelasting_per_kwh;
  }

  function toInclCt(epexEurMwh, markup, taxes, eb) {
    return (epexEurMwh / 1000 + markup + eb) * taxes.btw_factor * 100;
  }

  function fmt(ct, lang) {
    var s = ct.toFixed(1);
    return (lang === 'en' ? s : s.replace('.', ',')) + ' ct';
  }

  function nowUtcHour() {
    var d = new Date();
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours()));
  }

  function parseHour(str) {
    return new Date(str.replace('Z', '+00:00'));
  }

  // Dag en klokuur in Nederlandse tijd. Tot okt 2026 stond hier UTC, waardoor de
  // widget "Nu · 17:00u" toonde terwijl het in Nederland 19:00 was.
  var NL_TZ = 'Europe/Amsterdam';
  function nlDag(dt) {
    return dt.toLocaleDateString('sv-SE', { timeZone: NL_TZ });
  }
  function sameDay(a, b) {
    return nlDag(a) === nlDag(b);
  }

  function formatHour(dt) {
    return dt.toLocaleTimeString('nl-NL', { hour: 'numeric', minute: '2-digit', timeZone: NL_TZ });
  }

  // ── Injecteer scoped CSS ──────────────────────────────────────────────────

  function injectStyles() {
    if (document.getElementById('sv-widget-styles')) return;
    var css = [
      '.sv-widget{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:14px;line-height:1.4;border-radius:10px;border:1.5px solid #e1e5ef;overflow:hidden;max-width:320px;box-shadow:0 1px 4px rgba(0,0,0,.07);}',
      '.sv-widget *{box-sizing:border-box;margin:0;padding:0;}',
      '.sv-widget a{color:inherit;text-decoration:none;}',
      '.sv-widget a:hover{text-decoration:underline;}',
      '.sv-header{display:flex;align-items:center;justify-content:space-between;padding:10px 12px 8px;border-bottom:1px solid rgba(0,0,0,.06);}',
      '.sv-header-left{display:flex;align-items:center;gap:6px;}',
      '.sv-dot{width:9px;height:9px;border-radius:50%;flex-shrink:0;}',
      '.sv-label{font-size:11px;font-weight:600;letter-spacing:.03em;text-transform:uppercase;opacity:.7;}',
      '.sv-body{padding:12px;}',
      '.sv-price-row{display:flex;align-items:baseline;gap:4px;margin-bottom:4px;}',
      '.sv-price{font-size:28px;font-weight:700;line-height:1;}',
      '.sv-unit{font-size:12px;opacity:.6;}',
      '.sv-status{font-size:12px;font-weight:600;margin-bottom:10px;}',
      '.sv-divider{height:1px;background:rgba(0,0,0,.06);margin:8px 0;}',
      '.sv-row{display:flex;justify-content:space-between;align-items:center;font-size:12px;padding:2px 0;}',
      '.sv-row-label{opacity:.65;}',
      '.sv-row-value{font-weight:600;}',
      '.sv-footer{padding:7px 12px;border-top:1px solid rgba(0,0,0,.06);display:flex;justify-content:space-between;align-items:center;}',
      '.sv-source{font-size:10px;opacity:.5;}',
      '.sv-source a{opacity:1;}',
      '.sv-loading{padding:16px 12px;text-align:center;font-size:12px;opacity:.5;}',
      /* toggle */
      '.sv-toggle{display:flex;gap:0;border-radius:6px;overflow:hidden;border:1px solid rgba(0,0,0,.12);}',
      '.sv-toggle-btn{flex:1;padding:3px 7px;font-size:10px;font-weight:600;cursor:pointer;background:transparent;border:none;color:inherit;opacity:.5;transition:background .15s,opacity .15s;white-space:nowrap;}',
      '.sv-toggle-btn.sv-active{background:rgba(0,0,0,.08);opacity:1;}',
      /* dark */
      '.sv-widget.sv-dark{border-color:#2a3250;}',
      '.sv-widget.sv-dark .sv-header{border-bottom-color:rgba(255,255,255,.06);}',
      '.sv-widget.sv-dark .sv-divider{background:rgba(255,255,255,.06);}',
      '.sv-widget.sv-dark .sv-footer{border-top-color:rgba(255,255,255,.06);}',
      '.sv-widget.sv-dark .sv-toggle{border-color:rgba(255,255,255,.15);}',
      '.sv-widget.sv-dark .sv-toggle-btn.sv-active{background:rgba(255,255,255,.1);}',
    ].join('');
    var style = document.createElement('style');
    style.id = 'sv-widget-styles';
    style.textContent = css;
    document.head.appendChild(style);
  }

  // ── Prijs berekenen ───────────────────────────────────────────────────────

  function toExclCt(epexEurMwh, markup) {
    // Excl. belasting: alleen EPEX + opslag, geen EB, geen btw
    return (epexEurMwh / 1000 + markup) * 100;
  }

  // ── Render ────────────────────────────────────────────────────────────────

  function render(container, prices, config, opts, mode) {
    var lang      = opts.lang || 'nl';
    var theme     = opts.theme || 'light';
    var compact   = opts.compact === 'true' || opts.compact === true;
    var supplierId = opts.supplier || 'average';
    var t = i18n[lang] || i18n.nl;

    // mode: 'incl' (default) of 'excl'
    mode = mode || 'incl';

    // Lookup supplier markup (config.suppliers is een array)
    var markup = 0.0175;
    var suppliersArr = Array.isArray(config.suppliers) ? config.suppliers : [];
    for (var si = 0; si < suppliersArr.length; si++) {
      if (suppliersArr[si].id === supplierId) {
        markup = suppliersArr[si].markup_per_kwh;
        break;
      }
    }

    var taxes = config.taxes || {
      energiebelasting_per_kwh: 0.0916,
      btw_factor: 1.21
    };

    // Verwerk uurdata — bereken beide varianten per uur
    var now = nowUtcHour();

    var allPrices = prices.prices || [];
    var currentEntry = null;
    var todayEntries = [];
    var upcomingEntries = [];

    for (var i = 0; i < allPrices.length; i++) {
      var entry = allPrices[i];
      var dt = parseHour(entry.hour || entry.time || entry.timestamp || '');
      if (!dt || isNaN(dt.getTime())) continue;
      var epexVal = (entry.price !== undefined) ? entry.price
                  : (entry.epex  !== undefined) ? entry.epex
                  : (entry.epex_eur_mwh || 0);
      entry._epex = epexVal;
      entry._inclCt = toInclCt(epexVal, markup, taxes, ebVoor(config, taxes, entry.time));
      entry._exclCt = toExclCt(epexVal, markup);
      entry._dt = dt;

      if (dt.getTime() === now.getTime()) currentEntry = entry;
      if (sameDay(dt, now)) todayEntries.push(entry);
      if (dt >= now) upcomingEntries.push(entry);
    }

    // Lopend kwartier: aanbieders rekenen sinds okt 2025 per kwartier en tonen dat
    // in hun app. Is die prijs er, dan staat hij bovenaan in plaats van het
    // uurgemiddelde (okt 2026, gelijk aan de nu-kaart op de site).
    var nuLabel = formatHour(now) + 'u';
    var nuExact = new Date();
    var kwartieren = prices.prices_15m || [];
    for (var qi = 0; qi < kwartieren.length; qi++) {
      var qdt = parseHour(kwartieren[qi].time || '');
      if (!qdt || isNaN(qdt.getTime())) continue;
      var verschil = nuExact.getTime() - qdt.getTime();
      if (verschil >= 0 && verschil < 15 * 60000 && currentEntry) {
        var qEpex = kwartieren[qi].price;
        currentEntry = {
          _epex: qEpex,
          _inclCt: toInclCt(qEpex, markup, taxes, ebVoor(config, taxes, kwartieren[qi].time)),
          _exclCt: toExclCt(qEpex, markup),
          _dt: qdt
        };
        nuLabel = formatHour(qdt) + '\u2013' + formatHour(new Date(qdt.getTime() + 15 * 60000));
        break;
      }
    }

    // Welke ct-waarde tonen we?
    function ctFor(e) { return mode === 'excl' ? e._exclCt : e._inclCt; }

    var cheapestToday = todayEntries.slice().sort(function (a, b) { return ctFor(a) - ctFor(b); })[0];
    var next6 = upcomingEntries.slice(1, 7).sort(function (a, b) { return ctFor(a) - ctFor(b); })[0];

    // Classificatie altijd op all-in consumentenprijs (incl.), ook als excl. getoond wordt
    var currentInclCt = currentEntry ? currentEntry._inclCt : null;
    var currentCt     = currentEntry ? ctFor(currentEntry)  : null;
    var g       = grenzen(allPrices);
    var bucket  = currentInclCt !== null ? classify(currentInclCt, g) : 'normal';
    var palette = (theme === 'dark' ? COLORS_DARK : COLORS)[bucket];
    var statusLabel = (g.rel && t.week[bucket]) || t[bucket] || t.normal;

    // ── Bouw HTML ─────────────────────────────────────────────────────────

    var html = '';

    if (currentCt === null) {
      html = '<div class="sv-loading">' + t.no_data + '</div>';
    } else {
      // Header: "NU" label + toggle rechts
      html += '<div class="sv-header" style="background:' + palette.bg + ';color:' + palette.text + '">';
      html +=   '<div class="sv-header-left">';
      html +=     '<span class="sv-dot" style="background:' + palette.dot + '"></span>';
      html +=     '<span class="sv-label">' + t.now + ' · ' + nuLabel + '</span>';
      html +=   '</div>';
      // Incl/excl toggle
      html +=   '<div class="sv-toggle">';
      html +=     '<button class="sv-toggle-btn' + (mode === 'incl' ? ' sv-active' : '') + '" data-sv-mode="incl">' + t.toggle_incl + '</button>';
      html +=     '<button class="sv-toggle-btn' + (mode === 'excl' ? ' sv-active' : '') + '" data-sv-mode="excl">' + t.toggle_excl + '</button>';
      html +=   '</div>';
      html += '</div>';

      // Body: prijs + status + details
      html += '<div class="sv-body" style="background:' + palette.bg + ';color:' + palette.text + '">';
      html +=   '<div class="sv-price-row">';
      html +=     '<span class="sv-price">' + fmt(currentCt, lang) + '</span>';
      html +=     '<span class="sv-unit">' + t.per_kwh + '</span>';
      html +=   '</div>';
      html +=   '<div class="sv-status">' + statusLabel + '</div>';

      if (!compact) {
        html += '<div class="sv-divider"></div>';

        if (cheapestToday) {
          html += '<div class="sv-row">';
          html +=   '<span class="sv-row-label">' + t.cheapest + '</span>';
          html +=   '<span class="sv-row-value">' + fmt(ctFor(cheapestToday), lang) + ' ' + t.at + ' ' + formatHour(cheapestToday._dt) + 'u</span>';
          html += '</div>';
        }

        if (next6 && next6._dt.getTime() !== now.getTime()) {
          html += '<div class="sv-row">';
          html +=   '<span class="sv-row-label">' + t.cheapest_upcoming + '</span>';
          html +=   '<span class="sv-row-value">' + fmt(ctFor(next6), lang) + ' ' + t.at + ' ' + formatHour(next6._dt) + 'u</span>';
          html += '</div>';
        }
      }

      html += '</div>';
    }

    // Footer
    html += '<div class="sv-footer">';
    html +=   '<span class="sv-source">' + t.source + ': <a href="' + SITE_URL + '?utm_source=widget&utm_medium=embed&utm_campaign=sv-widget" target="_blank" rel="noopener">stroomvoorspeller.nl</a></span>';
    html +=   '<span class="sv-source">v' + VERSION + '</span>';
    html += '</div>';

    container.innerHTML = html;
    container.className = 'sv-widget' + (theme === 'dark' ? ' sv-dark' : '');
    container.style.borderColor = palette.border;

    // Toggle-knoppen: re-render met andere mode
    container.querySelectorAll('[data-sv-mode]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        render(container, prices, config, opts, btn.getAttribute('data-sv-mode'));
      });
    });
  }

  // ── Initialiseer ──────────────────────────────────────────────────────────

  function init() {
    var container = document.getElementById('sv-widget');
    if (!container) return;

    var opts = {
      supplier: container.getAttribute('data-supplier') || 'average',
      theme:    container.getAttribute('data-theme')    || 'light',
      lang:     container.getAttribute('data-lang')     || 'nl',
      compact:  container.getAttribute('data-compact')  || 'false',
    };

    injectStyles();
    container.innerHTML = '<div class="sv-loading">Laden…</div>';
    container.className = 'sv-widget';

    // Laad prices.json en config.json parallel
    Promise.all([
      fetch(DATA_URL).then(function (r) { return r.json(); }),
      fetch(CONFIG_URL).then(function (r) { return r.json(); }),
    ])
    .then(function (results) {
      render(container, results[0], results[1], opts);
    })
    .catch(function () {
      var t = i18n[opts.lang] || i18n.nl;
      container.innerHTML = '<div class="sv-loading">' + t.no_data + '</div>';
    });
  }

  // Start na DOM-ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

})();
