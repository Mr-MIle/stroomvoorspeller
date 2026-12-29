/*
 * salderen-model.js - rekenmodel achter /salderen-berekenen
 *
 * Wat kost het einde van de salderingsregeling (1 januari 2027)? Dezelfde
 * simulatie als /dynamisch-berekenen (dyn-model.js: echte uurprijzen, zon- en
 * verbruiksprofielen), één keer gedraaid; daarna rekent dit bestand dezelfde
 * kWh af met en zonder saldering. Alle prijzen en belastingen zijn in beide
 * jaren gelijk, zodat het verschil alleen het einde van salderen is.
 *
 * Draait in de browser (window.SalderenModel, na dyn-model.js) en in Node
 * (module.exports), zodat build-salderen.js exact hetzelfde rekent als de pagina.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./dyn-model.js"));
  else root.SalderenModel = factory(root.DynModel);
})(typeof self !== "undefined" ? self : this, function (DM) {
  "use strict";

  var BTW = DM.BTW, EB = DM.EB;

  // Teruglevering uit config.json: opslag_per_kwh > 0 is een bonus, < 0 zijn kosten.
  // Een blok per_jaar geldt vanaf dat jaar (zelfde regel als aanbieders-render.js).
  function tlVoor(s, jaar) {
    var t = (s && s.teruglevering) || {}, pj = t.per_jaar, best = null, uit = {}, k;
    for (k in t) if (k !== "per_jaar") uit[k] = t[k];
    if (pj) for (k in pj) if (/^\d{4}$/.test(k) && +k <= jaar && (!best || +k > +best)) best = k;
    if (best) for (k in pj[best]) uit[k] = pj[best][k];
    return uit;
  }

  // Contract uit een aanbieder van config.json (dynamisch).
  function dynContract(s) {
    // na de jaarovergang staat de regel van 2026 in teruglevering.vorig (scripts/jaarovergang.js)
    var vorig = ((s.teruglevering || {}).vorig || {})["2026"];
    var t26 = vorig || tlVoor(s, 2026), t27 = tlVoor(s, 2027);
    return {
      soort: "dyn",
      markup: s.markup_zon_per_kwh || s.markup_per_kwh || 0,   // sommige aanbieders rekenen bij teruglevering een andere opslag
      tlv2026: -(t26.opslag_per_kwh || 0),
      tlv2027: -(t27.opslag_per_kwh || 0),
      // bij "jaaroverschot" rekent de aanbieder in 2026 alleen over wat je meer teruglevert dan je afneemt
      alleenOverschot2026: t26.methode === "jaaroverschot"
    };
  }

  /*
   * p: { months, epexFor, verbruik, panelen, hpKwh, evKwh, profiel, batKwh,
   *      contract: { soort: 'vast', prijs, terug }               (EUR/kWh, all-in en netto vergoeding)
   *             of { soort: 'dyn', markup, tlv2026, tlv2027, alleenOverschot2026 } }
   * Geeft de jaarrekening voor stroom (zonder vastrecht en netbeheer) in 2026 en 2027.
   */
  function bereken(p) {
    var c = p.contract;
    var o = {
      months: p.months, epexFor: p.epexFor,
      verbruik: p.verbruik, panelen: p.panelen, hpKwh: p.hpKwh || 0, evKwh: p.evKwh || 0,
      evMode: "slim", profiel: p.profiel || "avond", batKwh: p.batKwh || 0,
      saldering: false
    };
    if (c.soort === "dyn") { o.contract = "dyn"; o.markup = c.markup; o.tlv = c.tlv2027; }
    else { o.contract = "vast"; o.vastPrijs = c.prijs; o.vastTerug = c.terug; }
    var t = DM.runYear(o);

    var imp = t.impKwh, exp = t.expKwh, g = Math.min(imp, exp), over = exp - g;
    var k2026, k2027 = t.jaarkosten, terugWaarde2027, salderWaarde;
    if (c.soort === "dyn") {
      var beurs = t.expRev + exp * c.tlv2027;           // teruglevering x kale beursprijs, excl. btw
      var tlvKwh = c.alleenOverschot2026 ? over : exp;
      k2026 = t.impCost - beurs * BTW - g * EB * BTW + tlvKwh * c.tlv2026;
      salderWaarde = EB * BTW;                          // wat salderen per kWh oplevert
      terugWaarde2027 = exp > 0 ? (beurs - exp * c.tlv2027) / exp : 0;
    } else {
      k2026 = t.impCost - g * c.prijs - over * c.terug;
      salderWaarde = c.prijs;
      terugWaarde2027 = c.terug;
    }
    k2026 += DM.schijfCorrectie(imp - g);                // k2027 heeft de tweede schijf al uit runYear
    return {
      afname: imp, terug: exp, gesaldeerd: g, overschot: over,
      opwek: t.solarGen, zelf: t.solToLoad, verbruik: t.loadTot,
      afnameKosten: t.impCost, gemAfname: imp > 0 ? t.impCost / imp : 0,
      k2026: k2026, k2027: k2027, verschil: k2027 - k2026,
      salderWaarde: salderWaarde, terugWaarde2027: terugWaarde2027
    };
  }

  // Wat helpt vanaf 2027: zelfde situatie met één ding anders, in euro per jaar minder (2027).
  function opties(p, basis) {
    function met(extra) {
      var q = {}, k;
      for (k in p) q[k] = p[k];
      for (k in extra) q[k] = extra[k];
      return basis.k2027 - bereken(q).k2027;
    }
    var uit = {};
    if ((p.profiel || "avond") === "avond") uit.overdag = met({ profiel: "dag" });
    if (!p.batKwh) uit.batterij5 = met({ batKwh: 5 });
    return uit;
  }

  return { tlVoor: tlVoor, dynContract: dynContract, bereken: bereken, opties: opties, BTW: BTW, EB: EB,
           SOLAR_PER_PANEL: DM.SOLAR_PER_PANEL };
});
