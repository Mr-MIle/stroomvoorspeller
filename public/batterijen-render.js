/*
 * batterijen-render.js
 * Opmaak van /batterijen-vergelijken uit /data/batterijen.json.
 * Draait in Node (build-batterijen.js bakt de lijst statisch in de HTML) en in de browser
 * (filter en sorteren tekenen de lijst opnieuw; datumcheck).
 *
 * Opbouw zoals /aanbieders: de eerste 3 als grote kaart, de rest als compacte rij die openklapt.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.BatRender = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var DAGPRIJS = {
    zelf: { kort: "Handelt zelf op de dagprijs", rij: "handelt zelf", cls: "b-zelf" },
    "via-leverancier": { kort: "Handelt via je leverancier", rij: "via je leverancier", cls: "b-lev" },
    beperkt: { kort: "Handelt niet zelf op de dagprijs", rij: "handelt niet zelf", cls: "b-beperkt" }
  };
  var MND = ["januari", "februari", "maart", "april", "mei", "juni", "juli", "augustus", "september", "oktober", "november", "december"];
  var OUD_DAGEN = 90;
  var TOP = 3;

  // tegeltje met letters per merk: eigen kleuren, geen merklogo's
  var TINT = { anker: "#2f6fb3", marstek: "#3b4a6b", ecoflow: "#2a8c7a", homewizard: "#c8641c", zonneplan: "#1f8a57", sessy: "#6a4fc4", byd: "#b8342a", huawei: "#a82e36", alphaess: "#2b6fa8", tesla: "#3d3d45", sigenergy: "#1b7894" };
  // bouwvorm voor de tekening; onbekend = vaste wandkast
  var VORM = { anker: "stekker", marstek: "stekker", ecoflow: "stekker", homewizard: "stekker", sessy: "wand", zonneplan: "wand", tesla: "wand", alphaess: "stapel", byd: "stapel", huawei: "stapel", sigenergy: "stapel" };

  var SORT = {
    pkwh: { label: "Op prijs per kWh", lint: "Laagste prijs per kWh" },
    prijs: { label: "Op aanschafprijs", lint: "Laagste aanschafprijs" },
    kwh: { label: "Op capaciteit", lint: "Meeste capaciteit" },
    kw: { label: "Op vermogen", lint: "Meeste vermogen" }
  };

  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function nl(x) { return (+x).toLocaleString("nl-NL", { maximumFractionDigits: 2 }); }
  function eur(x) { return "€" + Math.round(x).toLocaleString("nl-NL"); }
  function datum(iso) { var d = String(iso).split("-").map(Number); return d[2] + " " + MND[d[1] - 1] + " " + d[0]; }
  function dagenOud(iso, nu) { var d = String(iso).split("-").map(Number); return Math.floor((nu - Date.UTC(d[0], d[1] - 1, d[2])) / 86400000); }

  // laagste prijs per kWh van een model (de uitvoering die het goedkoopst per kWh is)
  function perKwh(b) { return Math.min.apply(null, b.uitvoeringen.map(function (u) { return u.prijs / u.kwh; })); }
  function minPrijs(b) { return Math.min.apply(null, b.uitvoeringen.map(function (u) { return u.prijs; })); }
  function maxKwh(b) { return Math.max.apply(null, b.uitvoeringen.map(function (u) { return u.kwh; })); }
  function maxKw(b) { return b.type === "stekker" ? 0.8 : Math.max.apply(null, b.uitvoeringen.map(function (u) { return u.kw; })); }

  // sorteersleutel: lager = hoger in de lijst; bij gelijke stand beslist de prijs per kWh
  function sleutel(sort) {
    return {
      pkwh: perKwh,
      prijs: minPrijs,
      kwh: function (b) { return -maxKwh(b); },
      kw: function (b) { return -maxKw(b); }
    }[sort] || perKwh;
  }
  function sorteer(lijst, sort) {
    var f = sleutel(sort);
    return lijst.slice().sort(function (a, b) { return (f(a) - f(b)) || (perKwh(a) - perKwh(b)); });
  }

  function capTxt(b) { return b.uitvoeringen.map(function (u) { return nl(u.kwh); }).join(" of ") + " kWh"; }
  function kwTxt(b) {
    if (b.type === "stekker") return "800 W via het stopcontact";
    return b.uitvoeringen.map(function (u) { return nl(u.kw); }).filter(function (x, i, a) { return a.indexOf(x) === i; }).join(" of ") + " kW";
  }
  function kwKort(b) { return b.type === "stekker" ? "0,8 kW" : kwTxt(b); }
  function prijsTxt(b) { return b.uitvoeringen.map(function (u) { return eur(u.prijs); }).join(" / "); }
  function vanaf(b) { return (b.uitvoeringen.length > 1 ? "vanaf " : "") + eur(minPrijs(b)); }

  function initialen(b) {
    var m = b.merk.replace(/[^A-Za-z]/g, "");
    if (m.length <= 3) return m.toUpperCase();
    var hoofd = m.slice(1).match(/[A-Z]/);
    return m[0].toUpperCase() + (hoofd ? hoofd[0] : "");
  }
  function logo(b) { return '<span class="bv-logo" style="background:' + (TINT[b.id] || "#4a5fa8") + '" aria-hidden="true">' + esc(initialen(b)) + "</span>"; }

  // eigen tekening per bouwvorm; de groene laadstand loopt op met de capaciteit (20 kWh = vol)
  function tekening(b) {
    var v = VORM[b.id] || "wand", vul = Math.min(1, maxKwh(b) / 20), kl = TINT[b.id] || "#4a5fa8", id = "bvg-" + b.id;
    var groen = "#2BC48A", rand = "#c3c9dc", leeg = "#eceff7";
    var kop = '<svg viewBox="0 0 120 130" aria-hidden="true" focusable="false"><defs><linearGradient id="' + id + '" x1="0" x2="1"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#e6e9f2"/></linearGradient></defs>';
    if (v === "stekker") {
      var h = 40 * vul;
      return kop + '<path d="M88 92 C108 96 110 112 100 120 L96 124" fill="none" stroke="#3b4566" stroke-width="3" stroke-linecap="round"/>' +
        '<rect x="91" y="120" width="12" height="8" rx="2" fill="#3b4566"/>' +
        '<rect x="22" y="30" width="70" height="80" rx="12" fill="url(#' + id + ')" stroke="' + rand + '" stroke-width="1.5"/>' +
        '<rect x="22" y="30" width="70" height="12" rx="6" fill="' + kl + '"/>' +
        '<rect x="44" y="52" width="26" height="46" rx="5" fill="' + leeg + '" stroke="' + rand + '"/>' +
        '<rect x="47" y="' + (95 - h) + '" width="20" height="' + h + '" rx="3" fill="' + groen + '"/>' +
        '<circle cx="84" cy="102" r="2.5" fill="' + groen + '"/></svg>';
    }
    if (v === "wand") {
      var h2 = 70 * vul;
      return kop + '<rect x="14" y="122" width="92" height="3" rx="1.5" fill="#dfe3ee"/>' +
        '<rect x="32" y="8" width="56" height="114" rx="10" fill="url(#' + id + ')" stroke="' + rand + '" stroke-width="1.5"/>' +
        '<rect x="32" y="8" width="56" height="8" rx="4" fill="' + kl + '"/>' +
        '<rect x="56" y="30" width="8" height="78" rx="4" fill="' + leeg + '"/>' +
        '<rect x="56" y="' + (108 - h2) + '" width="8" height="' + h2 + '" rx="4" fill="' + groen + '"/>' +
        '<circle cx="60" cy="22" r="2.5" fill="' + kl + '"/></svg>';
    }
    var n = 4, aan = Math.round(vul * n), s = "";
    for (var i = 0; i < n; i++) {
      var y = 102 - i * 21;
      s += '<rect x="28" y="' + y + '" width="64" height="18" rx="5" fill="url(#' + id + ')" stroke="' + rand + '" stroke-width="1.5"/>' +
        '<rect x="38" y="' + (y + 7) + '" width="44" height="4" rx="2" fill="' + (i < aan ? groen : leeg) + '"/>';
    }
    return kop + '<rect x="14" y="122" width="92" height="3" rx="1.5" fill="#dfe3ee"/>' +
      '<rect x="28" y="' + (102 - n * 21) + '" width="64" height="20" rx="6" fill="' + kl + '"/>' +
      '<circle cx="82" cy="' + (112 - n * 21) + '" r="2.5" fill="#fff"/>' + s + "</svg>";
  }

  function badge(b) { var dp = DAGPRIJS[b.dagprijs] || DAGPRIJS.beperkt; return '<span class="bv-badge ' + dp.cls + '">' + dp.kort + "</span>"; }
  function lijstje(titel, items, cls) {
    if (!items || !items.length) return "";
    return '<div class="bv-vt ' + cls + '"><h4>' + titel + "</h4><ul>" + items.map(function (x) { return "<li>" + esc(x) + "</li>"; }).join("") + "</ul></div>";
  }
  function spec(label, waarde) { return waarde ? "<dt>" + label + "</dt><dd>" + esc(waarde) + "</dd>" : ""; }
  function rekenen(b) {
    return b.uitvoeringen.map(function (u, i) {
      return '<a class="bv-reken" href="/batterij-berekenen?mod=' + encodeURIComponent(b.id + ":" + i) + '">Reken ' + (b.uitvoeringen.length > 1 ? nl(u.kwh) + " kWh " : "") + "door</a>";
    }).join("");
  }
  function details(b, std) {
    std = std || {};
    var sluip = b.sluip_w != null ? b.sluip_w + " watt (" + b.sluip_bron + ")" : "niet opgegeven; wij rekenen met " + (b.type === "stekker" ? std.sluip_stekker_w || 10 : std.sluip_vast_w || 15) + " watt";
    return '<div class="bv-voortegen">' + lijstje("Voor", b.voor, "voor") + lijstje("Tegen", b.tegen, "tegen") + "</div>" +
      '<dl class="bv-specs">' +
      spec("Prijs", b.prijs_tekst) + spec("Garantie", b.garantie) + spec("Rendement", b.rendement_tekst || "") + spec("Sluipverbruik", sluip) +
      spec("Uit te breiden", b.uitbreidbaar) + spec("Noodstroom", b.noodstroom) + spec("Plaatsing", b.plaatsing) + spec("Aansluiting", b.fase) +
      '</dl><p class="bv-bron">Bronnen: ' + b.bronnen.map(function (x) { return '<a href="' + esc(x.url) + '" rel="noopener" target="_blank">' + esc(x.naam) + "</a>"; }).join(" · ") +
      '. <span class="bv-datum">Gecontroleerd op ' + datum(b.gecontroleerd) + ".</span></p>";
  }
  function attrs(b) {
    return ' id="' + esc(b.id) + '" data-type="' + b.type + '" data-dagprijs="' + esc(b.dagprijs) + '" data-gecontroleerd="' + esc(b.gecontroleerd) + '"';
  }

  // het grote getal rechts op een kaart hangt af van de sortering
  function groot(b, sort) {
    if (sort === "prijs") return { kop: b.type === "stekker" ? "aanschaf" : "met installatie", getal: vanaf(b) };
    if (sort === "kwh") return { kop: "capaciteit", getal: nl(maxKwh(b)) + " kWh" };
    if (sort === "kw") return { kop: "vermogen", getal: kwKort(b) };
    return { kop: "per kWh", getal: eur(perKwh(b)) };
  }
  // staafjes zoals op /aanbieders: waar staat dit model van alle modellen, op prijs per kWh
  function staafjes(b, rang) {
    var p = rang.indexOf(b), n = rang.length;
    var s = rang.map(function (x, i) { return '<i class="' + (x === b ? "hier" : "") + '" style="height:' + Math.round(5 + i * (13 / Math.max(1, n - 1))) + 'px"></i>'; }).join("");
    return '<span class="bv-staafjes" aria-hidden="true">' + s + "</span>" +
      '<span class="bv-plek' + (p === 0 ? " goed" : "") + '">' + (p === 0 ? "laagste per kWh van " + n : "nr. " + (p + 1) + " van " + n + " per kWh") + "</span>";
  }

  function kaart(b, nr, lint, rang, sort, std) {
    var g = groot(b, sort);
    return '<article class="bv-kaart' + (lint ? " bv-winnaar" : "") + '"' + attrs(b) + ">" +
      (lint ? '<span class="bv-lint">' + lint + "</span>" : "") +
      '<div class="bv-kop"><div class="bv-links"><span class="bv-nr">' + nr + '</span><span class="bv-foto">' + tekening(b) + "</span></div>" +
      '<div class="bv-midden"><h3 class="bv-naam">' + esc(b.merk) + " <span>" + esc(b.model) + "</span></h3>" +
      '<div class="bv-cellen"><span class="bv-cel"><b>' + capTxt(b) + '</b></span><span class="bv-cel">' + kwTxt(b) + "</span>" +
      '<span class="bv-cel">' + (b.type === "stekker" ? "" : "met installatie ") + "<b>" + prijsTxt(b) + "</b></span>" + badge(b) + "</div></div>" +
      '<div class="bv-bedrag"><small>' + g.kop + "</small><strong>" + g.getal + "</strong>" + staafjes(b, rang) + "</div></div>" +
      '<p class="bv-sturing">' + esc(b.sturing) + "</p>" +
      '<details class="bv-meer"><summary>Voor en tegen, garantie en bronnen</summary>' + details(b, std) + "</details>" +
      '<div class="bv-acties">' + rekenen(b) + "</div>" +
      "</article>";
  }

  function rij(b, nr, std) {
    var dp = DAGPRIJS[b.dagprijs] || DAGPRIJS.beperkt;
    return '<details class="bv-rij"' + attrs(b) + ">" +
      '<summary><span class="bv-rnaam"><span class="bv-nr">' + nr + "</span>" + logo(b) +
      '<span class="bv-rtekst"><b>' + esc(b.merk) + " " + esc(b.model) + "</b><small>" + (b.type === "stekker" ? "Stekker" : "Vast") + " · " + dp.rij + "</small></span></span>" +
      '<span class="bv-r bv-r-cap">' + capTxt(b) + '</span><span class="bv-r bv-r-kw">' + kwKort(b) + "</span>" +
      '<span class="bv-r bv-r-prijs">' + vanaf(b) + '</span><span class="bv-r bv-r-pkwh"><b>' + eur(perKwh(b)) + "</b><small> per kWh</small></span>" +
      '<span class="bv-caret" aria-hidden="true"></span></summary>' +
      '<div class="bv-rij-uit"><p class="bv-sturing">' + badge(b) + " " + esc(b.sturing) + "</p>" + details(b, std) +
      '<div class="bv-acties">' + rekenen(b) + "</div></div>" +
      "</details>";
  }

  // opts: { type: "alle" | "stekker" | "vast", sort: "pkwh" | "prijs" | "kwh" | "kw" }
  function lijstHtml(data, opts) {
    opts = opts || {};
    var sort = SORT[opts.sort] ? opts.sort : "pkwh", type = opts.type || "alle";
    var rang = sorteer(data.batterijen, "pkwh");
    var lijst = sorteer(data.batterijen.filter(function (b) { return type === "alle" || b.type === type; }), sort);
    if (!lijst.length) return "";
    // lint alleen als nummer 1 echt voorop ligt, niet bij een gedeelde eerste plaats
    var f = sleutel(sort), lint = lijst.length === 1 || f(lijst[0]) < f(lijst[1]) ? SORT[sort].lint : "";
    var top = lijst.slice(0, TOP).map(function (b, i) { return kaart(b, i + 1, i === 0 ? lint : "", rang, sort, data.standaard); }).join("\n");
    var rest = lijst.slice(TOP);
    return '<div class="bv-top">\n' + top + "\n</div>" + (rest.length ?
      '\n<div class="bv-rijen"><div class="bv-koprij" aria-hidden="true"><span>Model</span><span class="bv-r">Capaciteit</span><span class="bv-r">Vermogen</span><span class="bv-r">Prijs</span><span class="bv-r">Per kWh</span><span></span></div>\n' +
      rest.map(function (b, i) { return rij(b, i + TOP + 1, data.standaard); }).join("\n") + "\n</div>" : "");
  }
  // alle modellen in één tabel, vast op prijs per kWh; staat los van filter en sortering
  function tabelHtml(data) {
    var std = data.standaard || {};
    var rij = function (b) {
      var dp = DAGPRIJS[b.dagprijs] || DAGPRIJS.beperkt;
      var rend = b.rendement != null ? Math.round(b.rendement * 100) + "%" :
        "<i>" + Math.round((b.type === "stekker" ? std.rendement_stekker || 0.8 : std.rendement_vast || 0.9) * 100) + "%*</i>";
      return "<tr><th scope=\"row\"><b>" + esc(b.merk) + "</b> " + esc(b.model) + "</th>" +
        "<td>" + (b.type === "stekker" ? "Stekker" : "Vast") + "</td>" +
        '<td class="n">' + capTxt(b) + '</td><td class="n">' + kwKort(b) + "</td>" +
        '<td class="n">' + prijsTxt(b) + '</td><td class="n"><b>' + eur(perKwh(b)) + "</b></td>" +
        '<td class="w">' + esc(b.garantie_kort || "–") + '</td><td class="n">' + rend + '</td><td class="w">' + dp.rij + "</td></tr>";
    };
    return '<table class="bv-tabel"><caption class="sr">Alle thuisbatterijen naast elkaar, gesorteerd op prijs per kWh</caption>' +
      '<thead><tr><th scope="col">Model</th><th scope="col">Type</th><th scope="col" class="n">Capaciteit</th><th scope="col" class="n">Vermogen</th>' +
      '<th scope="col" class="n">Prijs</th><th scope="col" class="n">Per kWh</th><th scope="col" class="w">Garantie</th><th scope="col" class="n">Rendement</th><th scope="col" class="w">Dagprijs</th></tr></thead>\n<tbody>\n' +
      sorteer(data.batterijen, "pkwh").map(rij).join("\n") + "\n</tbody></table>";
  }
  function nietHtml(data) {
    return "<ul>" + (data.niet_opgenomen || []).map(function (n) { return "<li><b>" + esc(n.naam) + "</b>: " + esc(n.reden) + ".</li>"; }).join("") + "</ul>";
  }
  function telling(data) {
    var s = data.batterijen.filter(function (b) { return b.type === "stekker"; }).length;
    return { totaal: data.batterijen.length, stekker: s, vast: data.batterijen.length - s };
  }

  return { lijstHtml: lijstHtml, tabelHtml: tabelHtml, nietHtml: nietHtml, telling: telling, datum: datum, dagenOud: dagenOud, OUD_DAGEN: OUD_DAGEN, sorteer: sorteer, perKwh: perKwh, SORT: SORT };
});
