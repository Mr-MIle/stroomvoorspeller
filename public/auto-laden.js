/*
 * /auto-laden — laadplanner voor de elektrische auto.
 *
 * Zoekt tussen nu en de vertrektijd het goedkoopste moment om de accu van
 * "lading nu" naar "laden tot" te brengen. Twee manieren:
 *  - blok: één aaneengesloten blok (timer in auto of app)
 *  - los:  de losse goedkoopste kwartieren (slimme laadpaal)
 * Prijzen: prices_15m (kwartier) > prices (uur) > forecast (voorspelling).
 * Consumentenprijs = (EPEX + opslag + energiebelasting van dat jaar) x btw.
 *
 * Accu = bruikbare capaciteit, AC = max. laadvermogen van de boordlader,
 * beide uit ev-database.org (nagekeken 14 dec 2026; VW ID.3/ID.4 en Volvo
 * EX30/EX40 via zoekresultaten van ev-database.org, Fleet News, CarExpert en EVKX).
 */
(function () {
  "use strict";

  var AUTOS = [
    ["Audi", "Q4 e-tron 45", 77, 11],
    ["BMW", "i4 eDrive40", 81.3, 11],
    ["BMW", "iX1 eDrive20", 65.2, 11],
    ["BYD", "Atto 3 Evo (2026)", 74.8, 11],
    ["Ford", "Explorer Extended Range", 79, 11],
    ["Hyundai", "Ioniq 5 (84 kWh)", 80, 11],
    ["Hyundai", "Kona Electric (65 kWh)", 65.4, 11],
    ["Kia", "EV3 Long Range", 78, 11],
    ["Kia", "EV6 Long Range", 80, 11],
    ["Kia", "Niro EV", 64.8, 11],
    ["Mercedes-Benz", "EQA 250+", 70.5, 11],
    ["MG", "MG4 (64 kWh)", 61.7, 6.6],
    // Ariya: 7,4 kW 1-fase standaard, in NL vaak met 3-fase-lader (22 kW optie,
    // MY26 11 kW). Op een 3-fase-laadpaal laadt hij ~10,4-11 kW (praktijk Emile).
    // Wie alleen 1-fase heeft, kiest de laadpaal van 7,4 kW.
    ["Nissan", "Ariya 63", 63, 11],
    ["Nissan", "Ariya 87", 87, 11],
    ["Peugeot", "e-208 (50 kWh)", 46.3, 11],
    ["Peugeot", "e-2008 (54 kWh)", 50.8, 11],
    ["Polestar", "2 Long Range", 79, 11],
    ["Renault", "5 E-Tech (52 kWh)", 52, 11],
    ["Renault", "Megane E-Tech (60 kWh)", 60, 11],
    ["Skoda", "Elroq 85", 77, 11],
    ["Skoda", "Enyaq 85", 77, 11],
    ["Tesla", "Model 3 (2025 en later)", 79, 11],
    ["Tesla", "Model 3 Long Range", 75, 11],
    ["Tesla", "Model Y (standaard)", 60, 11],
    ["Tesla", "Model Y Long Range", 75, 11],
    ["Tesla", "Model Y Premium", 79, 11],
    ["Toyota", "bZ4X (2026)", 71, 11],
    ["Volkswagen", "ID.3 Pro (59 kWh)", 59, 11],
    ["Volkswagen", "ID.4 Pro (77 kWh)", 77, 11],
    ["Volvo", "EX30 Extended Range", 64, 11],
    ["Volvo", "EX40 / XC40 Extended Range", 79, 11]
  ];
  var VERLIES = 0.90;
  var TZ = "Europe/Amsterdam";
  var Q = 15 * 60 * 1000;
  var DAGEN = 4;
  var LS = { supplier: "sv.supplierId", auto: "sv.autoLaden" };

  var cfg = null, ruw = [], reeks = [], laatsteRes = null;

  // GoatCounter via tel.js (window.svTel): elke naam telt één keer per
  // paginabezoek, alleen na een echte klik of keuze, zonder ingevulde waarden.
  // Gebruik zelf ("rekentool-autoladen") telt tel.js al. Events:
  //   autoladen-merk-<merk>     welk merk (om te weten welke modellen we bijhouden)
  //   autoladen-eigen-accu      auto staat niet in de lijst
  //   autoladen-dag-<0..4>      hoe ver vooruit (2+ = met voorspelling)
  //   autoladen-paal-<kw>       laadvermogen thuis
  //   autoladen-slim / -timer   gekozen laadmanier
  //   autoladen-leverancier     eigen leverancier gekozen
  //   autoladen-tekort          niet genoeg tijd tot vertrek
  //   autoladen-grafiek         iemand bekijkt de grafiek (aanwijzen of tikken)
  function tel(naam) {
    naam = ("autoladen-" + naam).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-+$/, "").slice(0, 30);
    try { if (window.svTel) window.svTel(naam); } catch (e) {}
  }
  var $ = function (id) { return document.getElementById(id); };
  var gebruikt = false;
  ["input", "change", "click"].forEach(function (t) {
    document.addEventListener(t, function (e) { if (e.isTrusted && e.target.closest && e.target.closest("#form")) gebruikt = true; }, true);
  });

  // ---- opmaak ----
  var fmtCache = {};
  function fmt(t, o) {
    var k = JSON.stringify(o);
    if (!fmtCache[k]) fmtCache[k] = new Intl.DateTimeFormat("nl-NL", Object.assign({ timeZone: TZ }, o));
    return fmtCache[k].format(new Date(t));
  }
  var euro = function (v) { return "€ " + v.toFixed(2).replace(".", ","); };
  var ct = function (v) { return (v * 100).toFixed(1).replace(".", ","); };
  var komma = function (v, d) { return String(Math.round(v * Math.pow(10, d || 1)) / Math.pow(10, d || 1)).replace(".", ","); };
  var hm = function (t) { return fmt(t, { hour: "2-digit", minute: "2-digit" }); };
  var uurVan = function (t) { return +fmt(t, { hour: "numeric", hourCycle: "h23" }); };
  var isoDag = function (t) { return new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date(t)); };

  function dagWoord(t, vertrek) {
    var verschil = Math.round((Date.parse(isoDag(t)) - Date.parse(isoDag(Date.now()))) / 864e5);
    var u = uurVan(t);
    if (verschil === 0) return !vertrek && u >= 18 ? "vanavond" : "vandaag";
    if (verschil === 1) return !vertrek && u < 6 ? "vannacht" : "morgen";
    return fmt(t, { weekday: "long" });
  }
  function uurTekst(u) {
    var h = Math.floor(u), m = Math.round((u - h) * 4) * 15;
    if (m === 60) { h += 1; m = 0; }
    if (!h) return m + " minuten";
    return m ? h + " uur en " + m + " minuten" : h + " uur";
  }

  // ---- prijzen ----
  function leverancier() {
    var id = $("leverancier").value;
    return (cfg.suppliers || []).find(function (s) { return s.id === id; }) || { markup_per_kwh: 0.017 };
  }
  function ebVoor(t) {
    var jaren = (cfg.belasting_per_jaar || {}).jaren || {};
    var j = jaren[isoDag(t).slice(0, 4)];
    return j ? j.eb + (j.ode || 0) : cfg.taxes.energiebelasting_per_kwh;
  }
  function bouwReeks() {
    var opslag = leverancier().markup_per_kwh || 0, btw = cfg.taxes.btw_factor || 1.21;
    reeks = ruw.map(function (x) {
      return { t: x.t, eur: (x.mwh / 1000 + opslag + ebVoor(x.t)) * btw, est: x.est };
    });
  }
  function laad() {
    var v = "?nocache=" + Date.now();
    var get = function (f) { return fetch("/data/" + f + v).then(function (r) { if (!r.ok) throw new Error(f); return r.json(); }); };
    Promise.all([get("config.json"), get("prices.json"), get("forecast.json").catch(function () { return null; })])
      .then(function (d) {
        cfg = d[0];
        var p = d[1], f = d[2], m = new Map();
        (p.prices || []).forEach(function (x) { var t = Date.parse(x.time); for (var i = 0; i < 4; i++) m.set(t + i * Q, { mwh: x.price, est: false }); });
        (p.prices_15m || []).forEach(function (x) { m.set(Date.parse(x.time), { mwh: x.price, est: false }); });
        ((f && f.forecasts) || []).forEach(function (x) {
          var t = Date.parse(x.time);
          for (var i = 0; i < 4; i++) if (!m.has(t + i * Q) && Number.isFinite(x.predicted)) m.set(t + i * Q, { mwh: x.predicted, est: true });
        });
        ruw = Array.from(m.entries()).sort(function (a, b) { return a[0] - b[0]; })
          .map(function (e) { return { t: e[0], mwh: e[1].mwh, est: e[1].est }; });
        vulLeveranciers();
        bouwReeks();
        $("bron").textContent = "Prijzen bijgewerkt op " + fmt(Date.parse(p.generated_at), { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }) + ".";
        reken();
      })
      .catch(function () {
        $("antwoord").textContent = "De prijzen konden niet worden geladen. Probeer het over een paar minuten opnieuw.";
      });
  }
  function vulLeveranciers() {
    var sel = $("leverancier");
    (cfg.suppliers || []).forEach(function (s) {
      sel.add(new Option(s.id === "average" ? "gemiddelde leverancier" : s.name, s.id));
    });
    var bewaard = null;
    try { bewaard = localStorage.getItem(LS.supplier); } catch (e) {}
    sel.value = bewaard && (cfg.suppliers || []).some(function (s) { return s.id === bewaard; }) ? bewaard : (cfg.default_supplier || "average");
  }

  // ---- invoer ----
  var merkSel = $("merk"), modelSel = $("model");
  function vulMerken() {
    var merken = [];
    AUTOS.forEach(function (a) { if (merken.indexOf(a[0]) < 0) merken.push(a[0]); });
    merken.forEach(function (m) { merkSel.add(new Option(m, m)); });
    merkSel.add(new Option("Ander merk", "eigen"));
  }
  function vulModellen() {
    modelSel.innerHTML = "";
    AUTOS.forEach(function (a, i) { if (a[0] === merkSel.value) modelSel.add(new Option(a[1] + " · " + komma(a[2]) + " kWh", String(i))); });
    modelSel.add(new Option("Ander model: zelf invullen", "eigen"));
    if (merkSel.value === "eigen") modelSel.value = "eigen";
    modelSel.disabled = merkSel.value === "eigen";
  }
  function bouwDagen() {
    var g = $("dag");
    for (var d = 0; d <= DAGEN; d++) {
      var b = document.createElement("button");
      b.type = "button"; b.dataset.v = d;
      b.textContent = d === 0 ? "Vandaag" : d === 1 ? "Morgen" : fmt(Date.now() + d * 864e5, { weekday: "short", day: "numeric" });
      if (d === 1) { b.className = "on"; b.setAttribute("aria-pressed", "true"); } else b.setAttribute("aria-pressed", "false");
      g.appendChild(b);
    }
  }
  function chips(g) {
    g.addEventListener("click", function (e) {
      var b = e.target.closest("button"); if (!b) return;
      if (e.isTrusted) {
        if (g.id === "dag") tel("dag-" + b.dataset.v);
        if (g.id === "paal") tel("paal-" + String(b.dataset.v).replace(".", "-"));
        if (g.id === "modus") tel(b.dataset.m === "los" ? "slim" : "timer");
      }
      g.querySelectorAll("button").forEach(function (x) { var aan = x === b; x.classList.toggle("on", aan); x.setAttribute("aria-pressed", aan); });
      reken();
    });
  }
  var gekozen = function (g) { return g.querySelector("button.on"); };

  function vertrek() {
    var d = +gekozen($("dag")).dataset.v;
    var hhmm = ($("tijd").value || "07:30").split(":");
    var iso = isoDag(Date.now() + d * 864e5);
    var alsUtc = Date.parse(iso + "T" + hhmm[0].padStart(2, "0") + ":" + hhmm[1].padStart(2, "0") + ":00Z");
    var p = {};
    new Intl.DateTimeFormat("en-US", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
      .formatToParts(new Date(alsUtc)).forEach(function (x) { p[x.type] = x.value; });
    var offset = Date.parse(p.year + "-" + p.month + "-" + p.day + "T" + p.hour + ":" + p.minute + ":00Z") - alsUtc;
    return alsUtc - offset;
  }
  function pct(id, d) { var v = parseFloat(String($(id).value).replace(",", ".")); return Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : d; }

  function bewaar() {
    try {
      localStorage.setItem(LS.auto, JSON.stringify({ merk: merkSel.value, model: modelSel.value, accu: $("accu").value,
        doel: $("doel").value, paal: gekozen($("paal")).dataset.v, modus: gekozen($("modus")).dataset.m, tijd: $("tijd").value }));
    } catch (e) {}
  }
  function herstel() {
    var s = null;
    try { s = JSON.parse(localStorage.getItem(LS.auto) || "null"); } catch (e) {}
    if (!s) { merkSel.value = "Tesla"; vulModellen(); return; }
    merkSel.value = s.merk || "Tesla"; if (!merkSel.value) merkSel.value = "Tesla";
    vulModellen();
    if (s.model && Array.prototype.some.call(modelSel.options, function (o) { return o.value === s.model; })) modelSel.value = s.model;
    if (s.accu) $("accu").value = s.accu;
    if (s.doel) $("doel").value = s.doel;
    if (s.tijd) $("tijd").value = s.tijd;
    [["paal", "v", s.paal], ["modus", "m", s.modus]].forEach(function (x) {
      var b = $(x[0]).querySelector("[data-" + x[1] + '="' + x[2] + '"]');
      if (b) $(x[0]).querySelectorAll("button").forEach(function (y) { var aan = y === b; y.classList.toggle("on", aan); y.setAttribute("aria-pressed", aan); });
    });
  }

  // ---- rekenen ----
  function somBlok(win, n, kies, deel) {
    // kies = -1 voor goedkoopste, +1 voor duurste aaneengesloten blok
    // deel = welk deel van het laatste kwartier nog nodig is (0 tot 1)
    var best = null, bi = 0, sum = 0;
    for (var k = 0; k < win.length; k++) {
      sum += win[k].eur; if (k >= n) sum -= win[k - n].eur;
      var kosten = sum - (1 - deel) * win[k].eur;
      if (k >= n - 1 && (best === null || kies * (kosten - best) > 1e-12)) { best = kosten; bi = k - n + 1; }
    }
    var idx = []; for (var i = 0; i < n; i++) idx.push(bi + i);
    return idx;
  }

  function reken() {
    if (!cfg) return;
    var i = modelSel.value, eigen = i === "eigen";
    $("eigenVeld").hidden = !eigen;
    var accu = eigen ? Math.max(10, parseFloat($("accu").value) || 60) : AUTOS[+i][2];
    var autoKw = eigen ? 11 : AUTOS[+i][3];
    var kw = Math.min(+gekozen($("paal")).dataset.v, autoKw);
    var nu = pct("nu", 30), doel = pct("doel", 80);
    var modus = gekozen($("modus")).dataset.m;
    var nuT = Date.now(), eind = vertrek();
    var win = reeks.filter(function (s) { return s.t + Q > nuT && s.t < eind; });
    bewaar();

    if (doel <= nu) return leeg("Je accu zit al op of boven je doel. Laden is niet nodig.");
    if (eind <= nuT) return leeg("Dat moment is al voorbij. Kies een later tijdstip.");
    if (!win.length) return leeg("Voor dat moment hebben we nog geen prijzen. Kies een eerder tijdstip.");

    var kwhNet = (doel - nu) / 100 * accu / VERLIES;
    var perQ = kw * 0.25;
    var nodig = Math.ceil(kwhNet / perQ - 1e-9);
    var tekort = nodig > win.length;
    if (tekort) nodig = win.length;
    var rest = tekort ? perQ : kwhNet - (nodig - 1) * perQ;

    function kost(idx, los) {
      // losse kwartieren: het duurste krijgt het restdeel; een aaneengesloten blok eindigt met het restdeel
      var srt = idx.slice().sort(function (a, b) { return los ? win[b].eur - win[a].eur : b - a; });
      return srt.reduce(function (s, k, n) { return s + win[k].eur * (n === 0 ? rest : perQ); }, 0);
    }
    var direct = []; for (var k = 0; k < nodig; k++) direct.push(k);
    var slim = modus === "los"
      ? win.map(function (s, k) { return k; }).sort(function (a, b) { return win[a].eur - win[b].eur; }).slice(0, nodig).sort(function (a, b) { return a - b; })
      : somBlok(win, nodig, -1, rest / perQ);
    var duur = somBlok(win, nodig, 1, rest / perQ);
    var geladen = tekort ? nodig * perQ : kwhNet;

    toon({
      win: win, slim: slim, nu: nu, accu: accu, kw: kw, eind: eind, tekort: tekort, modus: modus, perQ: perQ,
      kSlim: kost(slim, modus === "los"), kDirect: kost(direct), kDuur: kost(duur), kwhNet: geladen,
      bereikt: tekort ? Math.min(100, nu + geladen * VERLIES / accu * 100) : doel,
      uren: kwhNet / kw
    });
  }

  function leeg(tekst) {
    $("antwoord").textContent = tekst; $("onder").textContent = ""; $("melding").hidden = true;
    ["kWinst", "kKost", "kKwh"].forEach(function (k) { $(k).textContent = "–"; });
    $("grafiek").innerHTML = ""; $("verg").innerHTML = ""; laatsteRes = null;
  }

  function toon(r) {
    var start = r.win[r.slim[0]].t, stop = r.win[r.slim[r.slim.length - 1]].t + Q;
    var vertrekTekst = dagWoord(r.eind, true) + " " + hm(r.eind);
    var a = $("antwoord");
    if (r.tekort) {
      a.innerHTML = '<span class="t">Begin meteen</span> met laden.';
    } else if (r.modus === "blok") {
      a.innerHTML = "Begin " + dagWoord(start) + ' om <span class="t">' + hm(start) + "</span>. Om " + hm(stop) + " zit je op " + Math.round(r.bereikt) + "%.";
    } else {
      a.innerHTML = 'Laat je laadpaal de <span class="t">' + r.slim.length + " goedkoopste kwartieren</span> kiezen tussen nu en " + vertrekTekst + ".";
    }
    $("onder").textContent = komma(r.kwhNet) + " kWh in ongeveer " + uurTekst(r.uren) + " bij " + komma(r.kw) + " kW, gemiddeld " + ct(r.kSlim / r.kwhNet) + " cent per kWh.";

    var m = $("melding"); m.hidden = true; m.classList.toggle("let", r.tekort);
    if (r.tekort) {
      if (gebruikt) tel("tekort");
      m.hidden = false;
      m.textContent = "Je hebt " + uurTekst(r.uren) + " nodig, maar tot je vertrek is er minder tijd. Begin meteen, dan zit je rond " + Math.round(r.bereikt) + "%.";
    } else if (r.slim.some(function (k) { return r.win[k].est; })) {
      m.hidden = false;
      m.textContent = "Dit laadmoment valt (deels) na morgen 24:00. Daar rekenen we met onze voorspelling. Kijk na 13:00 de dag ervoor nog even of het klopt.";
    }
    $("kWinst").textContent = euro(r.tekort ? 0 : Math.max(0, r.kDirect - r.kSlim));
    $("kKost").textContent = euro(r.kSlim);
    $("kKwh").textContent = komma(r.kwhNet) + " kWh";
    laatsteRes = r;
    teken(r);
    vergelijk(r);
  }

  // ---- grafiek ----
  function teken(r) {
    var svg = $("grafiek");
    var W = Math.max(300, Math.round(svg.getBoundingClientRect().width) || 720);
    var H = W < 500 ? 220 : 260, L = 32, R = 38, T = 22, B = 30;
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    var n = r.win.length, bw = (W - L - R) / n;
    var vals = r.win.map(function (s) { return s.eur; });
    var lo = Math.min(0, Math.min.apply(null, vals)), hi = Math.max.apply(null, vals) * 1.08;
    var y = function (v) { return T + (H - T - B) * (1 - (v - lo) / (hi - lo)); };
    var yP = function (p) { return T + (H - T - B) * (1 - p / 100); };
    var kies = new Set(r.slim);
    var o = '<defs><pattern id="voorsp" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">' +
      '<rect width="5" height="5" fill="var(--c-border)"/><line x1="0" y1="0" x2="0" y2="5" stroke="var(--c-border-strong)" stroke-width="2"/></pattern></defs>';

    var stap = hi - lo > 0.5 ? 0.1 : 0.05;
    for (var v = Math.ceil(lo / stap) * stap; v <= hi + 1e-9; v += stap) {
      o += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + y(v) + '" y2="' + y(v) + '" stroke="var(--c-border)"/>';
      o += '<text x="' + (L - 6) + '" y="' + (y(v) + 4) + '" text-anchor="end" font-size="12" fill="var(--c-text-mute)">' + Math.round(v * 100) + "</text>";
    }
    o += '<text x="' + (L - 6) + '" y="' + (T - 8) + '" text-anchor="end" font-size="12" fill="var(--c-text-mute)">cent</text>';
    o += '<text x="' + (W - R + 5) + '" y="' + (T - 8) + '" font-size="12" fill="var(--c-accent)">accu</text>';
    [0, 50, 100].forEach(function (p) { o += '<text x="' + (W - R + 5) + '" y="' + (yP(p) + 4) + '" font-size="12" fill="var(--c-accent)">' + p + "%</text>"; });

    r.win.forEach(function (s, k) {
      var x = L + k * bw, top = y(Math.max(0, s.eur)), bot = y(Math.min(0, s.eur));
      var fill = kies.has(k) ? "var(--c-cheap-fill)" : s.est ? "url(#voorsp)" : "var(--c-border-strong)";
      o += '<rect x="' + (x + bw * 0.08) + '" y="' + top + '" width="' + Math.max(1, bw * 0.84) + '" height="' + Math.max(1, bot - top) + '" rx="' + Math.min(2, bw / 4) + '" fill="' + fill + '"/>';
    });

    var stapUur = [1, 2, 3, 6, 12, 24].find(function (u) { return u * 4 * bw >= 46; }) || 24;
    r.win.forEach(function (s, k) {
      var h = uurVan(s.t), min = +fmt(s.t, { minute: "numeric" }), x = L + k * bw;
      if (h === 0 && min === 0) {
        o += '<line x1="' + x + '" x2="' + x + '" y1="' + (T - 4) + '" y2="' + (H - B) + '" stroke="var(--c-text-mute)" stroke-dasharray="3 3" opacity=".6"/>';
        o += '<text x="' + (x + 4) + '" y="' + (T + 6) + '" font-size="12" font-weight="600" fill="var(--c-text-soft)">' + fmt(s.t, { weekday: "short" }) + "</text>";
      }
      if (min === 0 && h % stapUur === 0) o += '<text x="' + x + '" y="' + (H - B + 16) + '" text-anchor="middle" font-size="12" fill="var(--c-text-mute)">' + String(h).padStart(2, "0") + ":00</text>";
    });

    var soc = r.nu, pts = [L + "," + yP(soc)], stijg = r.perQ * VERLIES / r.accu * 100;
    r.win.forEach(function (s, k) {
      if (kies.has(k)) soc = Math.min(r.bereikt, soc + stijg);
      pts.push((L + (k + 1) * bw) + "," + yP(soc));
    });
    o += '<polyline points="' + pts.join(" ") + '" fill="none" stroke="var(--c-accent)" stroke-width="2.5" stroke-linejoin="round"/>';
    o += '<line x1="' + (W - R) + '" x2="' + (W - R) + '" y1="' + (T - 4) + '" y2="' + (H - B) + '" stroke="var(--c-coral)" stroke-width="2"/>';
    o += '<text x="' + (W - R - 4) + '" y="' + (H - B - 6) + '" text-anchor="end" font-size="12" font-weight="600" fill="var(--c-coral)">vertrek ' + hm(r.eind) + "</text>";
    o += '<text x="' + (L + 4) + '" y="' + (H - B - 6) + '" font-size="12" font-weight="600" fill="var(--c-text-soft)">nu</text>';
    o += '<rect class="raak" x="' + L + '" y="' + T + '" width="' + (W - L - R) + '" height="' + (H - T - B) + '" fill="transparent"/>';
    svg.innerHTML = o;

    var tip = $("tip");
    var raak = svg.querySelector(".raak");
    function beweeg(ev) {
      var box = svg.getBoundingClientRect();
      var px = ev.clientX - box.left;
      var k = Math.floor(((px / box.width) * W - L) / bw);
      if (k < 0 || k >= n) { tip.style.display = "none"; return; }
      var s = r.win[k];
      tip.style.display = "block";
      tip.style.left = px + "px";
      tip.style.top = (y(Math.max(0, s.eur)) / H) * box.height + "px";
      tip.textContent = fmt(s.t, { weekday: "short" }) + " " + hm(s.t) + " · " + ct(s.eur) + " cent" + (s.est ? " (voorspeld)" : "") + (kies.has(k) ? " · laden" : "");
    }
    raak.addEventListener("pointerenter", function () { tel("grafiek"); });
    raak.addEventListener("pointermove", beweeg);
    raak.addEventListener("pointerdown", beweeg);
    raak.addEventListener("pointerleave", function () { tip.style.display = "none"; });
  }

  function vergelijk(r) {
    var rijen = [
      [r.modus === "los" ? "Slimme laadpaal" : "Op het beste moment", r.kSlim, true],
      ["Meteen laden", r.kDirect, false],
      ["Op het duurste moment", r.kDuur, false]
    ];
    var max = Math.max.apply(null, rijen.map(function (x) { return x[1]; })) || 1;
    $("verg").innerHTML = rijen.map(function (x) {
      return '<div class="verg-rij"><span>' + x[0] + '</span><div><div class="verg-balk' + (x[2] ? " best" : "") + '" style="width:' +
        Math.max(3, x[1] / max * 100) + '%"></div></div><b>' + euro(x[1]) + "</b></div>";
    }).join("");
  }

  // ---- start ----
  vulMerken();
  bouwDagen();
  herstel();
  chips($("dag")); chips($("paal")); chips($("modus"));
  merkSel.addEventListener("change", function (e) {
    if (e.isTrusted) tel(merkSel.value === "eigen" ? "eigen-accu" : "merk-" + merkSel.value);
    vulModellen(); reken();
  });
  modelSel.addEventListener("change", function (e) { if (e.isTrusted && modelSel.value === "eigen") tel("eigen-accu"); });
  ["model", "nu", "doel", "tijd", "accu"].forEach(function (id) { $(id).addEventListener("input", reken); });
  $("leverancier").addEventListener("change", function (e) {
    if (e.isTrusted) tel("leverancier");
    try { localStorage.setItem(LS.supplier, $("leverancier").value); } catch (e) {}
    bouwReeks(); reken();
  });
  var rt = null;
  window.addEventListener("resize", function () { clearTimeout(rt); rt = setTimeout(function () { if (laatsteRes) teken(laatsteRes); }, 150); });
  laad();
})();
