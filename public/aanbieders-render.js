/* aanbieders-render.js — rekensom en HTML voor /aanbieders.
 *
 * Eén bron voor twee gebruikers:
 *   - de browser (window.AanbRender), die de lijst live bijwerkt;
 *   - build-aanbieders.js (module.exports), dat dezelfde HTML statisch in
 *     aanbieders.html bakt voor zoekmachines en bezoekers zonder JavaScript.
 * Wijzig je hier iets, draai dan `node build-aanbieders.js`.
 *
 * Data: public/data/config.json -> suppliers[]. Bedragen in config staan
 * zonder btw. Btw (21%) gaat over opslag en vaste kosten; terugleverbedragen
 * blijven zoals gepubliceerd.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.AanbRender = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var BTW = 1.21;
  var WEINIG_REVIEWS = 100;
  var VEROUDERD_DAGEN = 90;

  var HERKOMST = {
    aanbieder:   { teken: "",  kort: "van de aanbieder", lang: "Overgenomen van de website of prijscalculator van de aanbieder zelf." },
    tweede_bron: { teken: "◐", kort: "tweede bron",      lang: "De aanbieder publiceert dit niet openbaar; overgenomen uit een andere bron." },
    aanname:     { teken: "○", kort: "aanname",          lang: "Niet gevonden; we rekenen met een aangenomen waarde." },
    nakijken:    { teken: "⚠", kort: "nakijken",         lang: "Bronnen spreken elkaar tegen of de aanbieder noemt inmiddels iets anders." }
  };

  var KENMERK_LABEL = {
    ev:       { kort: "auto",          lang: "Stuurt je auto of laadpaal aan" },
    batterij: { kort: "batterij",      lang: "Stuurt je thuisbatterij aan" },
    kwartier: { kort: "kwartierprijs", lang: "Kwartierprijzen" },
    api:      { kort: "open API",      lang: "Officiële open API" }
  };

  // Beeldmerken in /logos, opgehaald van de eigen site van de aanbieder
  // (apple-touch-icon of favicon). Zonder bestand toont de lijst een letter.
  var LOGO = {
    anwb: "anwb.png", budget: "budget.png", coolblue: "coolblue.png", delta: "delta.svg", easy: "easy.svg",
    eneco: "eneco.png", energiedirect: "energiedirect.png", energievanons: "energievanons.png",
    energiek: "energiek.svg", energyzero: "energyzero.png", engie: "engie.svg", essent: "essent.png", frank: "frank.png",
    greenchoice: "greenchoice.png", hegg: "hegg.png", sunergy: "sunergy.svg", mega: "mega.png", nextenergy: "nextenergy.png", om: "om.jpg",
    oxxio: "oxxio.png", powerpeers: "powerpeers.png", pure: "pure.png", solaredge: "solaredge.png", tibber: "tibber.png",
    vandebron: "vandebron.png", vattenfall: "vattenfall.svg", vrijopnaam: "vrijopnaam.png", zonneplan: "zonneplan.png"
  };

  // ── opmaak ───────────────────────────────────────────────────────────
  function logoHtml(s, maat) {
    maat = maat || 24;
    if (LOGO[s.id]) return '<img class="aanb-logo" src="/logos/' + LOGO[s.id] + '" alt="" width="' + maat + '" height="' + maat + '" loading="lazy" decoding="async">';
    return '<span class="aanb-logo aanb-logo-letter" aria-hidden="true">' + esc((s.name || "?").charAt(0).toUpperCase()) + "</span>";
  }

  function esc(t) {
    return String(t == null ? "" : t)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function duizend(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, "."); }
  function eur0(v) { return "€ " + duizend(Math.round(Math.abs(v))); }
  function eur2(v) { return "€ " + v.toFixed(2).replace(".", ","); }
  function ct(v) { return (v * 100).toFixed(2).replace(".", ","); }
  function kwh(n) { return duizend(Math.round(n)) + " kWh"; }
  var MAANDEN = ["januari", "februari", "maart", "april", "mei", "juni", "juli", "augustus",
                 "september", "oktober", "november", "december"];
  function datumNL(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || "");
    return m ? parseInt(m[3], 10) + " " + MAANDEN[parseInt(m[2], 10) - 1] + " " + m[1] : "onbekend";
  }
  function dagenOud(iso, nu) {
    var t = Date.parse(iso || "");
    return isNaN(t) ? Infinity : ((nu || Date.now()) - t) / 864e5;
  }
  function bedragTekst(v) { return v < 0 ? "+ " + eur0(v) + " terug" : eur0(v); }

  // ── tarieven per jaar ────────────────────────────────────────────────
  // config.json kan tarieven voor komende jaren alvast bevatten (per_jaar). Voor een gekozen
  // jaar geldt het nieuwste blok dat niet later is; anders de gewone waarden. Na 1 januari
  // zet scripts/jaarovergang.js het blok op de gewone plek.
  function blokVoor(basis, jaar) {
    if (!basis) return basis;
    var pj = basis.per_jaar, best = null;
    if (jaar && pj) Object.keys(pj).forEach(function (k) { if (/^\d{4}$/.test(k) && +k <= jaar && (!best || +k > +best)) best = k; });
    if (!best) return basis;
    var uit = {};
    Object.keys(basis).forEach(function (k) { if (k !== "per_jaar") uit[k] = basis[k]; });
    Object.keys(pj[best]).forEach(function (k) { uit[k] = pj[best][k]; });
    return uit;
  }
  function tlVoor(s, jaar) { return blokVoor(s && s.teruglevering, jaar); }
  function taxesVoor(cfg, jaar) { return blokVoor(cfg && cfg.taxes, jaar); }

  // ── situatie ─────────────────────────────────────────────────────────
  // c = { afname, evKwh, terug, jaar, btw (bool), zon, ev, bat, api }
  function standaardSituatie(page) {
    return { afname: (page && page.default_verbruik_kwh) || 2900, evKwh: 0, terug: 0, jaar: 2026,
             btw: true, zon: false, ev: false, bat: false, api: false };
  }
  function netAfname(c) { return Math.max(0, c.afname || 0) + (c.ev ? Math.max(0, c.evKwh || 0) : 0); }
  // Effect van een nieuwe batterij (c.batEffect, uit data/batterij-effect.json via aanbieders.js):
  // { kwh, panelen, afname: Δ kWh, terug: Δ kWh, besparing: € per jaar }. Leeg = geen correctie.
  function batEffect(c) { return c.bat && c.batEffect ? c.batEffect : null; }

  // Scenario uit data/batterij-effect.json dat het best bij de situatie past: zonder
  // zonnepanelen het scenario zonder panelen, anders dat met de dichtstbijzijnde teruglevering.
  // naBatterijKwh: de ingevulde teruglevering is al mét deze batterij (batterij stond er het
  // hele jaar); vergelijk dan met de teruglevering van het scenario na de batterij.
  function kiesScenario(data, c, naBatterijKwh) {
    if (!data || !data.scenarios) return null;
    var sc = data.scenarios.filter(function (s) { return c.zon && c.terug > 0 ? s.panelen > 0 : s.panelen === 0; });
    if (!sc.length) return null;
    var terugVan = function (s) {
      var g = naBatterijKwh && s.groottes && s.groottes[naBatterijKwh];
      return s.terug + (g ? g.terug : 0);
    };
    if (c.zon && c.terug > 0) sc.sort(function (a, b) { return Math.abs(terugVan(a) - c.terug) - Math.abs(terugVan(b) - c.terug); });
    return sc[0];
  }
  // Wat bij elke aanbieder gelijk is: beursprijs, energiebelasting, netbeheer, vermindering.
  // cfg = config.json, data = batterij-effect.json, batKwh = gekozen batterijgrootte (of 0).
  function rekenbasis(cfg, data, c, batKwh) {
    var s = kiesScenario(data, c, c.bat && batKwh && !c.batNieuw ? batKwh : 0);
    if (!s || !cfg || !cfg.taxes || !cfg.netbeheer) return null;
    var g = c.bat && batKwh && s.groottes ? s.groottes[batKwh] : null;
    var mA = g ? g.markt_afname_ct : s.markt_afname_ct;
    var mT = g && g.markt_terug_ct != null ? g.markt_terug_ct : s.markt_terug_ct;
    if (mT == null) { var z = kiesScenario(data, { zon: true, terug: 1 }); mT = z ? z.markt_terug_ct : 0; }
    var lijst = cfg.netbeheer.per_jaar_incl, namen = Object.keys(lijst);
    var net = lijst[c.netbeheerder], netNaam = c.netbeheerder;
    if (net == null) {
      net = namen.reduce(function (a, n) { return a + lijst[n]; }, 0) / namen.length;
      netNaam = "gemiddeld van " + namen.length + " netbeheerders";
    }
    var tx = taxesVoor(cfg, c.jaar);
    return { mA: mA / 100, mT: (mT || 0) / 100, eb: tx.energiebelasting_per_kwh, korting: tx.vermindering_eb_per_jaar,
             netIncl: net, netNaam: netNaam, panelen: s.panelen, batKwh: g ? batKwh : 0,
             periode: data.periode, netBron: cfg.netbeheer.bron };
  }

  // Leverancierskosten per jaar, per onderdeel.
  function kosten(s, c) {
    var f = c.btw ? BTW : 1;
    var b = batEffect(c);
    var v = Math.max(0, netAfname(c) + (b ? b.afname : 0));
    var t = Math.max(0, (c.zon ? Math.max(0, c.terug || 0) : 0) + (b ? b.terug : 0));
    var opslag = s.markup_per_kwh * v * f;
    var vast = s.fixed_per_month * 12 * f;
    var tl = tlVoor(s, c.jaar) || {};
    var o = tl.opslag_per_kwh || 0;
    var tlKwh = 0, terug = 0;
    if (t > 0 && o) {
      tlKwh = (tl.methode === "jaaroverschot" && c.jaar === 2026) ? Math.max(0, t - v) : t;
      terug = -o * tlKwh;   // negatief = scheelt je geld
    }
    var uit = { opslag: opslag, vast: vast, terug: terug, tlKwh: tlKwh, afname: v, teruglevering: t, totaal: opslag + vast + terug };
    var b0 = c.basis;
    if (b0) {
      // Saldering (t/m 2026) geldt op een dynamisch contract voor de energiebelasting: die betaal
      // je over afname min teruglevering. De stroom zelf wordt per uur verrekend: afname tegen de
      // beursprijs van dat uur, teruglevering ook (meestal lager, want overdag).
      var g = c.jaar === 2026 && t > 0 ? Math.min(v, t) : 0;
      uit.gesaldeerd = g;
      uit.stroom = b0.mA * v * f;
      uit.eb = b0.eb * (v - g) * f;
      uit.terugwaarde = -b0.mT * t;
      uit.netbeheer = b0.netIncl / (c.btw ? 1 : BTW);
      uit.korting = -b0.korting * f;
      uit.rekening = uit.totaal + uit.stroom + uit.eb + uit.terugwaarde + uit.netbeheer + uit.korting;
    }
    return uit;
  }

  // ── herkomst ─────────────────────────────────────────────────────────
  function verouderd(s) { return dagenOud(s.verified) > VEROUDERD_DAGEN; }
  function herkomstVan(s, veld) {
    if ((veld === "opslag" || veld === "vast") && verouderd(s)) return "nakijken";
    if (s.nakijken && (s.nakijken.veld === veld || (s.nakijken.veld === "tarief" && (veld === "opslag" || veld === "vast")))) return "nakijken";
    if (veld === "teruglevering") {
      var tl = s.teruglevering;
      return !tl ? "aanbieder" : tl.voorlopig ? "aanname" : (tl.herkomst || "aanbieder");
    }
    return (s.herkomst && s.herkomst[veld]) || "aanbieder";
  }
  // In de lijst krijgt alleen de uitzondering een teken; in de details altijd.
  function teken(soort, opts) {
    opts = opts || {};
    var h = HERKOMST[soort];
    if (!h || (opts.lijst && !h.teken)) return "";
    var t = h.teken || "●";
    return '<span class="herk herk-' + soort + '" title="' + esc(h.lang) + '">' +
           '<span aria-hidden="true">' + t + "</span><span class=\"sr\"> (" + h.kort + ")</span></span>";
  }
  function isVoorlopig(s, c) {
    return herkomstVan(s, "opslag") !== "aanbieder" || herkomstVan(s, "vast") !== "aanbieder" ||
           (c.zon && c.terug > 0 && herkomstVan(s, "teruglevering") !== "aanbieder");
  }

  // ── teruglevering ────────────────────────────────────────────────────
  // Sommige aanbieders bieden met zonnepanelen geen dynamisch contract (config: zonnepanelen_dynamisch: false).
  function zonUit(s) { return !!s && s.zonnepanelen_dynamisch === false; }
  function terugKort(s, jaar) {
    if (zonUit(s)) return "geen dynamisch";
    var tl = tlVoor(s, jaar);
    var o = (tl && tl.opslag_per_kwh) || 0;
    if (!o) return "beursprijs";
    return "beurs " + (o > 0 ? "+ " : "− ") + ct(Math.abs(o)) + " ct";
  }
  function terugLang(s) {
    if (zonUit(s)) return "Met zonnepanelen biedt " + esc(s.name) + " geen dynamisch contract, alleen variabel of vast.";
    var t = s.teruglevering;
    if (!t) return "Niet bekend.";
    var o = t.opslag_per_kwh || 0, r;
    if (!o) r = "Je krijgt de kale beursprijs, zonder opslag en zonder inhouding.";
    else if (o > 0) r = "Je krijgt de kale beursprijs plus " + ct(o) + " ct per kWh.";
    else r = "Je krijgt de kale beursprijs min " + ct(-o) + " ct per kWh.";
    if (t.voorwaarde) {
      var oz = t.zonder_voorwaarde_opslag_per_kwh;
      r = r.replace(/\.$/, ", maar alleen " + esc(t.voorwaarde) + ".");
      if (typeof oz === "number") r += " Anders " + (oz < 0 ? "betaal je " + ct(-oz) + " ct per teruggeleverde kWh, ook binnen de saldering."
                                                         : oz > 0 ? "krijg je " + ct(oz) + " ct per kWh bovenop de beursprijs." : "krijg je de kale beursprijs.");
    }
    var later = t.per_jaar && Object.keys(t.per_jaar).filter(function (k) { return /^\d{4}$/.test(k); }).sort()[0];
    var nieuw = later ? t.per_jaar[later] : null;
    if (t.methode === "jaaroverschot") r += nieuw ? " In 2026 geldt dat alleen voor wat je meer teruglevert dan je afneemt."
                                                  : " In 2026 geldt dat alleen voor wat je meer teruglevert dan je afneemt; vanaf 2027 voor elke kWh.";
    if (nieuw) {
      var on = nieuw.opslag_per_kwh || 0;
      r += " Vanaf " + later + ": " + (!on ? "de kale beursprijs, zonder opslag en zonder inhouding." :
           on > 0 ? "de kale beursprijs plus " + ct(on) + " ct per kWh." : "de kale beursprijs min " + ct(-on) + " ct per kWh.");
    }
    if (t.bonus) {
      r += " Daarbovenop " + Math.round(t.bonus.pct * 100) + "% " + esc(t.bonus.naam) + " over zonnestroom (" + esc(t.bonus.venster) +
           (t.bonus.max_kwh ? ", tot " + duizend(t.bonus.max_kwh) + " kWh per jaar" : "") + ")" +
           (t.bonus.eis ? "; voorwaarde: " + esc(t.bonus.eis.charAt(0).toLowerCase() + t.bonus.eis.slice(1)) : "") +
           "." + (t.bonus.geldt_voor_batterij === false ? " Geldt niet voor stroom uit een thuisbatterij." : "");
    }
    if (t.voorlopig) r += " Dit bedrag maakt de aanbieder niet openbaar; we rekenen met een aanname.";
    return r;
  }

  // ── kenmerken ────────────────────────────────────────────────────────
  function kenmerk(s, f) { return (s.kenmerken && s.kenmerken[f]) || { status: "onbekend" }; }
  function kenmerkWoord(k) {
    if (k.status === "ja") return "ja";
    if (k.status === "nee") return "nee";
    return k.noot ? "niet bekend" : "nog niet uitgezocht";
  }
  function kenmerkChip(s, f) {
    var k = kenmerk(s, f), cls = k.status === "ja" ? "k-ja" : k.status === "nee" ? "k-nee" : "k-onb";
    var extra = f === "kwartier" && k.status === "nee" ? " (per uur)" : "";
    return '<span class="kenm-item ' + cls + '">' + KENMERK_LABEL[f].kort + ": " + kenmerkWoord(k) + extra +
           (k.status !== "onbekend" ? teken(k.herkomst, { lijst: true }) : "") + "</span>";
  }
  function kenmerkZin(s, f) {
    var k = kenmerk(s, f), d = [];
    if (k.hoe) d.push(esc(k.hoe));
    if (k.voorwaarde) d.push(esc(k.voorwaarde));
    if (k.noot) d.push(esc(k.noot));
    var h = "<li><b>" + KENMERK_LABEL[f].lang + ":</b> " + kenmerkWoord(k) + (d.length ? ". " + d.map(hoofdletter).join(". ") + "." : ".");
    if (k.bron) h += ' <span class="bron">' + teken(k.herkomst || "aanbieder") + " bron: " + esc(k.bron) + "</span>";
    return h + "</li>";
  }
  function hoofdletter(t) { return t ? t.charAt(0).toUpperCase() + t.slice(1) : t; }

  function scoreTekst(s, lang) {
    if (s.score == null) return "geen score";
    var sc = s.score.toFixed(1).replace(".", ",");
    if (!lang) return sc + (s.score_reviews != null && s.score_reviews < WEINIG_REVIEWS ? "*" : "");
    return sc + " van 5 op Trustpilot, " + duizend(s.score_reviews || 0) + " reviews" +
           (s.score_reviews < WEINIG_REVIEWS ? " (weinig reviews)" : "") + ", opgehaald " + datumNL(s.score_datum);
  }

  // ── één regel in de lijst ────────────────────────────────────────────
  function regelHtml(s, c, nr, opts) {
    opts = opts || {};
    var k = kosten(s, c), id = esc(s.id), f = c.btw ? BTW : 1;
    var open = opts.open === s.id, gekozen = opts.gekozen && opts.gekozen.indexOf(s.id) !== -1;
    var h = '<div class="aanb-rij' + (open ? " open" : "") + '" data-id="' + id + '" id="' + id + '" data-lev="' + Math.round(k.totaal) + '"' +
            (k.rekening != null ? ' data-rekening="' + Math.round(k.rekening) + '"' : "") + ">";
    var kaart = opts.kaart;
    if (kaart) h = h.replace('class="aanb-rij', 'class="aanb-rij aanb-kaart' + (kaart.badge ? " met-badge" : ""));
    if (kaart && kaart.badge) h += '<span class="aanb-badge">' + esc(kaart.badge) + "</span>";
    h += '<div class="aanb-rij-kop">';
    h += '<button type="button" class="aanb-open" aria-expanded="' + (open ? "true" : "false") + '" aria-controls="det-' + id + '">';
    if (kaart) {
      h += '<span class="aanb-k-logo"><span class="aanb-k-nr" aria-hidden="true">' + nr + "</span>" + logoHtml(s, 44) + "</span>";
      h += '<span class="aanb-naam"><span class="sr">' + nr + ". </span>" + esc(s.name) + "</span>";
    } else {
      h += '<span class="aanb-naam"><span class="aanb-nr">' + nr + '.</span> ' + logoHtml(s, 32) + esc(s.name) + "</span>";
    }
    h += '<span class="aanb-cellen">';
    h += '<span class="aanb-cel"><span class="aanb-lbl">opslag </span><b>' + ct(s.markup_per_kwh * f) + " ct</b>" + teken(herkomstVan(s, "opslag"), { lijst: true }) + "</span>";
    h += '<span class="aanb-cel"><span class="aanb-lbl">vast </span><b>' + (s.fixed_unconfirmed ? "≈ " : "") + eur2(s.fixed_per_month * f) + "</b>" + teken(herkomstVan(s, "vast"), { lijst: true }) + "</span>";
    h += '<span class="aanb-cel aanb-terug' + (c.zon ? "" : " leeg") + '"><span class="aanb-lbl">terug </span><b>' + terugKort(s, c.jaar) + "</b>" + teken(herkomstVan(s, "teruglevering"), { lijst: true }) + "</span>";
    h += '<span class="aanb-cel aanb-score"><span class="aanb-lbl">score </span>' + scoreTekst(s) + "</span>";
    h += "</span>";
    var delta = kaart && kaart.delta ? '<small class="aanb-delta' + (kaart.deltaGoed ? " goed" : "") + '">' + kaart.delta + "</small>" : "";
    h += k.rekening != null
      ? '<span class="aanb-bedrag">' + (kaart ? '<small class="aanb-bedrag-kop">hele rekening</small>' : "") +
        '<span class="aanb-bedrag-getal">' + bedragTekst(k.rekening / 12) + "</span><small>per maand</small><small>" + bedragTekst(k.rekening) + " per jaar</small>" + delta + "</span>"
      : '<span class="aanb-bedrag"><span class="aanb-bedrag-getal">' + bedragTekst(k.totaal) + "</span><small>per jaar</small>" + delta + "</span>";
    var km = "";
    if (c.ev) km += kenmerkChip(s, "ev");
    if (c.bat) km += kenmerkChip(s, "batterij") + kenmerkChip(s, "kwartier");
    if (c.api) km += kenmerkChip(s, "api") + (c.bat ? "" : kenmerkChip(s, "kwartier"));
    if (km) h += '<span class="aanb-kenm">' + km + "</span>";
    h += '<span class="aanb-caret" aria-hidden="true">▾</span>';
    h += "</button>";
    h += '<label class="aanb-vgl"><input type="checkbox" class="vergelijk-check" data-id="' + id + '"' + (gekozen ? " checked" : "") +
         '><span class="aanb-vgl-vak" aria-hidden="true"></span><span class="sr">Vergelijk ' + esc(s.name) + "</span></label>";
    h += "</div>";
    if (kaart) {
      // Snelkoppelingen naar de delen van de uitleg; werken ook zonder JavaScript (dan staat de uitleg al open).
      var snel = [["som", "Rekensom"], ["sturen", "Slim sturen"], ["contract", "Contract"], ["score", "Klantervaring"]];
      if (c.zon) snel.splice(1, 0, ["terug", "Teruglevering"]);
      h += '<nav class="aanb-snel" aria-label="Details van ' + esc(s.name) + '">' + snel.map(function (p) {
        return '<a href="#det-' + id + "-" + p[0] + '" data-id="' + id + '">' + p[1] + "</a>";
      }).join("") + "</nav>";
    }
    h += detailsHtml(s, c, k, open);
    h += "</div>";
    return h;
  }

  function rekeningHtml(k, c) {
    var b0 = c.basis, f = c.btw ? BTW : 1, v = k.afname - k.gesaldeerd;
    var h = '<h3 class="aanb-kopje">Je hele stroomrekening (schatting)</h3><p class="aanb-som">';
    h += "Wat deze aanbieder rekent: " + bedragTekst(k.totaal) + "<br>";
    h += "Stroom tegen de beursprijs: " + eur0(k.stroom) + " (gemiddeld " + ct(b0.mA * f) + " ct × " + kwh(k.afname) + ")<br>";
    h += "Energiebelasting: " + eur0(k.eb) + " (" + ct(b0.eb * f) + " ct × " + kwh(v) +
         (k.gesaldeerd ? ": je afname min " + kwh(k.gesaldeerd) + " gesaldeerde teruglevering" : "") + ")<br>";
    if (k.terugwaarde) h += "Teruglevering tegen de beursprijs: − " + eur0(k.terugwaarde) + " (gemiddeld " + ct(b0.mT) + " ct × " + kwh(k.teruglevering) + ")<br>";
    h += "Netbeheer (" + esc(b0.netNaam) + "): " + eur0(k.netbeheer) + " " + teken("tweede_bron") + "<br>";
    h += "Vermindering energiebelasting: − " + eur0(k.korting) + "<br>";
    h += "<b>Samen " + bedragTekst(k.rekening) + " per jaar, " + bedragTekst(k.rekening / 12) + " per maand.</b></p>";
    h += '<p class="aanb-noot">Alleen stroom, zonder gas. Alles behalve het eerste bedrag is bij elke aanbieder gelijk. De beursprijs is een gemiddelde over ' +
         maandJaar(b0.periode.van) + " tot en met " + maandJaar(b0.periode.tot) + ", gewogen naar het verbruik van " +
         (b0.panelen ? "een huis met ongeveer " + b0.panelen + " zonnepanelen" : "een huis zonder zonnepanelen") + (b0.batKwh ? " en een batterij van " + b0.batKwh + " kWh" : "") +
         "; je werkelijke prijs hangt af van wanneer je stroom gebruikt.</p>";
    return h;
  }
  function maandJaar(ym) { return datumNL((ym || "") + "-01").replace(/^1 /, ""); }

  function detailsHtml(s, c, k, open) {
    var f = c.btw ? BTW : 1, btw = c.btw ? "inclusief btw" : "zonder btw";
    var h = '<div class="aanb-details" id="det-' + esc(s.id) + '"' + (open ? "" : " hidden") + ">";
    if (s.nakijken) h += '<p class="aanb-nakijken">' + teken("nakijken") + " " + esc(s.nakijken.tekst) + "</p>";
    if (verouderd(s)) h += '<p class="aanb-nakijken">' + teken("nakijken") + " Tarief laatst gecontroleerd op " + datumNL(s.verified) + "; mogelijk verouderd.</p>";
    if (s.let_op) h += '<p class="aanb-let">' + esc(s.let_op) + "</p>";
    if (s.omschrijving) h += '<p class="aanb-omschr">' + esc(s.omschrijving) + "</p>";
    // Knop naar de aanbieder bovenaan, zodat je niet eerst door alle details hoeft.
    h += '<p class="aanb-link"><a class="aanb-knop" href="' + esc(s.website || "#") + '" target="_blank" rel="noopener">Naar de website van ' + esc(s.name) + ' <span aria-hidden="true">↗</span></a></p>';
    // Verwijslink (alleen waar Emile zelf klant is): open melding + rel="sponsored".
    // De echte link staat in public/uit/<naam>.html, zodat klikken meetellen.
    if (s.verwijslink && s.verwijslink.url) {
      h += '<p class="aanb-verwijs"><b>Verwijslink.</b> ' + esc(s.verwijslink.tekst || "") +
           ' <a href="' + esc(s.verwijslink.url) + '" target="_blank" rel="sponsored nofollow noopener">' +
           esc(s.verwijslink.linktekst || "Via mijn verwijslink") + " ↗</a></p>";
    }

    h += '<h3 class="aanb-kopje" id="det-' + esc(s.id) + '-som">Wat deze aanbieder rekent</h3><p class="aanb-som">';
    var evDeel = c.ev ? Math.max(0, c.evKwh || 0) : 0, be = batEffect(c);
    if (evDeel || (be && be.afname)) {
      h += "Van het net: " + kwh(Math.max(0, c.afname || 0)) + " huis" + (evDeel ? " + " + kwh(evDeel) + " thuisladen" : "") +
           (be && be.afname ? (be.afname < 0 ? " − " : " + ") + kwh(Math.abs(be.afname)) + " batterij (geschat)" : "") +
           " = " + kwh(k.afname) + "<br>";
    }
    if (be && be.terug) {
      h += "Naar het net: " + (c.zon ? kwh(Math.max(0, c.terug || 0)) + (be.terug < 0 ? " − " : " + ") : "") +
           kwh(Math.abs(be.terug)) + " batterij (geschat) = " + kwh(k.teruglevering) + "<br>";
    }
    h += "Opslag " + ct(s.markup_per_kwh * f) + " ct × " + kwh(k.afname) + " = " + eur0(k.opslag) + " " + teken(herkomstVan(s, "opslag")) + "<br>";
    h += "Vaste kosten " + eur2(s.fixed_per_month * f) + " × 12 = " + eur0(k.vast) + " " + teken(herkomstVan(s, "vast")) + "<br>";
    if (k.teruglevering > 0) {
      var tlj = tlVoor(s, c.jaar) || {}, o = tlj.opslag_per_kwh || 0;
      var overschot = k.tlKwh !== k.teruglevering;
      h += (o > 0 ? "Bijbetaling op teruglevering: " : o < 0 ? "Inhouding op teruglevering: " : "Teruglevering: ") +
           (o ? eur0(k.terug) + (k.terug <= 0 ? " eraf" : " erbij") + " (" + ct(Math.abs(o)) + " ct × " + kwh(k.tlKwh) + (overschot ? " jaaroverschot" : "") + ")" : "kale beursprijs, niets erbij of eraf") + "<br>";
    }
    h += "<b>Samen " + bedragTekst(k.totaal) + " per jaar</b>, " + btw + " over opslag en vaste kosten.</p>";
    if (k.rekening != null) h += rekeningHtml(k, c);

    h += '<h3 class="aanb-kopje" id="det-' + esc(s.id) + '-terug">Teruglevering</h3><p>' + terugLang(s) + " " + teken(herkomstVan(s, "teruglevering")) +
         ((tlVoor(s, c.jaar) || {}).bron ? ' <span class="bron">bron: ' + esc(tlVoor(s, c.jaar).bron) + "</span>" : "") + "</p>";

    h += '<h3 class="aanb-kopje" id="det-' + esc(s.id) + '-sturen">Slim sturen</h3><ul class="aanb-kenmerken">' +
         kenmerkZin(s, "ev") + kenmerkZin(s, "batterij") + kenmerkZin(s, "kwartier") + kenmerkZin(s, "api") + "</ul>";
    h += '<p class="aanb-noot">Home Assistant kan bij elke aanbieder sturen op de beursprijs, want die is overal gelijk. Zie <a href="/home-assistant">Home Assistant</a>.</p>';

    var et = s.stroometiket || { status: "onbekend" };
    h += '<h3 class="aanb-kopje" id="det-' + esc(s.id) + '-contract">Contract en stroom</h3><p>Opzeggen: ' + esc(s.opzeg || "onbekend") + ". Gas: " + (s.gas ? "ja" : "nee, alleen stroom") + ".<br>" +
         "Stroometiket: " + (et.status === "onbekend" ? "nog niet nagekeken." : esc(et.tekst) + ". " + teken(et.herkomst) + ' <span class="bron">bron: ' + esc(et.bron) + "</span>") + "</p>";

    h += '<h3 class="aanb-kopje" id="det-' + esc(s.id) + '-score">Klantervaring</h3><p>' + scoreTekst(s, true) + ". Wij controleren deze reviews niet.</p>";

    h += '<h3 class="aanb-kopje">Bron tarieven</h3><p>' + esc(s.source || "onbekend") + ". Gecontroleerd op " + datumNL(s.verified) + ".</p>";
    h += "</div>";
    return h;
  }

  // ── sorteren en filteren ─────────────────────────────────────────────
  function sorteer(lijst, sleutel, c) {
    var kopie = lijst.slice();
    kopie.sort(function (a, b) {
      switch (sleutel) {
        case "opslag": return a.markup_per_kwh - b.markup_per_kwh || a.name.localeCompare(b.name, "nl");
        case "vast":   return a.fixed_per_month - b.fixed_per_month || a.name.localeCompare(b.name, "nl");
        case "terug":
          return ((tlVoor(b, c.jaar) || {}).opslag_per_kwh || 0) - ((tlVoor(a, c.jaar) || {}).opslag_per_kwh || 0) ||
                 kosten(a, c).totaal - kosten(b, c).totaal;
        case "naam":   return a.name.localeCompare(b.name, "nl");
        default:       return kosten(a, c).totaal - kosten(b, c).totaal || a.name.localeCompare(b.name, "nl");
      }
    });
    return kopie;
  }
  // Filters: gas, ev, batterij, kwartier, api, etiket. "nee" valt af,
  // "onbekend" komt in een apart blok zodat niemand verdwijnt omdat wij iets nog niet weten.
  function filter(lijst, filters) {
    var ja = [], onbekend = [];
    lijst.forEach(function (s) {
      var ok = true, onb = false;
      filters.forEach(function (f) {
        if (f === "gas") { if (!s.gas) ok = false; return; }
        var st = f === "etiket" ? (s.stroometiket || {}).status : kenmerk(s, f).status;
        if (st === "nee") ok = false;
        else if (st !== "ja") onb = true;
      });
      if (ok && !onb) ja.push(s); else if (ok) onbekend.push(s);
    });
    return { ja: ja, onbekend: onbekend };
  }

  function lijstHtml(lijst, c, opts) {
    return lijst.map(function (s, i) { return regelHtml(s, c, (opts && opts.start || 0) + i + 1, opts); }).join("\n");
  }

  // Wat het label op de eerste kaart zegt, per sortering. Op naam is er geen top 3.
  var BADGE = { kosten: "Goedkoopst bij jouw situatie", opslag: "Laagste opslag", vast: "Laagste vaste kosten", terug: "Meeste voor teruglevering" };
  var AANTAL_KAARTEN = 3;

  // De hele lijst: de eerste drie als kaart, daaronder de rest als tabel met kopregel.
  // opts: { sleutel (sortering), open, gekozen, na (html onder de laatste rij, binnen de tabel) }
  function lijstMetTopHtml(lijst, c, opts) {
    opts = opts || {};
    var sleutel = opts.sleutel || "kosten";
    var aantal = BADGE[sleutel] ? Math.min(AANTAL_KAARTEN, lijst.length) : 0;
    var bedrag = function (s) { var k = kosten(s, c); return k.rekening != null ? k.rekening : k.totaal; };
    var eerste = lijst.length ? bedrag(lijst[0]) : 0;
    var h = "";
    if (aantal) {
      h += '<div class="aanb-top">';
      for (var i = 0; i < aantal; i++) {
        var kaart = {};
        if (i === 0) kaart.badge = BADGE[sleutel];
        if (sleutel === "kosten") {
          if (i === 0 && lijst.length > 1) { kaart.delta = "laagste van " + lijst.length; kaart.deltaGoed = true; }
          else if (i > 0) kaart.delta = eur0(bedrag(lijst[i]) - eerste) + " per jaar duurder dan nr. 1";
        }
        h += regelHtml(lijst[i], c, i + 1, { open: opts.open, gekozen: opts.gekozen, kaart: kaart }) + "\n";
      }
      h += "</div>";
    }
    var rest = lijst.slice(aantal);
    if (rest.length || opts.na) {
      h += '<div class="aanb-lijst' + (aantal ? " na-top" : "") + '">';
      h += '<div class="aanb-koprij" aria-hidden="true"><span>Aanbieder</span><span class="r">Opslag</span><span class="r">Vast/mnd</span>' +
           '<span class="r"' + (c.zon ? "" : ' style="visibility:hidden"') + ">Teruglevering</span><span class=\"r\">Score</span>" +
           '<span class="r">' + (c.basis ? "Per maand" : "Per jaar") + '</span><span class="kop-vgl">Vergelijk</span></div>';
      h += lijstHtml(rest, c, { open: opts.open, gekozen: opts.gekozen, start: aantal });
      h += (opts.na || "") + "</div>";
    }
    return h;
  }

  function verschilTekst(lijst, c) {
    if (lijst.length < 2) return "";
    var t = lijst.map(function (s) { return kosten(s, c).totaal; }).sort(function (a, b) { return a - b; });
    return "Bij jouw situatie scheelt het <strong>" + eur0(t[t.length - 1] - t[0]) + " per jaar</strong> tussen de goedkoopste en de duurste aanbieder. Bedragen " +
           (c.btw ? "inclusief" : "zonder") + " btw.";
  }

  // ── vergelijken ──────────────────────────────────────────────────────
  function vergelijkHtml(sel, c, alleenVerschillen) {
    var K = sel.map(function (s) { return kosten(s, c); });
    var f = c.btw ? BTW : 1, rijen = [];
    function r(groep, label, waarden, getallen, twijfel) { rijen.push({ g: groep, l: label, w: waarden, n: getallen, tw: twijfel }); }

    if (K[0].rekening != null) {
      r("Kosten", "Hele stroomrekening per maand", K.map(function (k) { return bedragTekst(k.rekening / 12); }), K.map(function (k) { return k.rekening; }),
        sel.some(function (s) { return isVoorlopig(s, c); }));
    }
    r("Kosten", "Wat de aanbieder rekent per jaar", K.map(function (k) { return bedragTekst(k.totaal); }), K.map(function (k) { return k.totaal; }),
      sel.some(function (s) { return isVoorlopig(s, c); }));
    r("Kosten", "Opslag per kWh", sel.map(function (s) { return ct(s.markup_per_kwh * f) + " ct " + teken(herkomstVan(s, "opslag"), { lijst: true }); }),
      sel.map(function (s) { return s.markup_per_kwh; }), sel.some(function (s) { return herkomstVan(s, "opslag") !== "aanbieder"; }));
    r("Kosten", "Vaste kosten per maand", sel.map(function (s) { return (s.fixed_unconfirmed ? "≈ " : "") + eur2(s.fixed_per_month * f) + " " + teken(herkomstVan(s, "vast"), { lijst: true }); }),
      sel.map(function (s) { return s.fixed_per_month; }), sel.some(function (s) { return herkomstVan(s, "vast") !== "aanbieder"; }));
    r("Teruglevering", "Per kWh", sel.map(function (s) { return terugKort(s, c.jaar) + " " + teken(herkomstVan(s, "teruglevering"), { lijst: true }); }),
      sel.map(function (s) { return -((tlVoor(s, c.jaar) || {}).opslag_per_kwh || 0); }),
      sel.some(function (s) { return herkomstVan(s, "teruglevering") !== "aanbieder"; }));
    r("Teruglevering", "Inhouding telt over", sel.map(function (s) {
      var t = tlVoor(s, c.jaar) || {};
      return !t.opslag_per_kwh ? "n.v.t." : t.methode === "jaaroverschot" && c.jaar === 2026 ? "2026: alleen jaaroverschot" : "elke kWh";
    }));
    r("Teruglevering", "Zonnebonus", sel.map(function (s) {
      var b = s.teruglevering && s.teruglevering.bonus;
      return b ? Math.round(b.pct * 100) + "% " + esc(b.naam) + (b.geldt_voor_batterij === false ? ", niet voor batterijstroom" : "") : "geen";
    }));
    ["ev", "batterij", "kwartier", "api"].forEach(function (fk) {
      r("Slim sturen", KENMERK_LABEL[fk].lang, sel.map(function (s) {
        var k = kenmerk(s, fk);
        return kenmerkWoord(k) + (k.hoe ? ": " + esc(k.hoe) : "") + (k.status !== "onbekend" ? " " + teken(k.herkomst, { lijst: true }) : "");
      }));
    });
    r("Contract en stroom", "Opzeggen", sel.map(function (s) { return esc(s.opzeg || "onbekend"); }));
    r("Contract en stroom", "Levert ook gas", sel.map(function (s) { return s.gas ? "ja" : "nee"; }));
    r("Contract en stroom", "Stroometiket 100% hernieuwbaar", sel.map(function (s) {
      var e = s.stroometiket || {}; return e.status === "ja" ? "ja" : e.status === "nee" ? "nee" : "nog niet nagekeken";
    }));
    r("Klantervaring", "Trustpilot", sel.map(function (s) {
      return s.score == null ? "—" : s.score.toFixed(1).replace(".", ",") + " (" + duizend(s.score_reviews || 0) + " reviews)";
    }));

    var volg = K.map(function (k, i) { return i; }).sort(function (a, b) { return K[a].totaal - K[b].totaal; });
    var a = volg[0], z = volg[volg.length - 1], verschil = K[z].totaal - K[a].totaal;
    var zin;
    if (verschil < 1) {
      zin = "Bij jouw situatie kosten deze aanbieders per jaar vrijwel hetzelfde. Kijk naar de andere verschillen hieronder.";
    } else {
      var delen = [["opslag", "de opslag"], ["vast", "de vaste kosten"], ["terug", "de teruglevering"]].map(function (p) {
        return [Math.abs(K[z][p[0]] - K[a][p[0]]), p[1]];
      }).sort(function (x, y) { return y[0] - x[0]; });
      zin = "Bij jouw situatie is <b>" + esc(sel[a].name) + " " + eur0(verschil) + " per jaar goedkoper</b> dan " + esc(sel[z].name) +
            ". Het grootste verschil zit in " + delen[0][1] + ".";
    }
    if (rijen[0].tw) zin += " Let op: een van de bedragen rust op een tweede bron of aanname.";

    var h = '<p class="vgl-samenvatting">' + zin + "</p>";
    h += '<table class="vgl-tabel"><thead><tr><th scope="col"><span class="sr">Eigenschap</span></th>';
    sel.forEach(function (s) { h += '<th scope="col">' + logoHtml(s) + esc(s.name) + "</th>"; });
    h += "</tr></thead><tbody>";
    var laatste = "", getoond = 0;
    rijen.forEach(function (rw) {
      var kaal = rw.w.map(function (w) { return String(w).replace(/<[^>]+>/g, "").trim(); });
      var gelijk = kaal.every(function (w) { return w === kaal[0]; });
      if (alleenVerschillen && gelijk) return;
      getoond++;
      if (rw.g !== laatste) { h += '<tr class="vgl-groep"><th scope="colgroup" colspan="' + (sel.length + 1) + '">' + rw.g + "</th></tr>"; laatste = rw.g; }
      var best = -1;
      if (rw.n && !rw.tw && !gelijk) { best = 0; for (var i = 1; i < rw.n.length; i++) if (rw.n[i] < rw.n[best]) best = i; }
      h += '<tr><th scope="row">' + rw.l + "</th>";
      rw.w.forEach(function (w, i) {
        h += "<td" + (i === best ? ' class="vgl-laagst"' : "") + ">" + w + (i === best ? '<span class="sr"> (laagste)</span>' : "") + "</td>";
      });
      h += "</tr>";
    });
    if (!getoond) h += '<tr><td colspan="' + (sel.length + 1) + '">Geen verschillen gevonden.</td></tr>';
    h += "</tbody></table>";
    h += '<p class="vgl-noot">Groen = laagste van deze selectie, alleen als geen van de bedragen op een tweede bron of aanname rust. Bedragen ' +
         (c.btw ? "inclusief" : "zonder") + " btw over opslag en vaste kosten.</p>";
    return h;
  }

  return {
    BTW: BTW, HERKOMST: HERKOMST, KENMERK_LABEL: KENMERK_LABEL, VEROUDERD_DAGEN: VEROUDERD_DAGEN,
    esc: esc, duizend: duizend, eur0: eur0, eur2: eur2, ct: ct, datumNL: datumNL, dagenOud: dagenOud, bedragTekst: bedragTekst,
    standaardSituatie: standaardSituatie, netAfname: netAfname, batEffect: batEffect, kiesScenario: kiesScenario, rekenbasis: rekenbasis, kosten: kosten, maandJaar: maandJaar,
    herkomstVan: herkomstVan, verouderd: verouderd, teken: teken, isVoorlopig: isVoorlopig,
    terugKort: terugKort, terugLang: terugLang, tlVoor: tlVoor, taxesVoor: taxesVoor, zonUit: zonUit, kenmerk: kenmerk,
    logoHtml: logoHtml, regelHtml: regelHtml, lijstHtml: lijstHtml, lijstMetTopHtml: lijstMetTopHtml, sorteer: sorteer, filter: filter,
    verschilTekst: verschilTekst, vergelijkHtml: vergelijkHtml
  };
});
