// Pagina /batterijen-van-anderen. De cijfers staan kant-en-klaar in het ontvangstpunt (ontvangstpunt/delen.mjs).
(function () {
  "use strict";
  var ADRES = "https://batterij.ontvangstpunt.workers.dev";   // gelijk aan batterij-besparing.js en vercel.json
  if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) ADRES = "http://localhost:8787";
  var $ = function (id) { return document.getElementById(id); }, o = null, gekozen = null, filter = "alle", dagNu = -1;
  function eur(c) { return (c < 0 ? "-" : "") + "€ " + (Math.abs(c) / 100).toLocaleString("nl-NL", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function num(x) { return x.toLocaleString("nl-NL", { maximumFractionDigits: 1 }); }
  function datum(s, lang) { return new Date(s + "T12:00:00").toLocaleDateString("nl-NL", lang ? { weekday: "long", day: "numeric", month: "long" } : { day: "numeric", month: "short" }); }
  function dag(i) { var d = new Date(o.van + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + i); return d.toISOString().slice(0, 10); }
  var STAND = { leverancier: "leverancier stuurt aan", handelen: "maximaal handelen", evenwicht: "evenwichtig", eigen: "maximaal eigen gebruik" }, stand = "";
  function maat(b) { return b.kwh === 3 ? "3 kWh of kleiner" : b.kwh === 30 ? "30 kWh of groter" : "ongeveer " + b.kwh + " kWh"; }

  function teken() {
    var v = gekozen ? gekozen.d.map(function (x) { return x && x[0]; }) : o.dagen, el = $("graf");
    $("kopDagen").textContent = gekozen ? "Batterij van " + maat(gekozen) + ", " + (gekozen.zon ? "met" : "zonder") + " zonnepanelen" + (STAND[gekozen.stand] ? ", " + STAND[gekozen.stand] : "") : "Middelste besparing per dag";
    var B = Math.max(300, el.clientWidth || 600), H = 220, L = 50, T = 10, O = 24, vak = (B - L - 6) / v.length, goed = v.filter(function (x) { return x != null; });
    var hi = Math.max.apply(0, goed.concat(20)), lo = Math.min.apply(0, goed.concat(0)), ruw = (hi - lo) / 4, stap = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000].find(function (x) { return x >= ruw; }) || ruw;
    hi = Math.ceil(hi / stap) * stap; lo = Math.floor(lo / stap) * stap;
    var Y = function (x) { return T + (hi - x) / (hi - lo) * (H - T - O); }, s = "", om = Math.ceil(62 / vak);
    for (var t = lo; t <= hi; t += stap) s += '<line class="' + (t === 0 ? "nul" : "raster") + '" x1="' + L + '" x2="' + (B - 6) + '" y1="' + Y(t) + '" y2="' + Y(t) + '"/><text class="as" x="' + (L - 6) + '" y="' + (Y(t) + 4) + '" text-anchor="end">' + eur(t) + "</text>";
    v.forEach(function (x, i) {
      var l = L + i * vak;
      if (i % om === 0 && l < B - 40) s += '<text class="as" x="' + l + '" y="' + (H - 6) + '">' + datum(dag(i)) + "</text>";
      if (x != null) s += '<rect class="' + (x < 0 ? "min" : "plus") + (i === dagNu ? " aan" : "") + '" x="' + (l + 1) + '" width="' + (vak - 2) + '" y="' + Math.min(Y(0), Y(x)) + '" height="' + Math.max(1, Math.abs(Y(x) - Y(0))) + '" rx="2"/>';
    });
    var oud = document.activeElement && el.contains(document.activeElement);
    el.innerHTML = '<svg viewBox="0 0 ' + B + " " + H + '" role="img" tabindex="0" aria-label="Besparing per dag, van ' + eur(Math.min.apply(0, goed)) + " tot " + eur(Math.max.apply(0, goed)) + '. Kies een dag met de pijltjestoetsen.">' + s + "</svg>";
    var svg = el.firstChild; if (oud) svg.focus();
    function wijs(i) { i = Math.max(0, Math.min(v.length - 1, i)); if (i !== dagNu) { dagNu = i; teken(); } }
    function plek(e) { var r = svg.getBoundingClientRect(); wijs(Math.floor(((e.clientX - r.left) * B / r.width - L) / vak)); }
    svg.addEventListener("pointermove", plek); svg.addEventListener("pointerdown", plek);
    svg.addEventListener("keydown", function (e) { var k = { ArrowRight: 1, ArrowLeft: -1 }[e.key]; if (k) { e.preventDefault(); wijs(dagNu < 0 ? 0 : dagNu + k); } });
    var x = dagNu < 0 ? undefined : v[dagNu], wanneer = dagNu < 0 ? "" : datum(dag(dagNu), true);
    $("dagTekst").textContent = dagNu < 0 ? "Kies een dag in de grafiek." : x == null ? "Van " + wanneer + " zijn er geen cijfers." :
      "Op " + wanneer + (x < 0 ? " kostte " : " bespaarde ") + (gekozen ? "deze batterij " : "de middelste batterij ") + eur(Math.abs(x)) + "." +
      (gekozen ? " Er ging " + num(gekozen.d[dagNu][1]) + " kWh in en er kwam " + num(gekozen.d[dagNu][2]) + " kWh uit." : "");
  }
  function lijst() {
    var l = o.batterijen.filter(function (b) { return (!stand || b.stand === stand) && (filter === "alle" || (filter === "zon" ? b.zon : filter === "geen" ? !b.zon : b.kwh <= 5)); }), top = Math.max.apply(0, o.batterijen.map(function (b) { return b.som; }).concat(1));
    $("leeg").hidden = !!l.length;
    $("lijst").innerHTML = l.map(function (b) { return '<button type="button" class="bat" data-i="' + o.batterijen.indexOf(b) + '" aria-pressed="' + (b === gekozen) + '"><span>' + maat(b) + '</span><span class="z">' + (b.zon ? "met" : "zonder") + ' zonnepanelen<br>' + (STAND[b.stand] || "instelling onbekend") + '</span><span class="b" aria-hidden="true"><i style="width:' + Math.max(0, b.som / top * 100) + '%"></i></span><span class="e">' + eur(b.som) + "</span></button>"; }).join("");
  }
  $("lijst").addEventListener("click", function (e) {
    var k = e.target.closest(".bat"); if (!k) return; var b = o.batterijen[+k.dataset.i]; gekozen = gekozen === b ? null : b;
    document.querySelectorAll(".bat").forEach(function (x) { x.setAttribute("aria-pressed", gekozen === o.batterijen[+x.dataset.i]); });
    teken(); if (gekozen) $("kopDagen").scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  });
  $("filter").addEventListener("click", function (e) {
    if (!e.target.dataset.f) return; filter = e.target.dataset.f;
    document.querySelectorAll("#filter button").forEach(function (x) { x.setAttribute("aria-pressed", x === e.target); }); lijst();
  });
  $("standFilter").innerHTML = '<option value="">Alle instellingen</option>' + Object.keys(STAND).map(function (k) { return '<option value="' + k + '">' + STAND[k].charAt(0).toUpperCase() + STAND[k].slice(1) + "</option>"; }).join("");
  $("standFilter").addEventListener("change", function () { stand = this.value; lijst(); });
  var breed = innerWidth; addEventListener("resize", function () { if (o && o.batterijen && innerWidth !== breed) { breed = innerWidth; teken(); } });

  fetch(ADRES + "/v1/overzicht").then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); }).then(function (j) {
    o = j; $("laden").hidden = true;
    if (!j.batterijen) {
      $("teWeinig").hidden = false;
      $("weinigTekst").textContent = "Er " + (j.n === 1 ? "doet nu 1 batterij" : "doen nu " + (j.n || "nog geen") + " batterijen") + " mee. Vanaf " + j.nodig + " laten we de cijfers zien. Met minder zou je soms kunnen raden van wie ze zijn.";
      return;
    }
    $("overzicht").hidden = false; $("periode").textContent = datum(j.van) + " tot en met " + datum(j.tot);
    $("mid").textContent = eur(j.mid); $("midKwh").textContent = eur(j.midKwh); $("aantal").textContent = j.n; lijst(); teken();
  }).catch(function () { $("laden").textContent = "De cijfers zijn nu niet op te halen. Probeer het later opnieuw."; });
})();
