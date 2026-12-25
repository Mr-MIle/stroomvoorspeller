/*
 * /europa — stroomkaart van Europa voor vandaag.
 * Leest /data/europa.json (scripts/fetch_europa.mjs, elk uur) en
 * /data/europa-kaart.json (scripts/build_europa_kaart.mjs, eenmalig).
 * Geen bibliotheken: de kaart is vooraf geprojecteerd tot SVG-paden.
 */
(function () {
  "use strict";

  var NS = "http://www.w3.org/2000/svg";
  var SLOT_MS = 15 * 60 * 1000;

  // Ankerpunten (lon, lat) voor de stroomlijnen: waar de verbinding ongeveer aan land komt.
  // De lijnen eindigen op de rand van Nederland, zodat het prijslabel van NL vrij blijft.
  // krom: hoe sterk de lijn buigt; label: waar het MW-label staat (0 = buurland, 1 = NL).
  // cap: capaciteit in MW, bepaalt hoe breed de buis is. Alleen de drie kabels hebben een
  // vaste capaciteit (kabel: true), dus alleen daar tonen we "% vol". België en Duitsland
  // vallen onder flow-based marktkoppeling: de ruimte op die grenzen verschilt per uur.
  // Daar is cap alleen een maat voor de tekening (ongeveer het gewone maximum).
  var ANKERS = {
    BE: { van: [4.2, 50.55], naar: [4.9, 51.45], krom: -0.12, label: 0.3, cap: 3400 },
    DE: { van: [9.2, 51.0], naar: [6.75, 52.0], krom: 0.1, label: 0.3, cap: 5000 },
    GB: { van: [-0.6, 51.75], naar: [4.05, 51.95], krom: 0.12, label: 0.35, cap: 1000, kabel: true },  // BritNed: Isle of Grain - Maasvlakte
    NO: { van: [6.9, 58.6], naar: [6.55, 53.5], krom: -0.1, label: 0.25, cap: 700, kabel: true },      // NorNed: Feda - Eemshaven
    DK: { van: [8.9, 55.9], naar: [6.95, 53.45], krom: 0.18, label: 0.35, cap: 700, kabel: true }      // COBRAcable: Endrup - Eemshaven
  };
  var IMPORT_KLEUR = "#8fb4ff", EXPORT_KLEUR = "#FFC83D";

  // De vijf verbindingen van Nederland, in vaste volgorde.
  var GRENS_NAAM = { BE: "België", DE: "Duitsland", GB: "Groot-Brittannië", NO: "Noorwegen", DK: "Denemarken" };

  // Prijsschaal in ct/kWh (kale beursprijs = EUR/MWh / 10).
  var SCHAAL = [
    { tot: 0, kleur: "#7048e8", label: "≤ 0" },
    { tot: 5, kleur: "#2BC48A", label: "0–5" },
    { tot: 10, kleur: "#9fdcb9", label: "5–10" },
    { tot: 15, kleur: "#FFC83D", label: "10–15" },
    { tot: 20, kleur: "#FF9A4D", label: "15–20" },
    { tot: 25, kleur: "#FF6B5B", label: "20–25" },
    { tot: Infinity, kleur: "#c13628", label: "> 25" }
  ];

  var BRON_LABEL = {
    wind: "Wind", zon: "Zon", water: "Water", kern: "Kern",
    gas: "Gas", kolen: "Kolen", bio: "Biomassa e.d.", overig: "Overig"
  };
  var BRON_KLEUR = {
    wind: "#4a90d9", zon: "#FFC83D", water: "#2bb3c4", kern: "#8b6fd6",
    gas: "#e07b53", kolen: "#5b5b66", bio: "#6aa84f", overig: "#a7adbf"
  };

  var el = function (id) { return document.getElementById(id); };
  var data, kaart, proj, slot = 0, gekozen = "NL", speelTimer = null;
  var volBox, zoomBox, huidigBox, k = 1, zoomAnimatie = null;

  function svgEl(naam, attrs) {
    var e = document.createElementNS(NS, naam);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }

  // Zelfde projectie als build_europa_kaart.mjs.
  function projecteer(lon, lat) {
    var r = Math.PI / 180, l0 = proj.lon0 * r, p0 = proj.lat0 * r;
    var lam = lon * r, phi = lat * r;
    var k = Math.sqrt(2 / (1 + Math.sin(p0) * Math.sin(phi) + Math.cos(p0) * Math.cos(phi) * Math.cos(lam - l0)));
    var x = k * Math.cos(phi) * Math.sin(lam - l0);
    var y = -k * (Math.cos(p0) * Math.sin(phi) - Math.sin(p0) * Math.cos(phi) * Math.cos(lam - l0));
    return [(x - proj.minx) * proj.scale, (y - proj.miny) * proj.scale];
  }

  function ct(eurMwh) { return eurMwh / 10; }
  function fmtCt(eurMwh) {
    if (eurMwh === null || eurMwh === undefined) return "–";
    return ct(eurMwh).toLocaleString("nl-NL", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  }
  function fmtMw(mw) {
    if (mw === null || mw === undefined) return "–";
    if (Math.abs(mw) >= 1000) return (mw / 1000).toLocaleString("nl-NL", { maximumFractionDigits: 1 }) + " GW";
    return Math.round(mw).toLocaleString("nl-NL") + " MW";
  }
  function kleurVoor(eurMwh) {
    if (eurMwh === null || eurMwh === undefined) return null;
    var c = ct(eurMwh);
    for (var i = 0; i < SCHAAL.length; i++) if (c <= SCHAAL[i].tot) return SCHAAL[i].kleur;
    return SCHAAL[SCHAAL.length - 1].kleur;
  }
  function tijdVan(i) {
    var d = new Date(Date.parse(data.start) + i * SLOT_MS);
    return d.toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Amsterdam" });
  }
  // Laatste bekende waarde tot en met slot i (gemeten cijfers lopen ~1 uur achter).
  function totEnMet(arr, i) {
    if (!arr) return { v: null, i: -1 };
    for (var j = Math.min(i, arr.length - 1); j >= 0; j--) if (arr[j] !== null) return { v: arr[j], i: j };
    return { v: null, i: -1 };
  }
  function nuSlot() {
    var i = Math.floor((Date.now() - Date.parse(data.start)) / SLOT_MS);
    return Math.max(0, Math.min(data.kwartieren - 1, i));
  }

  // ------------------------------------------------------------ kaart

  var landPaden = {}, prijsLabels = {}, stroomLagen = {};

  function tekenKaart() {
    var svg = el("eu-kaart");
    volBox = kaart.viewBox.split(" ").map(Number);
    // Zoom rond Nederland: zelfde verhouding als de hele kaart, zodat de hoogte niet verspringt.
    var w = projecteer(14, 53.5)[0] - projecteer(-2.5, 53.5)[0];
    var h = w * volBox[3] / volBox[2];
    var mid = projecteer(5.6, 53.6);
    zoomBox = [mid[0] - w / 2, mid[1] - h / 2, w, h];
    zetBox(zoomBox);
    var gLand = svgEl("g", { "class": "eu-landen" });
    var gStroom = svgEl("g", { "class": "eu-stromen" });
    var gLabel = svgEl("g", { "class": "eu-labels", "aria-hidden": "true" });

    Object.keys(kaart.landen).forEach(function (code) {
      var l = kaart.landen[code];
      var metData = !!data.landen[code];
      var p = svgEl("path", { d: l.d, "class": "eu-land" + (metData ? " eu-land-data" : "") + (code === "NL" ? " eu-land-nl" : "") });
      if (metData) {
        p.setAttribute("tabindex", "0");
        p.setAttribute("role", "button");
        p.setAttribute("aria-label", data.landen[code].naam);
        p.addEventListener("click", function () { kies(code); });
        p.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); kies(code); } });
      }
      landPaden[code] = p;
      gLand.appendChild(p);
    });
    // NL bovenop, zodat de dikke rand niet onder buurlanden verdwijnt.
    if (landPaden.NL) gLand.appendChild(landPaden.NL);

    // Labelposities: een paar handmatige correcties voor landen met verre eilanden of rare vormen.
    var LABEL_LONLAT = { NO: [9.0, 61.0], SE: [15.0, 61.5], FI: [26.0, 62.5], GB: [-1.8, 52.6], FR: [2.4, 46.8], DK: [9.2, 56.1], IT: [11.5, 44.6], GR: [22.0, 39.6], HR: [16.0, 45.5], NL: [5.5, 52.5], BE: [5.1, 50.2] };  // BE: uit de weg van de buis naar België
    Object.keys(data.landen).forEach(function (code) {
      if (!kaart.landen[code] || code === "LU") return;
      var xy = LABEL_LONLAT[code] ? projecteer(LABEL_LONLAT[code][0], LABEL_LONLAT[code][1]) : [kaart.landen[code].x, kaart.landen[code].y];
      var t = svgEl("text", { x: xy[0].toFixed(1), y: xy[1].toFixed(1), "class": "eu-prijs" + (code === "NL" ? " eu-prijs-nl" : "") });
      gLabel.appendChild(t);
      prijsLabels[code] = t;
    });

    // Stroombuizen: per grens een donkere buis (capaciteit), een gekleurde vulling (wat er
    // nu doorgaat), een pijlpunt aan het eind en een glans die met de stroom meeloopt.
    Object.keys(ANKERS).forEach(function (code) {
      var k = maakKromme(ANKERS[code]);
      var g = svgEl("g", { "class": "eu-stroom" });
      var laag = {
        g: g, k: k,
        rand: svgEl("path", { d: k.d, "class": "eu-buis-rand" }),
        buis: svgEl("path", { d: k.d, "class": "eu-buis" }),
        vul: svgEl("path", { "class": "eu-vul" }),
        glans: svgEl("path", { "class": "eu-glans" }),
        kop: svgEl("path", { "class": "eu-kop" }),
        pil: svgEl("rect", { "class": "eu-pil" }),
        label: svgEl("text", { "class": "eu-stroom-label" })
      };
      ["rand", "buis", "vul", "glans", "kop", "pil", "label"].forEach(function (n) { g.appendChild(laag[n]); });
      gStroom.appendChild(g);
      stroomLagen[code] = laag;
    });

    svg.appendChild(gLand);
    svg.appendChild(gStroom);
    svg.appendChild(gLabel);
  }

  function werkKaartBij() {
    Object.keys(landPaden).forEach(function (code) {
      var l = data.landen[code];
      var p = landPaden[code];
      var prijs = l && l.prijs ? l.prijs[slot] : null;
      var k = kleurVoor(prijs);
      p.style.fill = k || "";
      p.classList.toggle("eu-land-geen", !!l && !k);
      p.classList.toggle("eu-land-gekozen", code === gekozen);
    });
    Object.keys(prijsLabels).forEach(function (code) {
      var l = data.landen[code];
      var prijs = l.prijs ? l.prijs[slot] : null;
      prijsLabels[code].textContent = prijs === null ? "" : fmtCt(prijs);
    });
    werkStromenOpKaartBij();
  }

  // ------------------------------------------------------------ stroombuizen

  // Kwadratische kromme van buurland (t = 0) naar NL (t = 1), in kaarteenheden, met een
  // lengtetabel zodat we op afstand langs de kromme kunnen rekenen.
  function maakKromme(a) {
    var p0 = projecteer(a.van[0], a.van[1]), p1 = projecteer(a.naar[0], a.naar[1]);
    var dx = p1[0] - p0[0], dy = p1[1] - p0[1];
    var c = [(p0[0] + p1[0]) / 2 - dy * a.krom, (p0[1] + p1[1]) / 2 + dx * a.krom];
    function punt(t) {
      var u = 1 - t;
      return [u * u * p0[0] + 2 * u * t * c[0] + t * t * p1[0], u * u * p0[1] + 2 * u * t * c[1] + t * t * p1[1]];
    }
    function raak(t) {
      var x = 2 * (1 - t) * (c[0] - p0[0]) + 2 * t * (p1[0] - c[0]);
      var y = 2 * (1 - t) * (c[1] - p0[1]) + 2 * t * (p1[1] - c[1]);
      var l = Math.sqrt(x * x + y * y) || 1;
      return [x / l, y / l];
    }
    var N = 100, tabel = [0], vorig = p0;
    for (var i = 1; i <= N; i++) {
      var p = punt(i / N);
      tabel.push(tabel[i - 1] + Math.sqrt((p[0] - vorig[0]) * (p[0] - vorig[0]) + (p[1] - vorig[1]) * (p[1] - vorig[1])));
      vorig = p;
    }
    function tOpAfstand(d) {
      d = Math.max(0, Math.min(tabel[N], d));
      var lo = 0, hi = N;
      while (hi - lo > 1) { var m = (lo + hi) >> 1; if (tabel[m] < d) lo = m; else hi = m; }
      return (lo + (d - tabel[lo]) / ((tabel[hi] - tabel[lo]) || 1)) / N;
    }
    return { p0: p0, p1: p1, punt: punt, raak: raak, L: tabel[N], tOpAfstand: tOpAfstand,
      d: "M" + p0.join(",") + "Q" + c.join(",") + " " + p1.join(",") };
  }

  // Stuk van de kromme tussen t0 en t1 als pad (t0 > t1 mag: dan loopt het pad terug).
  function deelPad(k, t0, t1) {
    var d = "";
    for (var i = 0; i <= 40; i++) {
      var p = k.punt(t0 + (t1 - t0) * i / 40);
      d += (i ? "L" : "M") + p[0].toFixed(2) + "," + p[1].toFixed(2);
    }
    return d;
  }

  // Kaarteenheden per schermpixel. Buis, pijlpunt en labels houden zo dezelfde
  // schermmaat, ook tijdens het zoomen.
  function perPixel() {
    var breed = el("eu-kaart").getBoundingClientRect().width;
    return huidigBox[2] / (breed > 0 ? breed : 600);
  }

  // Ruwe schatting van een tekstvak, om botsingen met prijslabels te vermijden.
  function tekstVak(x, y, tekst, f, regels) {
    var b = tekst.length * f * 0.58;
    return { x0: x - b / 2, x1: x + b / 2, y0: y - f * 0.6, y1: y + f * 0.6 + (regels - 1) * f * 1.1 };
  }
  function overlapt(a, b) { return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1; }

  function werkStromenOpKaartBij() {
    var px = perPixel();
    var fLabel = 11.5 * px, fPct = 9.5 * px;
    // Op "Heel Europa" is de kaart rond NL klein: buizen smaller, en een label dat nergens
    // vrij past laten we weg (het staat ook in het lijstje naast de kaart).
    var uitgezoomd = Math.min(1, Math.pow(zoomBox[2] / huidigBox[2], 0.7));
    var bezet = Object.keys(prijsLabels).filter(function (c) { return prijsLabels[c].textContent; }).map(function (c) {
      var t = prijsLabels[c], f = (c === "NL" ? 13 : 11) * px;
      return tekstVak(+t.getAttribute("x"), +t.getAttribute("y"), t.textContent, f, 1);
    });
    // De buizen zelf zijn ook obstakels voor de labels: punten langs elke zichtbare buis.
    var buisPunten = [];
    Object.keys(stroomLagen).forEach(function (code) {
      if (totEnMet(data.stromen[code], slot).v === null) return;
      var k = stroomLagen[code].k, rb = ((2 + ANKERS[code].cap / 760) * uitgezoomd + 3) * px;
      for (var i = 0; i <= 30; i++) { var p = k.punt(i / 30); buisPunten.push({ x0: p[0] - rb, x1: p[0] + rb, y0: p[1] - rb, y1: p[1] + rb }); }
    });

    Object.keys(stroomLagen).forEach(function (code) {
      var s = stroomLagen[code], k = s.k, a = ANKERS[code];
      var mw = totEnMet(data.stromen[code], slot).v;
      s.glansAan = false;
      if (mw === null) { s.g.style.display = "none"; return; }
      s.g.style.display = "";

      var abs = Math.abs(mw), naarNl = mw > 0, stroomt = abs >= 1;
      var buisPx = (4 + a.cap / 380) * uitgezoomd;                    // 700 MW ≈ 6 px, 5000 MW ≈ 17 px
      var vulPx = Math.max(2, buisPx * Math.min(1, abs / a.cap));
      s.rand.style.strokeWidth = (buisPx + 3) + "px";
      s.buis.style.strokeWidth = buisPx + "px";
      ["vul", "kop", "glans"].forEach(function (n) { s[n].style.display = stroomt ? "" : "none"; });

      if (stroomt) {
        // De vulling stopt waar de pijlpunt begint; de punt eindigt op het eind van de buis.
        var kop = Math.max(9 * Math.sqrt(uitgezoomd), buisPx * 0.9) * px;
        var dVul = naarNl ? deelPad(k, 0, k.tOpAfstand(k.L - kop)) : deelPad(k, 1, k.tOpAfstand(kop));
        s.vul.setAttribute("d", dVul);
        s.vul.style.strokeWidth = vulPx + "px";
        var tip = naarNl ? k.p1 : k.p0, r = naarNl ? k.raak(1) : k.raak(0);
        if (!naarNl) r = [-r[0], -r[1]];
        var n = [-r[1], r[0]], hb = Math.max(vulPx * 1.25, 6 * Math.sqrt(uitgezoomd)) * px;
        var bx = tip[0] - r[0] * kop, by = tip[1] - r[1] * kop;
        s.kop.setAttribute("d", "M" + tip[0].toFixed(2) + "," + tip[1].toFixed(2) +
          "L" + (bx + n[0] * hb).toFixed(2) + "," + (by + n[1] * hb).toFixed(2) +
          "L" + (bx - n[0] * hb).toFixed(2) + "," + (by - n[1] * hb).toFixed(2) + "Z");
        [s.vul, s.kop].forEach(function (e) {
          e.classList.toggle("eu-import", naarNl);
          e.classList.toggle("eu-export", !naarNl);
        });
        // Glans: een lichte streep van 18 px die elke 110 px terugkomt, in kaarteenheden
        // omdat hij met stroke-dashoffset beweegt.
        s.glans.setAttribute("d", dVul);
        s.glans.setAttribute("stroke-width", (Math.max(1.2, vulPx * 0.45) * px).toFixed(3));
        s.glans.setAttribute("stroke-dasharray", (18 * px).toFixed(3) + " " + (92 * px).toFixed(3));
        s.periode = 110 * px;
        s.px = px;
        s.glansAan = true;
      }

      // Label naast de buis, aan de buitenkant van de bocht. Botst het met een prijslabel,
      // dan schuiven we het langs de buis of naar de andere kant.
      // Eén regel in een donker pilletje: "624 MW" en, bij de kabels, klein en gedempt "89%".
      var hoofd = stroomt ? fmtMw(abs) : "0 MW";
      var pct = a.kabel && stroomt ? Math.round(abs / a.cap * 100) + "%" : "";
      var halfB = (hoofd.length * fLabel * 0.6 + (pct ? 4 * px + pct.length * fPct * 0.6 : 0)) / 2 + 6 * px;
      var halfH = fLabel * 0.6 + 3 * px;
      var midOmlaag = 0;
      var tekstVakPil = function (x, y) { return { x0: x - halfB, x1: x + halfB, y0: y - halfH, y1: y + halfH }; };
      var gekozenPos = null;
      var kanten = [a.krom >= 0 ? -1 : 1, a.krom >= 0 ? 1 : -1];
      var tWaarden = [a.label, a.label + 0.15, a.label - 0.12, a.label + 0.3];
      var plek = function (t, kant) {
        var lp = k.punt(t), rt = k.raak(t), n = [-rt[1] * kant, rt[0] * kant];
        // Zo ver opzij dat het hele tekstblok naast de buis valt, ook bij een schuine buis.
        var afstand = (buisPx / 2 + 6) * px + halfB * Math.abs(n[0]) + halfH * Math.abs(n[1]);
        var x = lp[0] + n[0] * afstand, y = lp[1] + n[1] * afstand - midOmlaag;
        return { x: x, y: y, vak: tekstVakPil(x, y) };
      };
      for (var ki = 0; ki < kanten.length && !gekozenPos; ki++) {
        for (var ti = 0; ti < tWaarden.length && !gekozenPos; ti++) {
          var kand = plek(Math.max(0.12, Math.min(0.85, tWaarden[ti])), kanten[ki]);
          var vrij = !bezet.some(function (b) { return overlapt(kand.vak, b); }) &&
            !buisPunten.some(function (b) { return overlapt(kand.vak, b); });
          if (vrij) gekozenPos = kand;
        }
      }
      var verbergen = !gekozenPos && uitgezoomd < 0.95;
      if (!gekozenPos) gekozenPos = plek(a.label, kanten[0]);
      if (!verbergen) bezet.push(gekozenPos.vak);
      s.label.textContent = "";
      s.pil.style.display = verbergen ? "none" : "";
      if (verbergen) return;
      s.label.setAttribute("x", gekozenPos.x.toFixed(2));
      s.label.setAttribute("y", gekozenPos.y.toFixed(2));
      s.label.setAttribute("font-size", fLabel.toFixed(3));
      var tHoofd = document.createElementNS(NS, "tspan");
      tHoofd.textContent = hoofd;
      s.label.appendChild(tHoofd);
      if (pct) {
        var tPct = document.createElementNS(NS, "tspan");
        tPct.setAttribute("class", "eu-stroom-pct");
        tPct.setAttribute("dx", (4 * px).toFixed(3));
        tPct.setAttribute("font-size", fPct.toFixed(3));
        tPct.textContent = pct;
        s.label.appendChild(tPct);
      }
      // Pilletje precies om de tekst heen.
      var bb;
      // Firefox gooit een fout zolang de kaart nog verborgen is; start() tekent daarna opnieuw.
      try { bb = s.label.getBBox(); } catch (e) { return; }
      var padX = 6 * px, padY = 2.5 * px;
      s.pil.setAttribute("x", (bb.x - padX).toFixed(3));
      s.pil.setAttribute("y", (bb.y - padY).toFixed(3));
      s.pil.setAttribute("width", (bb.width + 2 * padX).toFixed(3));
      s.pil.setAttribute("height", (bb.height + 2 * padY).toFixed(3));
      s.pil.setAttribute("rx", ((bb.height + 2 * padY) / 2).toFixed(3));
    });
  }

  // Eén animatielus voor alle glansstrepen: vaste snelheid van 40 px per seconde, los van
  // het aantal MW. Zo springt er niets als de tijdschuif een ander kwartier kiest.
  function glansLus(tijd) {
    Object.keys(stroomLagen).forEach(function (code) {
      var s = stroomLagen[code];
      if (!s.glansAan) return;
      s.glans.setAttribute("stroke-dashoffset", (-((tijd / 1000) * 40 * s.px) % s.periode).toFixed(3));
    });
    requestAnimationFrame(glansLus);
  }

  // ------------------------------------------------------------ panelen

  function werkKopBij() {
    var nl = data.landen.NL;
    var prijsNl = nl.prijs ? nl.prijs[slot] : null;
    el("eu-tijd").textContent = tijdVan(slot) + (slot === nuSlot() ? " (nu)" : "");
    el("eu-nl-prijs").textContent = prijsNl === null ? "–" : fmtCt(prijsNl) + " ct";

    // Netto: het laatste kwartier (tot en met slot) waarop álle grenzen gemeten zijn,
    // zodat we geen metingen van verschillende tijdstippen optellen. Altijd over de vijf
    // vaste grenzen: een grens zonder enige meting vandaag tellen we niet mee, maar dat
    // zeggen we er dan wel bij, anders lijkt de som compleet.
    var grenzen = Object.keys(GRENS_NAAM).filter(function (c) { return data.stromen[c]; });
    var ontbreekt = Object.keys(GRENS_NAAM).filter(function (c) { return !data.stromen[c]; });
    var zonder = ontbreekt.length
      ? " (zonder " + ontbreekt.map(function (c) { return (data.grenzen && data.grenzen[c] && data.grenzen[c].kabel) || GRENS_NAAM[c]; }).join(", ") + ")"
      : "";
    var som = null, laatste = -1;
    for (var j = slot; j >= 0 && grenzen.length; j--) {
      var compleet = grenzen.every(function (c) { return data.stromen[c][j] !== null && data.stromen[c][j] !== undefined; });
      if (compleet) {
        laatste = j;
        som = grenzen.reduce(function (a, c) { return a + data.stromen[c][j]; }, 0);
        break;
      }
    }
    var netEl = el("eu-nl-netto"), netNoot = el("eu-nl-netto-noot");
    if (som === null) {
      netEl.textContent = "–";
      netEl.className = "eu-stat-waarde";
      netNoot.textContent = "nog geen meting";
    } else {
      netEl.textContent = fmtMw(Math.abs(som));
      netNoot.textContent = (som >= 0 ? "netto import" : "netto export") + (laatste < slot ? " (gemeten " + tijdVan(laatste) + ")" : "") + zonder;
      netEl.className = "eu-stat-waarde " + (som >= 0 ? "eu-tekst-import" : "eu-tekst-export");
    }

    var lijst = Object.keys(data.landen).filter(function (c) { return data.landen[c].prijs && data.landen[c].prijs[slot] !== null && c !== "LU"; });
    lijst.sort(function (a, b) { return data.landen[a].prijs[slot] - data.landen[b].prijs[slot]; });
    if (lijst.length) {
      var lo = lijst[0], hi = lijst[lijst.length - 1];
      el("eu-goedkoopst").textContent = data.landen[lo].naam;
      el("eu-goedkoopst-noot").textContent = fmtCt(data.landen[lo].prijs[slot]) + " ct/kWh";
      el("eu-duurst").textContent = data.landen[hi].naam;
      el("eu-duurst-noot").textContent = fmtCt(data.landen[hi].prijs[slot]) + " ct/kWh";
      var rang = lijst.indexOf("NL");
      el("eu-nl-rang").textContent = rang >= 0 ? "plek " + (rang + 1) + " van " + lijst.length + " (1 = goedkoopst)" : "";
    }
  }

  function werkStromenBij() {
    var ul = el("eu-stromen-lijst");
    ul.innerHTML = "";
    var namen = GRENS_NAAM;
    Object.keys(namen).forEach(function (c) {
      var r = totEnMet(data.stromen[c], slot);
      var li = document.createElement("li");
      var kabel = data.grenzen && data.grenzen[c] && data.grenzen[c].kabel;
      var naam = namen[c] + (kabel ? " <span class=\"eu-kabel\">via " + kabel + "</span>" : "");
      var tekst;
      if (r.v === null) tekst = "<span class=\"eu-mute\">geen meting</span>";
      else if (Math.abs(r.v) < 1) tekst = "<span class=\"eu-mute\">geen stroom</span>";
      else if (r.v > 0) tekst = "<span class=\"eu-tekst-import\">← " + fmtMw(r.v) + " naar NL</span>";
      else tekst = "<span class=\"eu-tekst-export\">→ " + fmtMw(-r.v) + " uit NL</span>";
      var oud = r.v !== null && r.i < slot ? " <span class=\"eu-mute\">(" + tijdVan(r.i) + ")</span>" : "";
      // Bij de kabels uitgeschreven wat het percentage op de kaart betekent.
      var a = ANKERS[c], vol = "";
      if (a && a.kabel && r.v !== null && Math.abs(r.v) >= 1) {
        vol = "<span class=\"eu-vol\">" + Math.round(Math.abs(r.v) / a.cap * 100) + "% vol · max " + fmtMw(a.cap) + "</span>";
      }
      li.innerHTML = "<span>" + naam + "</span><span style=\"text-align:right\">" + tekst + oud + vol + "</span>";
      ul.appendChild(li);
    });
  }

  function sparkline(arr, kleur) {
    var w = 300, h = 70, pad = 4;
    var vals = arr.filter(function (v) { return v !== null; });
    if (!vals.length) return "";
    var min = Math.min.apply(null, vals.concat([0])), max = Math.max.apply(null, vals);
    if (max === min) max = min + 1;
    var n = arr.length;
    var pts = [];
    arr.forEach(function (v, i) {
      if (v === null) return;
      pts.push((pad + i / (n - 1) * (w - 2 * pad)).toFixed(1) + "," + (h - pad - (v - min) / (max - min) * (h - 2 * pad)).toFixed(1));
    });
    var x = (pad + slot / (n - 1) * (w - 2 * pad)).toFixed(1);
    var nul = min < 0 ? "<line x1=\"0\" x2=\"" + w + "\" y1=\"" + (h - pad - (0 - min) / (max - min) * (h - 2 * pad)).toFixed(1) + "\" y2=\"" + (h - pad - (0 - min) / (max - min) * (h - 2 * pad)).toFixed(1) + "\" class=\"eu-spark-nul\"/>" : "";
    return "<svg viewBox=\"0 0 " + w + " " + h + "\" class=\"eu-spark\" aria-hidden=\"true\">" + nul +
      "<polyline points=\"" + pts.join(" ") + "\" fill=\"none\" stroke=\"" + kleur + "\" stroke-width=\"2\"/>" +
      "<line x1=\"" + x + "\" x2=\"" + x + "\" y1=\"0\" y2=\"" + h + "\" class=\"eu-spark-nu\"/></svg>";
  }

  function werkLandBij() {
    var l = data.landen[gekozen];
    var box = el("eu-land");
    if (!l) { box.innerHTML = ""; return; }
    var prijs = l.prijs ? l.prijs[slot] : null;
    var html = "<h3>" + l.naam + (l.zone ? " <span class=\"eu-mute\">(prijszone " + l.zone + ")</span>" : "") + "</h3>";
    if (prijs !== null) {
      var gem = l.prijs.filter(function (v) { return v !== null; });
      gem = gem.reduce(function (a, b) { return a + b; }, 0) / gem.length;
      html += "<p class=\"eu-land-prijs\"><strong>" + fmtCt(prijs) + " ct/kWh</strong> om " + tijdVan(slot) +
        " <span class=\"eu-mute\">· daggemiddelde " + fmtCt(gem) + " ct</span></p>";
      html += sparkline(l.prijs, "var(--c-brand)");
    } else if (gekozen === "GB") {
      html += "<p class=\"eu-mute\">Groot-Brittannië doet sinds de Brexit niet meer mee aan de Europese day-ahead-veiling. Er is hier dus geen vergelijkbare prijs; de stroom over BritNed zie je wel.</p>";
    } else {
      html += "<p class=\"eu-mute\">Nog geen prijs voor dit moment.</p>";
    }

    var vraag = totEnMet(l.vraag, slot);
    var voorspeld = l.vraagVoorspeld ? l.vraagVoorspeld[slot] : null;
    var opwek = l.opwek ? totEnMet(l.opwek.totaal, slot) : { v: null, i: -1 };
    if (vraag.v !== null || voorspeld !== null || opwek.v !== null) {
      html += "<dl class=\"eu-cijfers\">";
      html += "<div><dt>Vraag</dt><dd>" + (vraag.v !== null ? fmtMw(vraag.v) + (vraag.i < slot ? " <span class=\"eu-mute\">(" + tijdVan(vraag.i) + ")</span>" : "")
        : voorspeld !== null ? fmtMw(voorspeld) + " <span class=\"eu-mute\">(verwacht)</span>" : "–") + "</dd></div>";
      html += "<div><dt>Opwek</dt><dd>" + (opwek.v !== null ? fmtMw(opwek.v) + (opwek.i < slot ? " <span class=\"eu-mute\">(" + tijdVan(opwek.i) + ")</span>" : "") : "–") + "</dd></div>";
      if (vraag.v !== null && opwek.v !== null && vraag.i === opwek.i) {
        var saldo = opwek.v - vraag.v;
        html += "<div><dt>Saldo</dt><dd class=\"" + (saldo >= 0 ? "eu-tekst-export" : "eu-tekst-import") + "\">" +
          (saldo >= 0 ? "overschot " : "tekort ") + fmtMw(Math.abs(saldo)) + "</dd></div>";
      }
      html += "</dl>";
    }
    if (opwek.v !== null && opwek.v > 0) {
      var mix = l.opwek.mix, i = opwek.i;
      var delen = Object.keys(BRON_LABEL).map(function (b) { return { b: b, v: mix[b] ? mix[b][i] || 0 : 0 }; })
        .filter(function (d) { return d.v > 0; }).sort(function (a, b) { return b.v - a.v; });
      html += "<div class=\"eu-mix\" role=\"img\" aria-label=\"Opwekmix: " + delen.map(function (d) { return BRON_LABEL[d.b] + " " + Math.round(d.v / opwek.v * 100) + "%"; }).join(", ") + "\">";
      delen.forEach(function (d) {
        html += "<span style=\"flex:" + d.v + ";background:" + BRON_KLEUR[d.b] + "\" title=\"" + BRON_LABEL[d.b] + ": " + fmtMw(d.v) + "\"></span>";
      });
      html += "</div><ul class=\"eu-mix-legenda\">";
      delen.forEach(function (d) {
        html += "<li><i style=\"background:" + BRON_KLEUR[d.b] + "\"></i>" + BRON_LABEL[d.b] + " " + Math.round(d.v / opwek.v * 100) + "%</li>";
      });
      html += "</ul>";
    }
    box.innerHTML = html;
  }

  function tekenLegenda() {
    var ul = el("eu-legenda");
    SCHAAL.forEach(function (s) {
      var li = document.createElement("li");
      li.innerHTML = "<i style=\"background:" + s.kleur + "\"></i>" + s.label;
      ul.appendChild(li);
    });
    var li = document.createElement("li");
    li.innerHTML = "<i class=\"eu-geen\"></i>geen prijs";
    ul.appendChild(li);
  }

  // ------------------------------------------------------------ zoom

  function zetBox(b) {
    huidigBox = b;
    k = b[2] / volBox[2];
    var svg = el("eu-kaart");
    svg.setAttribute("viewBox", b.map(function (v) { return v.toFixed(1); }).join(" "));
    // Labels: vaste grootte op het scherm. De lettergrootte is in kaarteenheden, dus mee met de zoom.
    var prijsPx = 11;
    var breed = svg.getBoundingClientRect().width;
    var schaal = breed > 0 ? volBox[2] / breed : 2;
    Object.keys(prijsLabels).forEach(function (c) {
      var t = prijsLabels[c], f = (c === "NL" ? 13 : prijsPx) * schaal * k;
      t.setAttribute("font-size", f.toFixed(2));
      t.setAttribute("stroke-width", (f / 5).toFixed(2));
    });
    // Buizen, pijlpunten en stroomlabels krijgen hun schermmaat in werkStromenOpKaartBij().
  }

  function zoom(naarNl) {
    var doel = naarNl ? zoomBox : volBox;
    el("eu-zoom-nl").setAttribute("aria-pressed", naarNl ? "true" : "false");
    el("eu-zoom-eu").setAttribute("aria-pressed", naarNl ? "false" : "true");
    if (zoomAnimatie) cancelAnimationFrame(zoomAnimatie);
    if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      zetBox(doel); werkKaartBij(); return;
    }
    var van = huidigBox.slice(), t0 = null, duur = 450;
    function stap(t) {
      if (t0 === null) t0 = t;
      var f = Math.min(1, (t - t0) / duur);
      f = f < 0.5 ? 2 * f * f : 1 - Math.pow(-2 * f + 2, 2) / 2;
      zetBox(van.map(function (v, i) { return v + (doel[i] - v) * f; }));
      werkKaartBij();
      if (f < 1) zoomAnimatie = requestAnimationFrame(stap);
    }
    zoomAnimatie = requestAnimationFrame(stap);
  }

  function kies(code) {
    gekozen = code;
    werkKaartBij();
    werkLandBij();
  }

  function zetSlot(i) {
    slot = Math.max(0, Math.min(data.kwartieren - 1, i));
    el("eu-schuif").value = slot;
    werkKaartBij();
    werkKopBij();
    werkStromenBij();
    werkLandBij();
  }

  function speel() {
    var knop = el("eu-speel");
    if (speelTimer) {
      clearInterval(speelTimer); speelTimer = null;
      knop.textContent = "▶ Speel de dag af"; knop.setAttribute("aria-pressed", "false");
      return;
    }
    knop.textContent = "❚❚ Pauze"; knop.setAttribute("aria-pressed", "true");
    if (slot >= data.kwartieren - 1) zetSlot(0);
    speelTimer = setInterval(function () {
      if (slot >= data.kwartieren - 1) { speel(); return; }
      zetSlot(slot + 1);
    }, 180);
  }

  function start() {
    proj = kaart.projectie;
    tekenKaart();
    tekenLegenda();
    var schuif = el("eu-schuif");
    schuif.max = data.kwartieren - 1;
    schuif.addEventListener("input", function () { zetSlot(+schuif.value); });
    el("eu-nu").addEventListener("click", function () { zetSlot(nuSlot()); });
    el("eu-speel").addEventListener("click", speel);
    el("eu-zoom-nl").addEventListener("click", function () { zoom(true); });
    el("eu-zoom-eu").addEventListener("click", function () { zoom(false); });
    var bijgewerkt = new Date(data.generated_at);
    el("eu-bijgewerkt").textContent = bijgewerkt.toLocaleString("nl-NL", {
      weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Amsterdam"
    });
    el("eu-bron").textContent = data.bron === "entsoe" ? "ENTSO-E Transparency Platform" : "Energy-Charts (Fraunhofer ISE), CC BY 4.0";
    var vandaag = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Amsterdam" }).format(new Date());
    if (data.datum !== vandaag) {
      el("eu-oud").hidden = false;
      el("eu-oud").textContent = "Let op: dit zijn de cijfers van " + new Date(data.start).toLocaleDateString("nl-NL", { day: "numeric", month: "long", timeZone: "Europe/Amsterdam" }) + ". De cijfers van vandaag komen zo binnen.";
    }
    zetSlot(data.datum === vandaag ? nuSlot() : data.kwartieren - 1);
    el("eu-laden").hidden = true;
    el("eu-inhoud").classList.remove("eu-wacht");
    // Pas nu is de kaart zichtbaar en weten we hoe breed hij is: labelgrootte opnieuw zetten.
    zetBox(huidigBox);
    werkKaartBij();
    var resizeTimer;
    window.addEventListener("resize", function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () { zetBox(huidigBox); werkKaartBij(); }, 150);
    });
    // Glans alleen bij gewone beweging; met "minder beweging" blijven buis en pijlpunt staan.
    var minderBeweging = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (minderBeweging) el("eu-kaart").classList.add("eu-stil");
    else requestAnimationFrame(glansLus);
  }

  Promise.all([
    fetch("/data/europa.json", { cache: "no-cache" }).then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); }),
    fetch("/data/europa-kaart.json").then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
  ]).then(function (res) {
    data = res[0]; kaart = res[1];
    start();
  }).catch(function (e) {
    el("eu-inhoud").hidden = true;
    el("eu-laden").style.height = "auto";
    el("eu-laden").textContent = "De kaart kon niet geladen worden. Probeer het later nog eens.";
    if (window.console) console.error(e);
  });
})();
