/*
 * jaarafrekening-model.js - rekenmodel achter /jaarafrekening-check
 *
 * Rekent een stroomafrekening na die over 1 januari 2027 heen loopt. Tot en met
 * 31 december 2026 gaat teruglevering van je afname af (salderen). Daarna betaal je
 * alle afname en krijg je voor alle teruglevering de vergoeding.
 * Alleen vast en variabel contract. Alle bedragen in euro.
 *
 * Draait in de browser (window.JaarafrekeningModel, na dyn-model.js) en in Node.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./dyn-model.js"));
  else root.JaarafrekeningModel = factory(root.DynModel);
})(typeof self !== "undefined" ? self : this, function (DM) {
  "use strict";

  var BTW = 1.21, DAG = 864e5;
  // Vaste bedragen van beide jaren. Staan hier en niet in config.json, omdat die op
  // 1 januari naar 2027 overgaat (scripts/jaarovergang.js) en deze pagina beide nodig heeft.
  // tests/jaarafrekening.test.js vergelijkt ze met config.json.
  var JAAR = {
    2026: { eb: 0.0916, vermindering: 519.80,
      netbeheer: { Coteq: 456.35, Enexis: 475.84, Liander: 478.04, Rendo: 444.97, Stedin: 476.76, "Westland Infra": 500.17 } },
    2027: { eb: 0.0880, vermindering: 519.58,
      netbeheer: { Coteq: 465.10, Enexis: 550.19, Liander: 582.45, Rendo: 499.60, Stedin: 556.86, "Westland Infra": 493.29 } }
  };

  function datum(s) { var d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || ""); return d ? Date.UTC(+d[1], d[2] - 1, +d[3]) : NaN; }

  // Dagen voor en na de knip; van en tot tellen allebei mee.
  function periode(van, tot) {
    var a = datum(van), b = datum(tot), knip = Date.UTC(2027, 0, 1);
    if (isNaN(a) || isNaN(b) || b < a) return null;
    var totaal = Math.round((b - a) / DAG) + 1;
    var d1 = Math.max(0, Math.min(totaal, Math.round((knip - a) / DAG)));
    return { d1: d1, d2: totaal - d1, totaal: totaal };
  }

  // Tarief op de nota naar een prijs met energiebelasting en btw.
  // soort: 'allin' | 'metbtw' (met btw, zonder energiebelasting) | 'kaal' (zonder beide)
  function allin(prijs, soort, jaar) {
    if (soort === "kaal") return (prijs + JAAR[jaar].eb) * BTW;
    if (soort === "metbtw") return prijs + JAAR[jaar].eb * BTW;
    return prijs;
  }
  function kaal(allinPrijs, jaar) { return allinPrijs / BTW - JAAR[jaar].eb; }

  /*
   * p: { van, tot, a1, t1, a2, t2          kWh afname en teruglevering, deel 1 en deel 2
   *      prijs, prijsSoort, prijs2          EUR/kWh; prijs2 (zelfde soort) alleen als het tarief wijzigde
   *      vergoeding, tlKosten               EUR/kWh, voor teruglevering
   *      vast: null of { levering, netbeheerder }   EUR per maand, naam }
   */
  function bereken(p) {
    var per = periode(p.van, p.tot);
    if (!per) return null;
    var soort = p.prijsSoort || "allin";
    var p1 = allin(p.prijs, soort, 2026), p2, afgeleid = p.prijs2 == null;
    if (!afgeleid) p2 = allin(p.prijs2, soort, 2027);
    else if (per.d1 === 0) p2 = allin(p.prijs, soort, 2027);
    else p2 = (kaal(p1, 2026) + JAAR[2027].eb) * BTW;   // zelfde kale prijs, belasting van 2027
    var a1 = per.d1 ? p.a1 : 0, t1 = per.d1 ? p.t1 : 0, a2 = per.d2 ? p.a2 : 0, t2 = per.d2 ? p.t2 : 0;
    var v = p.vergoeding || 0, tk = p.tlKosten || 0;
    var weg = Math.min(a1, t1), over = t1 - weg;

    var r = {
      per: per, p1: p1, p2: p2, a1: a1, t1: t1, a2: a2, t2: t2, weggestreept: weg, overschot: over,
      netto1: (a1 - weg) * p1, over1: over * v, afname2: a2 * p2, terug2: t2 * v,
      tlKosten1: t1 * tk, tlKosten2: t2 * tk, levering: 0, netbeheer: 0, korting: 0
    };
    if (p.vast) {
      r.levering = (p.vast.levering || 0) * 12 / 365 * per.totaal;
      var n1 = JAAR[2026].netbeheer[p.vast.netbeheerder] || 0, n2 = JAAR[2027].netbeheer[p.vast.netbeheerder] || 0;
      r.netbeheer = (n1 * per.d1 + n2 * per.d2) / 365;
      r.korting = (JAAR[2026].vermindering * per.d1 + JAAR[2027].vermindering * per.d2) / 365 * BTW;
    }
    r.deel1 = r.netto1 - r.over1 + r.tlKosten1;
    r.deel2 = r.afname2 - r.terug2 + r.tlKosten2;
    r.vast = r.levering + r.netbeheer - r.korting;
    r.totaal = r.deel1 + r.deel2 + r.vast;

    // Bekende fouten: wat zou er op de nota staan?
    r.fouten = [];
    function fout(id, bedrag) { if (Math.abs(bedrag - r.totaal) > 1) r.fouten.push({ id: id, bedrag: bedrag }); }
    if (per.d1) fout("niet-gesaldeerd", r.totaal + weg * (p1 - v));
    if (per.d1 && per.d2) {
      var A = a1 + a2, T = t1 + t2, g = Math.min(A, T);
      var gem = A > 0 ? (a1 * p1 + a2 * p2) / A : 0;
      fout("heel-jaar-gesaldeerd", (A - g) * gem - (T - g) * v + r.tlKosten1 + r.tlKosten2 + r.vast);
    }
    if (over > 0 && v) fout("overschot-niet-vergoed", r.totaal + r.over1);
    if (per.d2 && t2 > 0 && v) fout("deel2-niet-vergoed", r.totaal + r.terug2);
    if (p.vast) fout("korting-vergeten", r.totaal + r.korting);

    // Vanaf 2027 minstens de helft van de kale prijs
    r.kaal2 = kaal(p2, 2027);
    r.minVergoeding = r.kaal2 / 2;
    r.teLaag = per.d2 > 0 && t2 > 0 && v < r.minVergoeding - 0.0005;
    return r;
  }

  // Vergelijk met de nota. verschil > 0: de nota is hoger dan de berekening.
  function vergelijk(r, nota) {
    var verschil = nota - r.totaal;
    var bruto = r.netto1 + r.afname2 + r.over1 + r.terug2;
    var marge = Math.max(10, 0.02 * bruto);
    if (Math.abs(verschil) <= marge) return { klopt: true, verschil: verschil, fout: null };
    var best = null;
    r.fouten.forEach(function (f) {
      var d = Math.abs(nota - f.bedrag);
      if (d <= Math.max(5, 0.01 * bruto) && (!best || d < best.d)) best = { id: f.id, bedrag: f.bedrag, d: d };
    });
    return { klopt: false, verschil: verschil, fout: best && best.id };
  }

  // Geen meterstand van 1 januari: verdeel het totaal met de profielen van dyn-model.js.
  // Zoekt het huis (verbruik en panelen) dat in deze periode precies A afneemt en T teruglevert.
  function schat(van, tot, A, T) {
    var per = periode(van, tot);
    if (!per) return null;
    if (!per.d1 || !per.d2) return per.d1 ? { a1: A, t1: T, a2: 0, t2: 0 } : { a1: 0, t1: 0, a2: A, t2: T };
    var w1 = [], w2 = [], m, d0 = datum(van), i;
    for (m = 0; m < 12; m++) { w1.push(0); w2.push(0); }
    for (i = 0; i < per.totaal; i++) {
      var d = new Date(d0 + i * DAG), mm = d.getUTCMonth(), n = DM.daysInMonth(d.getUTCFullYear(), mm);
      (i < per.d1 ? w1 : w2)[mm] += 1 / n;
    }
    var maanden = [];
    for (m = 0; m < 12; m++) maanden.push({ y: 2026, m: m });
    var vlak = new Array(24).fill(100), vb = Math.max(1, A + 0.3 * T), pan = T / 0.7 / DM.SOLAR_PER_PANEL, s;
    function som(r, w, k) { return r.maanden.reduce(function (t, x, j) { return t + x[k] * w[j]; }, 0); }
    for (i = 0; i < 40; i++) {
      var r = DM.runYear({ months: maanden, epexFor: function () { return vlak.slice(); }, contract: "vast",
        vastPrijs: 0.3, vastTerug: 0.05, verbruik: vb, panelen: pan, saldering: false });
      s = { a1: som(r, w1, "impKwh"), t1: som(r, w1, "expKwh"), a2: som(r, w2, "impKwh"), t2: som(r, w2, "expKwh") };
      var fa = A / Math.max(1e-6, s.a1 + s.a2), ft = T > 0 ? T / Math.max(1e-6, s.t1 + s.t2) : 0;
      if (Math.abs(fa - 1) < 0.001 && (T <= 0 || Math.abs(ft - 1) < 0.001)) break;
      vb = Math.min(60000, vb * fa); pan = Math.min(200, pan * ft);
    }
    var qa = s.a1 / Math.max(1e-6, s.a1 + s.a2), qt = T > 0 ? s.t1 / Math.max(1e-6, s.t1 + s.t2) : 0;
    return { a1: A * qa, t1: T * qt, a2: A * (1 - qa), t2: T * (1 - qt) };
  }

  return { JAAR: JAAR, BTW: BTW, periode: periode, allin: allin, kaal: kaal, bereken: bereken, vergelijk: vergelijk, schat: schat };
});
