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
  var ANKERS = {
    BE: { van: [4.2, 50.55], naar: [4.9, 51.45], krom: -0.12, label: 0.3 },
    DE: { van: [9.2, 51.0], naar: [6.75, 52.0], krom: 0.1, label: 0.3 },
    GB: { van: [-0.6, 51.75], naar: [4.05, 51.95], krom: 0.12, label: 0.35 },  // BritNed: Isle of Grain - Maasvlakte
    NO: { van: [6.9, 58.6], naar: [6.55, 53.5], krom: -0.1, label: 0.25 },     // NorNed: Feda - Eemshaven
    DK: { van: [8.9, 55.9], naar: [6.95, 53.45], krom: 0.18, label: 0.35 }     // COBRAcable: Endrup - Eemshaven
  };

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
    var LABEL_LONLAT = { NO: [9.0, 61.0], SE: [15.0, 61.5], FI: [26.0, 62.5], GB: [-1.8, 52.6], FR: [2.4, 46.8], DK: [9.2, 56.1], IT: [11.5, 44.6], GR: [22.0, 39.6], HR: [16.0, 45.5], NL: [5.5, 52.5] };
    Object.keys(data.landen).forEach(function (code) {
      if (!kaart.landen[code] || code === "LU") return;
      var xy = LABEL_LONLAT[code] ? projecteer(LABEL_LONLAT[code][0], LABEL_LONLAT[code][1]) : [kaart.landen[code].x, kaart.landen[code].y];
      var t = svgEl("text", { x: xy[0].toFixed(1), y: xy[1].toFixed(1), "class": "eu-prijs" + (code === "NL" ? " eu-prijs-nl" : "") });
      gLabel.appendChild(t);
      prijsLabels[code] = t;
    });

    // Stroomlijnen: één pad per grens, getekend van buurland naar NL.
    Object.keys(ANKERS).forEach(function (code) {
      var a = ANKERS[code];
      var p0 = projecteer(a.van[0], a.van[1]), p1 = projecteer(a.naar[0], a.naar[1]);
      var mx = (p0[0] + p1[0]) / 2, my = (p0[1] + p1[1]) / 2;
      var dx = p1[0] - p0[0], dy = p1[1] - p0[1];
      var kr = a.krom || 0.08;
      var cx = mx - dy * kr, cy = my + dx * kr;
      var dHeen = "M" + p0.join(",") + "Q" + cx + "," + cy + " " + p1.join(",");
      var dTerug = "M" + p1.join(",") + "Q" + cx + "," + cy + " " + p0.join(",");
      var g = svgEl("g", { "class": "eu-stroom" });
      var basis = svgEl("path", { d: dHeen, "class": "eu-stroom-basis" });
      var beweeg = svgEl("path", { d: dHeen, "class": "eu-stroom-lijn" });
      // Labelpunt op de kromme, dicht bij het buurland.
      var t = a.label, u = 1 - t;
      var lx = u * u * p0[0] + 2 * u * t * cx + t * t * p1[0];
      var ly = u * u * p0[1] + 2 * u * t * cy + t * t * p1[1];
      var label = svgEl("text", { x: lx.toFixed(1), y: ly.toFixed(1), "class": "eu-stroom-label" });
      g.appendChild(basis); g.appendChild(beweeg); g.appendChild(label);
      gStroom.appendChild(g);
      stroomLagen[code] = { g: g, basis: basis, lijn: beweeg, label: label, ly: ly, dHeen: dHeen, dTerug: dTerug };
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
    Object.keys(stroomLagen).forEach(function (code) {
      var s = stroomLagen[code];
      var mw = totEnMet(data.stromen[code], slot).v;
      if (mw === null || Math.abs(mw) < 1) {
        s.g.style.display = mw === null ? "none" : "";
        s.lijn.style.display = "none";
        s.label.textContent = mw === null ? "" : "0";
        return;
      }
      s.g.style.display = "";
      s.lijn.style.display = "";
      var importNaarNl = mw > 0;
      var d = importNaarNl ? s.dHeen : s.dTerug;
      s.lijn.setAttribute("d", d);
      s.basis.setAttribute("d", d);
      // Schermpixels (non-scaling-stroke): 2 px tot ruim 10 px bij een paar GW.
      var breedte = 2 + Math.min(9, Math.sqrt(Math.abs(mw)) / 8);
      s.lijn.style.strokeWidth = breedte + "px";
      s.basis.style.strokeWidth = (breedte + 2.5) + "px";
      s.lijn.classList.toggle("eu-import", importNaarNl);
      s.lijn.classList.toggle("eu-export", !importNaarNl);
      // Meer MW = sneller stromen.
      s.lijn.style.animationDuration = (2.6 - Math.min(1.8, Math.abs(mw) / 2500)).toFixed(2) + "s";
      s.label.textContent = fmtMw(Math.abs(mw));
    });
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
      li.innerHTML = "<span>" + naam + "</span><span>" + tekst + oud + "</span>";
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
    var prijsPx = 11, stroomPx = 11.5;
    var breed = svg.getBoundingClientRect().width;
    var schaal = breed > 0 ? volBox[2] / breed : 2;
    Object.keys(prijsLabels).forEach(function (c) {
      var t = prijsLabels[c], f = (c === "NL" ? 13 : prijsPx) * schaal * k;
      t.setAttribute("font-size", f.toFixed(2));
      t.setAttribute("stroke-width", (f / 5).toFixed(2));
    });
    Object.keys(stroomLagen).forEach(function (c) {
      var t = stroomLagen[c].label, f = stroomPx * schaal * k;
      t.setAttribute("font-size", f.toFixed(2));
      t.setAttribute("stroke-width", (f / 4).toFixed(2));
      // Label iets boven de lijn, in schermmaat.
      t.setAttribute("y", (stroomLagen[c].ly - f * 0.8).toFixed(1));
    });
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
    el("eu-inhoud").hidden = false;
    // Pas nu is de kaart zichtbaar en weten we hoe breed hij is: labelgrootte opnieuw zetten.
    zetBox(huidigBox);
    var resizeTimer;
    window.addEventListener("resize", function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () { zetBox(huidigBox); }, 150);
    });
  }

  Promise.all([
    fetch("/data/europa.json", { cache: "no-cache" }).then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); }),
    fetch("/data/europa-kaart.json").then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
  ]).then(function (res) {
    data = res[0]; kaart = res[1];
    start();
  }).catch(function (e) {
    el("eu-laden").textContent = "De kaart kon niet geladen worden. Probeer het later nog eens.";
    if (window.console) console.error(e);
  });
})();
