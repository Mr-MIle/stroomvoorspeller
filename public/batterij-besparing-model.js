// Rekenmodel van /batterij-besparing: wat kostte je stroom met batterij, en wat had hij zonder gekost?
// Invoer: tellerstanden in Wh [tijd, afname, teruglevering, geladen, ontladen, lading]. Geen DOM hier.
// Tests: tests/batterij-besparing.test.js. Ontwerp: per kwartier de batterij van de meter aftrekken.
(function (root) {
  "use strict";
  var KW = 900, MAX_GAT = 3700, MAX_KWH = 20;   // gat van hooguit een uur; 20 kWh per kwartier = 80 kW
  var REGELS_VANAF = 2027;                      // zonder salderen; oudere dagen rekenen we met deze regels

  // Dagen uit het ontvangstpunt uitpakken: zie codeer() in ontvangstpunt/worker.mjs.
  function uitpakken(dagen) {
    var uit = [];
    dagen.forEach(function (d) {
      var s = d.b;
      d.r.forEach(function (x) { s = [s[0] + x[0], s[1] + x[1], s[2] + x[2], s[3] + x[3], s[4] + x[4]]; uit.push(s.concat(x[5] == null ? null : x[5])); });
    });
    return uit.sort(function (a, b) { return a[0] - b[0]; });
  }

  // Prijslijst uit /data/archief15 omzetten: begin van het kwartier (Unix) -> [EUR/kWh, "jjjj-mm-dd", uur].
  function prijsTabel(lijst, uit) {
    uit = uit || new Map();
    lijst.forEach(function (p) { if (typeof p.price === "number") uit.set(Date.parse(p.time) / 1000, [p.price / 1000, p.time.slice(0, 10), +p.time.slice(11, 13)]); });
    return uit;
  }

  // Ontbreekt een kwartier (21 november 2026 bijvoorbeeld), dan geldt de uurprijs uit /data/archief.
  function vulMetUurprijs(lijst, tabel) {
    lijst.forEach(function (p) {
      if (typeof p.price !== "number") return;
      var t = Date.parse(p.time) / 1000;
      for (var i = 0; i < 4; i++) if (!tabel.has(t + i * KW)) tabel.set(t + i * KW, [p.price / 1000, p.time.slice(0, 10), +p.time.slice(11, 13)]);
    });
    return tabel;
  }

  function blokVoor(basis, jaar) {
    var pj = (basis && basis.per_jaar) || {}, k = Object.keys(pj).filter(function (j) { return /^\d{4}$/.test(j) && +j <= jaar; }).sort().pop();
    return k ? Object.assign({}, basis, pj[k]) : (basis || {});
  }
  // Tarieven per jaar uit config.json. keuze: {leverancier} of {opslag, terug} in EUR per kWh zonder btw.
  function tarieven(config, keuze) {
    var lev = config.suppliers.find(function (s) { return s.id === keuze.leverancier; }) || config.suppliers.find(function (s) { return s.id === "average"; });
    var eigen = keuze.leverancier === "eigen", cache = {}, t = config.taxes, bj = (config.belasting_per_jaar || {}).jaren || {};
    return function (jaar) {
      jaar = Math.max(jaar, REGELS_VANAF);
      return cache[jaar] = cache[jaar] || {
        eb: bj[jaar] ? bj[jaar].eb : +blokVoor(t, jaar).energiebelasting_per_kwh,
        btw: +blokVoor(t, jaar).btw_factor,
        opslag: eigen ? keuze.opslag : +lev.markup_per_kwh,
        terug: eigen ? -keuze.terug : (+blokVoor(lev.teruglevering, jaar).opslag_per_kwh || 0),
      };
    };
  }
  function kosten(prijs, t, afname, terug) { return afname * (prijs + t.opslag + t.eb) * t.btw - terug * (prijs + t.terug); }

  // Meter zonder batterij. d = ontladen - geladen (kWh). Stilstand verandert niets, ook niet als er in één
  // kwartier zowel afname als teruglevering was: gewoon alles wegstrepen zou daar een verschil verzinnen.
  function zonderBatterij(afname, terug, d) {
    if (d >= 0) { var e = Math.max(0, terug - d); return [afname + d - (terug - e), e]; }
    var i = Math.max(0, afname + d); return [i, terug - d - (afname - i)];
  }

  function bereken(standen, prijzen, tarief) {
    var perDag = {}, tot = { met: 0, zonder: 0, bespaard: 0, afname: 0, terug: 0, geladen: 0, ontladen: 0, kwartieren: 0 };
    var fout = { gat: 0, sprong: 0, geenPrijs: 0 }, eerste = null, laatste = null;
    var j = 0, n = standen.length;
    if (n < 2) return { totaal: tot, dagen: [], fout: fout, lading: null };
    function stand(t) {   // standen op tijd t, rechtlijnig tussen de 2 berichten eromheen
      while (j < n - 2 && standen[j + 1][0] <= t) j++;
      while (j > 0 && standen[j][0] > t) j--;
      var a = standen[j], b = standen[j + 1];
      if (a[0] === t) return a;
      if (b[0] === t) return b;
      if (a[0] > t || b[0] < t || b[0] - a[0] > MAX_GAT) return null;
      var f = (t - a[0]) / (b[0] - a[0]);
      for (var i = 1; i < 5; i++) if (b[i] < a[i]) return null;
      return a.map(function (x, i) { return i > 4 ? x : x + (b[i] - x) * f; });
    }
    var begin = Math.ceil(standen[0][0] / KW) * KW, eind = Math.floor(standen[n - 1][0] / KW) * KW;
    for (var t = begin; t < eind; t += KW) {
      // Kwartieren in een groter gat tellen niet mee, ook niet als er precies op de rand een stand is.
      var a = stand(t), b = stand(t + KW);
      if (!a || !b) { fout.gat++; continue; }
      var v = [1, 2, 3, 4].map(function (i) { return (b[i] - a[i]) / 1000; });
      if (v.some(function (x) { return x < 0 || x > MAX_KWH; })) { fout.sprong++; continue; }
      var p = prijzen.get(t);
      if (!p) { fout.geenPrijs++; continue; }
      var tr = tarief(+p[1].slice(0, 4)), z = zonderBatterij(v[0], v[1], v[3] - v[2]);
      var met = kosten(p[0], tr, v[0], v[1]), zonder = kosten(p[0], tr, z[0], z[1]);
      var d = perDag[p[1]] = perDag[p[1]] || { datum: p[1], met: 0, zonder: 0, bespaard: 0, geladen: 0, ontladen: 0, afname: 0, terug: 0, kwartieren: 0,
        uren: Array.from({ length: 24 }, function () { return { n: 0, prijs: 0, met: 0, zonder: 0, bespaard: 0 }; }) };
      [tot, d].forEach(function (x) {
        x.met += met; x.zonder += zonder; x.bespaard += zonder - met; x.kwartieren++;
        x.afname += v[0]; x.terug += v[1]; x.geladen += v[2]; x.ontladen += v[3];
      });
      var u = d.uren[p[2]];
      u.n++; u.prijs += (p[0] + tr.opslag + tr.eb) * tr.btw; u.met += v[0] - v[1]; u.zonder += z[0] - z[1]; u.bespaard += zonder - met;
      if (a[5] != null && eerste == null) eerste = a[5];
      if (b[5] != null) laatste = b[5];
    }
    var dagen = Object.keys(perDag).sort().map(function (k) { perDag[k].uren.forEach(function (u) { if (u.n) u.prijs /= u.n; }); return perDag[k]; });
    return { totaal: tot, dagen: dagen, fout: fout, lading: eerste == null ? null : [eerste, laatste] };
  }

  // Signalen dat er iets verkeerd gekoppeld is. Liever een vraag stellen dan een fout bedrag tonen.
  function controle(r) {
    var t = r.totaal, uit = [];
    if (t.kwartieren < 96) return uit;
    if (t.ontladen > t.geladen + 15) uit.push("batterij_omgewisseld");
    if (t.geladen + t.ontladen < 0.1) uit.push("batterij_stil");
    if (t.afname + t.terug < 0.1) uit.push("meter_stil");
    return uit;
  }

  var api = { uitpakken: uitpakken, prijsTabel: prijsTabel, vulMetUurprijs: vulMetUurprijs, tarieven: tarieven, kosten: kosten, zonderBatterij: zonderBatterij, bereken: bereken, controle: controle };
  if (typeof module === "object" && module.exports) module.exports = api; else root.BatterijBesparing = api;
})(typeof self !== "undefined" ? self : this);
