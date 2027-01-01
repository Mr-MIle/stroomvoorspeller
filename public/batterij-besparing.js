// Pagina /batterij-besparing. Rekenen gebeurt in batterij-besparing-model.js; hier alleen ophalen en tonen.
(function () {
  "use strict";
  // Adres van het ontvangstpunt (map ontvangstpunt/). Leeg = koppelen is nog niet open.
  // Hetzelfde adres moet in connect-src in vercel.json staan en in const.py van de Home Assistant-integratie.
  var ADRES = "https://batterij.ontvangstpunt.workers.dev";
  if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) ADRES = "http://localhost:8787";

  var M = window.BatterijBesparing, $ = function (id) { return document.getElementById(id); };
  var NAAM = "sv.batterij.naam", SLEUTEL = "sv.batterij.sleutel", KEUZE = "sv.batterij.keuze", GOED = /^sv1_[A-Za-z0-9_-]{43}$/;
  function lees(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function zet(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); return true; } catch (e) { return false; } }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
  function eur(x) { return (x < 0 && Math.abs(x) >= .005 ? "-" : "") + "€ " + Math.abs(x).toLocaleString("nl-NL", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function num(x, d) { return x.toLocaleString("nl-NL", { minimumFractionDigits: d, maximumFractionDigits: d }); }
  function datum(s, lang) { return new Date(s + "T12:00:00").toLocaleDateString("nl-NL", lang ? { weekday: "long", day: "numeric", month: "long" } : { day: "numeric", month: "short" }); }

  var sleutel = lees(SLEUTEL); if (!GOED.test(sleutel || "")) sleutel = null;
  var keuze = {}; try { keuze = JSON.parse(lees(KEUZE)) || {}; } catch (e) {}
  keuze = Object.assign({ leverancier: "average", opslag: 2, terug: 0, onbalans: false }, keuze);
  var config = null, prijzen = new Map(), maandKlaar = {}, standen = [], voorbeeld = true, periode = 30, gekozenDag = null, geladenVanaf = Infinity, laatst = null, poll = null;

  function vraag(methode, pad, inhoud) {
    return fetch(ADRES + pad, { method: methode, headers: { Authorization: "Bearer " + sleutel }, cache: "no-store", body: inhoud ? JSON.stringify(inhoud) : undefined }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) { var e = new Error(j.fout || "storing"); e.status = r.status; throw e; } return j; });
    });
  }
  function json(u) { return fetch(u).then(function (r) { if (!r.ok) throw new Error(u + " " + r.status); return r.json(); }); }
  function laadPrijzen(lijst) {
    var ms = {};
    // Een dag rek aan beide kanten: de standen zijn in UTC, de prijsbestanden in Nederlandse tijd.
    if (lijst.length) for (var t = lijst[0][0] - 86400; t <= lijst[lijst.length - 1][0] + 86400; t += 86400) ms[new Date(t * 1000).toISOString().slice(0, 7)] = 1;
    return Promise.all(Object.keys(ms).map(function (m) {
      return maandKlaar[m] = maandKlaar[m] || json("/data/archief15/" + m + ".json").catch(function () { return { prices: [] }; }).then(function (j) {
        M.prijsTabel(j.prices, prijzen);
        return json("/data/archief/" + m + ".json").then(function (u) { M.vulMetUurprijs(u.prices, prijzen); }, function () {});
      });
    }));
  }

  // ---------- resultaat ----------
  function binnenPeriode() {
    if (!standen.length || periode === 0) return standen;
    var grens = standen[standen.length - 1][0] - periode * 86400; return standen.filter(function (s) { return s[0] >= grens; });
  }
  var FOUT = {
    batterij_omgewisseld: "Volgens de tellers kwam er veel meer stroom uit je batterij dan erin ging. Waarschijnlijk zijn “geladen” en “ontladen” omgewisseld. Kijk het na bij de sensoren.",
    batterij_stil: "Je batterij heeft in deze periode bijna niets geladen of ontladen. Klopt dat niet, dan is er een verkeerde sensor gekozen.",
    meter_stil: "Je slimme meter staat stil in deze periode. Waarschijnlijk is er een verkeerde sensor gekozen.",
  };
  function toon() {
    if (!config || !standen.length) return;
    var r = M.bereken(binnenPeriode(), prijzen, M.tarieven(config, { leverancier: keuze.leverancier, opslag: keuze.opslag / 100, terug: keuze.terug / 100 }));
    var t = r.totaal, m = [];
    $("resultaat").hidden = false; $("vbLabel").hidden = !voorbeeld; $("resultaat").classList.toggle("voorbeeld", voorbeeld);
    $("resTitel").textContent = voorbeeld ? "Zo ziet jouw pagina er straks uit" : naam() || "Jouw batterij";
    eigenBlok(r);
    $("resPeriode").textContent = r.dagen.length ? datum(r.dagen[0].datum) + " tot en met " + datum(r.dagen[r.dagen.length - 1].datum) : "";
    $("kZonder").textContent = eur(t.zonder); $("kMet").textContent = eur(t.met); $("kBespaard").textContent = eur(t.bespaard);
    $("kBespaardLabel").textContent = t.bespaard < 0 ? "Extra kosten door je batterij" : "Bespaard met je batterij";
    if (t.bespaard < 0) $("kBespaard").textContent = eur(-t.bespaard);
    if (voorbeeld) m.push("Een nagebootst huis met zonnepanelen en een batterij van 9 kWh, op de echte prijzen van oktober 2026.");
    else {
      if (keuze.onbalans) m.push("Je leverancier stuurt je batterij aan. Wat je daarmee verdient staat niet op je meter en zit dus niet in dit bedrag. Je echte voordeel is waarschijnlijk hoger.");
      M.controle(r).forEach(function (c) { m.push(FOUT[c]); });
      if (r.dagen.length && r.dagen[0].datum < "2027") m.push("Dagen vóór 1 januari 2027 rekenen we alsof salderen al gestopt is. Zo kun je ze vergelijken met de dagen daarna.");
      if (t.terug > 1) m.push("Met zonnepanelen is je echte besparing meestal 5 tot 15% hoger. Binnen een kwartier kun je zowel stroom afnemen als terugleveren, en dat kan je meter ons niet precies vertellen.");
      if (r.lading && r.dagen.length && Math.abs(r.lading[1] - r.lading[0]) >= 25) m.push("Je batterij was aan het begin " + Math.round(r.lading[0]) + "% vol en aan het eind " + Math.round(r.lading[1]) + "%. " + (r.lading[1] > r.lading[0] ? "Die extra stroom is al betaald, maar nog niet gebruikt." : "Je hebt dus ook stroom gebruikt die je eerder had betaald.") + " Bij een korte periode telt dat zwaar mee.");
      var mis = r.fout.gat + r.fout.sprong;
      if (mis > 4) m.push("Er ontbreken " + num(mis / 4, 0) + " uur aan standen. Die tellen niet mee.");
      if (r.fout.geenPrijs > 4) m.push("Van " + num(r.fout.geenPrijs / 4, 0) + " uur hebben we geen prijs. Die tellen niet mee.");
      if (!t.kwartieren) m.push("Er zijn wel standen binnen, maar nog niet genoeg voor een heel kwartier. Kom straks terug.");
    }
    $("meldingen").innerHTML = m.map(function (x) { return "<p>" + esc(x) + "</p>"; }).join("");
    $("kCijfers").textContent = "Geladen " + num(t.geladen, 0) + " kWh, ontladen " + num(t.ontladen, 0) + " kWh. Van het net " + num(t.afname, 0) + " kWh, naar het net " + num(t.terug, 0) + " kWh.";
    lijn(r.dagen);
    $("dagTabel").innerHTML = r.dagen.slice().reverse().map(function (d) { return "<tr><td>" + datum(d.datum) + "</td><td class=num>" + eur(d.zonder) + "</td><td class=num>" + eur(d.met) + "</td><td class=num>" + eur(d.bespaard) + "</td></tr>"; }).join("");
    var kies = $("dagKeuze"); kies.innerHTML = r.dagen.map(function (d) { return '<option value="' + d.datum + '">' + datum(d.datum, true) + "</option>"; }).join("");
    if (!r.dagen.some(function (d) { return d.datum === gekozenDag; })) { var vol = r.dagen.filter(function (d) { return d.kwartieren >= 92; }); gekozenDag = (vol.length ? vol : r.dagen).slice(-1).map(function (d) { return d.datum; })[0]; }
    kies.value = gekozenDag; dagen = r.dagen; toonDag();
  }

  // Laat zien dat dit de eigen batterij is: naam, laatste stand en iets om met de eigen app te vergelijken.
  function naam() { return (lees(NAAM) || "").trim(); }
  function eigenBlok(r) {
    $("eigenBlok").hidden = voorbeeld; if (voorbeeld) return;
    var s = standen[standen.length - 1], vol = null, d = r.dagen.filter(function (x) { return x.kwartieren >= 92; }).pop();
    for (var i = standen.length - 1; i >= 0 && standen[i][0] > s[0] - 7200; i--) if (standen[i][5] != null) { vol = standen[i][5]; break; }
    $("eLaatst").textContent = moment(s[0]); $("eVolBlok").hidden = vol == null; $("eVol").textContent = vol + "%";
    $("eDagLabel").textContent = d ? "Op " + datum(d.datum, true) : "Geladen en ontladen";
    $("eDag").textContent = d ? num(d.geladen, 1) + " kWh geladen, " + num(d.ontladen, 1) + " kWh ontladen" : "Nog geen hele dag";
    $("eCode").textContent = "…" + sleutel.slice(-5);
  }
  function moment(t) { return new Date(t * 1000).toLocaleString("nl-NL", { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }); }

  // ---------- grafieken (SVG) ----------
  var dagen = [];
  function schaal(lo, hi, n) {
    if (hi - lo < 1e-6) hi = lo + 1;
    var ruw = (hi - lo) / n, p = Math.pow(10, Math.floor(Math.log10(ruw))), stap = [1, 2, 5, 10].map(function (x) { return x * p; }).find(function (x) { return x >= ruw; });
    var a = Math.floor(lo / stap + 1e-9) * stap, uit = []; for (var v = a; v < hi + stap * .999; v += stap) uit.push(Math.abs(v) < 1e-9 ? 0 : v); return uit;
  }
  // reeksen: [{naam, klas, y:[...]}]; trap = waarde geldt het hele uur
  function grafiek(el, o) {
    var B = Math.max(300, el.clientWidth || 600), H = o.hoogte, L = 46, R = 12, T = 10, O = 24, n = o.x.length, alles = [0];
    o.reeksen.forEach(function (r) { r.y.forEach(function (v) { if (v != null) alles.push(v); }); });
    var tk = schaal(Math.min.apply(0, alles), Math.max.apply(0, alles), 4), lo = tk[0], hi = tk[tk.length - 1], vak = (B - L - R) / (o.trap ? n : Math.max(1, n - 1));
    var X = function (i) { return L + i * vak; }, Y = function (v) { return T + (hi - v) / (hi - lo) * (H - T - O); }, s = "";
    tk.forEach(function (v) { s += '<line class="' + (v === 0 ? "nul" : "raster") + '" x1="' + L + '" x2="' + (B - R) + '" y1="' + Y(v) + '" y2="' + Y(v) + '"/><text class="as" x="' + (L - 6) + '" y="' + (Y(v) + 4) + '" text-anchor="end">' + o.asY(v) + "</text>"; });
    var om = Math.max(1, Math.ceil(n / Math.floor((B - L) / 62)));
    for (var i = 0; i < n; i += om) s += '<text class="as" x="' + X(i) + '" y="' + (H - 6) + '" text-anchor="' + (!i ? "start" : X(i) > B - 34 ? "end" : "middle") + '">' + esc(o.x[i]) + "</text>";
    o.reeksen.forEach(function (r) {
      var d = "", open = false;
      r.y.forEach(function (v, i) { if (v == null) { open = false; return; } d += (open ? "L" : "M") + X(i).toFixed(1) + " " + Y(v).toFixed(1); if (o.trap) d += "H" + X(i + 1).toFixed(1); open = true; });
      if (o.vlak && n > 1) s += '<path class="vlak ' + r.klas + '" d="' + d + "L" + X(n - 1) + " " + Y(0) + "L" + X(0) + " " + Y(0) + 'Z"/>';
      s += '<path class="lijn ' + r.klas + '" d="' + d + '"/>';
      if (n === 1 && !o.trap) s += '<circle class="stip ' + r.klas + '" r="4" cx="' + X(0) + '" cy="' + Y(r.y[0]) + '"/>';
    });
    el.innerHTML = '<svg viewBox="0 0 ' + B + " " + H + '" width="' + B + '" height="' + H + '" role="img" tabindex="0" aria-label="' + esc(o.label) + '">' + s + '<line class="kruis" y1="' + T + '" y2="' + (H - O) + '" hidden/></svg><div class="tip" hidden></div>';
    var svg = el.firstChild, kruis = svg.querySelector(".kruis"), tip = el.lastChild, nu = -1;
    function wijs(i) {
      nu = i = Math.max(0, Math.min(n - 1, i)); var x = X(i) + (o.trap ? vak / 2 : 0);
      kruis.removeAttribute("hidden"); kruis.setAttribute("x1", x); kruis.setAttribute("x2", x); tip.hidden = false; tip.innerHTML = o.tip(i);
      tip.style.left = Math.max(0, Math.min(B - tip.offsetWidth, x + 12 + tip.offsetWidth > B ? x - tip.offsetWidth - 12 : x + 12)) + "px";
    }
    function weg() { kruis.setAttribute("hidden", ""); tip.hidden = true; }
    function plek(e) { var b = svg.getBoundingClientRect(), p = ((e.clientX - b.left) * B / b.width - L) / vak; return o.trap ? Math.floor(p) : Math.round(p); }
    svg.addEventListener("pointermove", function (e) { wijs(plek(e)); }); svg.addEventListener("pointerdown", function (e) { wijs(plek(e)); }); svg.addEventListener("pointerleave", weg); svg.addEventListener("blur", weg);
    svg.addEventListener("keydown", function (e) { var k = { ArrowRight: 1, ArrowLeft: -1 }[e.key]; if (k) { e.preventDefault(); wijs(nu < 0 ? 0 : nu + k); } else if (e.key === "Enter" && o.klik && nu >= 0) o.klik(nu); });
    if (o.klik) svg.addEventListener("click", function (e) { o.klik(Math.max(0, Math.min(n - 1, plek(e)))); });
  }
  function lijn(d) {
    if (!d.length) { $("lijn").innerHTML = ""; return; }
    var som = 0, y = d.map(function (x) { return som += x.bespaard; });
    grafiek($("lijn"), { hoogte: 230, vlak: true, x: d.map(function (x) { return datum(x.datum); }), reeksen: [{ klas: "besp", y: y }],
      asY: function (v) { return "€ " + v.toLocaleString("nl-NL"); }, label: "Opgetelde besparing per dag, eindigt op " + eur(som),
      tip: function (i) { return "<b>" + datum(d[i].datum, true) + "</b><br>Die dag: " + eur(d[i].bespaard) + "<br>Opgeteld: " + eur(y[i]); },
      klik: function (i) { gekozenDag = d[i].datum; $("dagKeuze").value = gekozenDag; toonDag(); } });
  }
  function toonDag() {
    var d = dagen.find(function (x) { return x.datum === gekozenDag; }); $("dagblok").hidden = !d; if (!d) return;
    var uur = d.uren.map(function (_, i) { return i + ":00"; }), k = function (v) { return d.uren.map(function (u) { return u.n ? u[v] : null; }); };
    $("dagTekst").textContent = (d.bespaard < 0 ? "Deze dag kostte je batterij " + eur(-d.bespaard) + "." : "Deze dag bespaarde je " + eur(d.bespaard) + ".") + " Er ging " + num(d.geladen, 1) + " kWh in de batterij en er kwam " + num(d.ontladen, 1) + " kWh uit." + (d.kwartieren < 92 ? " De dag is niet compleet." : "");
    var tip = function (i) { var u = d.uren[i]; return "<b>" + i + ":00 tot " + (i + 1) + ":00</b><br>" + (u.n ? "Zonder: " + num(u.zonder, 2) + " kWh<br>Met: " + num(u.met, 2) + " kWh<br>Prijs: " + num(u.prijs * 100, 1) + " ct<br>Bespaard: " + eur(u.bespaard) : "Geen standen"); };
    grafiek($("dagNet"), { hoogte: 190, trap: true, x: uur, reeksen: [{ klas: "zonder", y: k("zonder") }, { klas: "met", y: k("met") }], asY: function (v) { return v.toLocaleString("nl-NL"); }, label: "Stroom van het net per uur, met en zonder batterij", tip: tip });
    grafiek($("dagPrijs"), { hoogte: 120, trap: true, x: uur, reeksen: [{ klas: "prijs", y: k("prijs").map(function (v) { return v == null ? null : v * 100; }) }], asY: function (v) { return v.toLocaleString("nl-NL"); }, label: "Stroomprijs per uur in cent", tip: tip });
  }

  // ---------- koppelen ----------
  function status(t, soort) { $("status").textContent = t; $("status").className = "status " + (soort || ""); }
  function schermen() {
    var open = !!ADRES;
    $("nogNiet").hidden = open; $("start").hidden = !open || !!sleutel; $("gekoppeld").hidden = !open || !sleutel; $("statusBlok").hidden = !open || !sleutel; $("stap1").hidden = !open;
    $("beheer").hidden = !open || !sleutel; $("stap1").classList.toggle("klaar", !!sleutel);
    if (!sleutel) return;
    $("nieuweLink").hidden = true;   // er is nu een koppeling, dus de vraag over de link vervalt
    $("code").value = sleutel; $("link").value = location.origin + "/batterij-besparing#k=" + sleutel;
    $("mailLink").href = "mailto:?subject=" + encodeURIComponent("Mijn thuisbatterij op stroomvoorspeller.nl") + "&body=" + encodeURIComponent("Mijn geheime link, niet delen:\n\n" + $("link").value);
    $("homeyScript").value = homeyScript();
  }
  function haal(dagenTerug) {
    var van = dagenTerug ? Math.floor(Date.now() / 1000) - dagenTerug * 86400 : 0;
    return vraag("GET", "/v1/standen" + (van ? "?van=" + van : "")).then(function (j) {
      gedeeld = j.delen; toonDelen(); laatst = j.laatst; geladenVanaf = van; var s = M.uitpakken(j.dagen);
      if (s.length < 2) return wacht(s.length);
      return laadPrijzen(s).then(function () { standen = s; voorbeeld = false; if (!document.body.classList.contains("heeft-data")) { document.body.classList.add("heeft-data"); $("stappen").open = false; $("stappen").before($("stap1")); $("stap1").open = true; $("koppelen").before($("resultaat")); $("kopKoppelen").textContent = "Je koppeling"; $("intro").textContent = "Dit kostte je stroom met je batterij, en dit had hij zonder batterij gekost."; } clearTimeout(poll); toon();
        var uur = (Date.now() / 1000 - s[s.length - 1][0]) / 3600;
        status("Gekoppeld. De laatste stand is van " + moment(s[s.length - 1][0]) + "." + (uur > 50 ? " Dat is lang geleden. Kijk of Home Assistant of Homey nog aanstaat." : ""), uur > 50 ? "let" : "ok"); });
    }).catch(function (e) {
      if (e.status === 401) { zet(SLEUTEL, null); sleutel = null; schermen(); $("startFout").textContent = "Deze koppeling bestaat niet meer. Hij is gewist of er kwam lang niets binnen. Je kunt een nieuwe maken."; return; }
      status(e.status === 429 ? "Even rustig aan. Probeer het over een minuut opnieuw." : "De gegevens zijn nu niet op te halen. Probeer het later opnieuw.", "let");
    });
  }
  var tel = 0;
  function wacht(n) {
    status(n ? "De eerste stand is binnen. Over ongeveer een kwartier verschijnt je eerste cijfer." : "Er is nog niets binnen. Volg de stappen hierboven; deze pagina kijkt zelf elke 20 seconden.", "");
    clearTimeout(poll); if (tel++ < 90) poll = setTimeout(function () { if (document.hidden) { tel--; return wacht(n); } haal(31); }, 20000);
  }
  function nieuweSleutel() {
    var b = crypto.getRandomValues(new Uint8Array(32)), s = ""; b.forEach(function (x) { s += String.fromCharCode(x); });
    return "sv1_" + btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  // ---------- instelling van de batterij ----------
  // Zelfde codes als STANDEN in ontvangstpunt/delen.mjs en in batterijen-van-anderen.js.
  var STAND = {
    leverancier: ["Leverancier stuurt aan", "Je energieleverancier of een ander bedrijf bepaalt wanneer hij laadt en ontlaadt."],
    handelen: ["Maximaal handelen", "Hij laadt als stroom goedkoop is en ontlaadt als stroom duur is, zo veel mogelijk."],
    evenwicht: ["Evenwichtig", "Hij bewaart je eigen zonnestroom en handelt daarnaast op de prijs."],
    eigen: ["Maximaal eigen gebruik", "Hij bewaart je eigen zonnestroom voor later en levert zo min mogelijk terug."],
  };
  function standOpties(leeg) { return '<option value="">' + leeg + "</option>" + Object.keys(STAND).map(function (k) { return '<option value="' + k + '">' + STAND[k][0] + "</option>"; }).join(""); }
  function toonStand(fout) {
    if (!STAND[keuze.stand]) keuze.stand = null;
    $("stand").value = keuze.stand || ""; $("standUitleg").textContent = keuze.stand ? STAND[keuze.stand][1] : "";
    $("onbalansVak").hidden = keuze.stand !== "leverancier" && !keuze.onbalans; $("onbalans").checked = !!keuze.onbalans;
    $("standDelen").textContent = fout || (!gedeeld ? "Dit blijft in je browser. Deel je later je cijfers, dan vragen we het daar nog een keer." : keuze.onbalans ? "Je deelt je cijfers. Met de onbalansmarkt vallen die te laag uit. Stop daarom onderaan met delen." : "Je deelt je cijfers, dus anderen zien deze instelling ook.");
  }
  $("stand").innerHTML = standOpties("Nog niet gekozen");
  $("stand").addEventListener("change", function () {
    var oud = keuze.stand, k = this; keuze.stand = k.value || null; if (keuze.stand !== "leverancier") keuze.onbalans = false;
    bewaar(); toonStand(); if (!gedeeld) return;
    k.disabled = true; var nieuw = { v: 1, kwh: gedeeld.kwh, zon: gedeeld.zon, stand: keuze.stand };
    vraag("POST", "/v1/delen", nieuw).then(function () { gedeeld = nieuw; toonDelen(); }, function () { keuze.stand = oud; bewaar(); toonStand("Opslaan lukte niet. Probeer het later opnieuw."); }).then(function () { k.disabled = false; });
  });
  $("onbalans").addEventListener("change", function () { keuze.onbalans = this.checked; bewaar(); toonStand(); });

  // ---------- delen met anderen ----------
  var gedeeld = null;
  function delenVorm(waar) {
    waar.innerHTML = '<label class="boven">Hoe groot is je batterij, ongeveer?<select class="dGroot"><option value="">Kies</option>' + [3, 5, 10, 15, 20, 30].map(function (k) { return "<option value=" + k + ">" + (k === 3 ? "3 kWh of kleiner" : k === 30 ? "30 kWh of groter" : k + " kWh") + "</option>"; }).join("") + '</select></label>' +
      '<label class="boven">Heb je zonnepanelen?<select class="dZon"><option value="">Kies</option><option value="ja">Ja</option><option value="nee">Nee</option></select></label>' +
      '<label class="boven">Hoe staat je batterij ingesteld?<select class="dStand">' + standOpties("Kies") + '<option value="weet">Weet ik niet</option></select></label><p class="klein dUitleg"></p>' +
      '<label class="boven dMarkt" hidden>Wordt hij ook gebruikt voor de onbalansmarkt?<select class="dOnbalans"><option value="">Kies</option><option value="nee">Nee</option><option value="ja">Ja</option></select></label>';
    var st = waar.querySelector(".dStand"), wissel = function () { waar.querySelector(".dUitleg").textContent = STAND[st.value] ? STAND[st.value][1] : ""; waar.querySelector(".dMarkt").hidden = st.value !== "leverancier"; };
    st.value = keuze.stand || ""; if (keuze.onbalans) waar.querySelector(".dOnbalans").value = "ja"; st.addEventListener("change", wissel); wissel();
  }
  // Geeft {kwh, zon}, of een zin die zegt wat er nog mist.
  function delenLees(waar) {
    var g = waar.querySelector(".dGroot").value, z = waar.querySelector(".dZon").value, st = waar.querySelector(".dStand").value, m = st === "leverancier" ? waar.querySelector(".dOnbalans").value : "nee";
    if (m === "ja") return "Wat je met de onbalansmarkt verdient staat niet op je meter. Je cijfers zouden te laag zijn, dus delen kan nu niet. Kies “Nee, houd ze privé”.";
    return g && z && st && m ? { v: 1, kwh: +g, zon: z === "ja", stand: STAND[st] ? st : null } : "Beantwoord eerst alle vragen over je batterij.";
  }
  // De code gaat na het laden uit de adresbalk. Voor een favoriet zetten we hem er even in terug.
  $("favoriet").addEventListener("click", function () {
    history.replaceState(null, "", "/batterij-besparing#k=" + sleutel); document.title = (naam() || "Mijn thuisbatterij") + " | stroomvoorspeller.nl"; $("favUitleg").hidden = false;
  });
  function openCode() {
    var m = /sv1_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/.exec($("oudeCode").value), k = $("openCode");
    if (!m) { $("codeFout").textContent = "Dit is geen hele code. Hij begint met sv1_ en is 47 tekens lang."; return; }
    $("oudeCode").value = m[0]; neemCode(m[0], $("codeFout"), k);
  }
  function neemCode(code, fout, k) {
    fout.textContent = ""; k.disabled = true; sleutel = code;
    // Eerst kijken of hij bestaat; pas dan bewaren.
    return vraag("GET", "/v1/sleutel").then(function () {
      zet(SLEUTEL, sleutel); $("oudeCode").value = ""; schermen(); openStap(stappen()[1]); tel = 0; status("Even kijken…"); return haal(31);
    }, function (e) { sleutel = null; fout.textContent = e.status === 401 ? "Deze code bestaat niet meer. Hij is gewist of er kwam te lang niets binnen. Maak hieronder een nieuwe." : "Het controleren lukte niet. Probeer het later opnieuw."; }).then(function () { k.disabled = false; });
  }
  $("openCode").addEventListener("click", openCode);
  $("oudeCode").addEventListener("keydown", function (e) { if (e.key === "Enter") openCode(); });
  function toonDelen() {
    $("delenStand").innerHTML = gedeeld ? "Je deelt je dagcijfers, zonder naam of plaats: ongeveer " + gedeeld.kwh + " kWh, " + (gedeeld.zon ? "met" : "zonder") + " zonnepanelen" + (STAND[gedeeld.stand] ? ", instelling: " + STAND[gedeeld.stand][0].toLowerCase() : "") + '. Ze komen een week later op <a href="/batterijen-van-anderen">Batterijen van anderen</a>.' : 'Je dagcijfers zijn privé. Wil je mensen helpen die nog twijfelen? Deel ze dan zonder naam of plaats op <a href="/batterijen-van-anderen">Batterijen van anderen</a>.';
    $("delenKnop").textContent = gedeeld ? "Stop met delen" : "Deel mijn dagcijfers"; $("delenVorm").hidden = true; $("delenFout").textContent = "";
    // Wie deelt, heeft overal dezelfde instelling: die van het ontvangstpunt.
    if (gedeeld && gedeeld.stand !== undefined && gedeeld.stand !== keuze.stand) { keuze.stand = gedeeld.stand; if (keuze.stand !== "leverancier") keuze.onbalans = false; bewaar(); }
    toonStand();
  }
  $("delenKnop").addEventListener("click", function () {
    var waar = $("delenVorm"), k = this;
    if (!gedeeld && waar.hidden) { delenVorm(waar); waar.hidden = false; k.textContent = "Deel ze"; return; }
    var b = gedeeld ? null : delenLees(waar); if (typeof b === "string") { $("delenFout").textContent = b; return; }
    k.disabled = true;
    vraag(b ? "POST" : "DELETE", "/v1/delen", b).then(function () { gedeeld = b; toonDelen(); }, function () { $("delenFout").textContent = "Dat lukte niet. Probeer het later opnieuw."; }).then(function () { k.disabled = false; });
  });
  document.querySelectorAll('input[name="delen"]').forEach(function (x) { x.addEventListener("change", function () { var m = $("delenMeer"); if (x.value === "ja" && !m.firstChild) delenVorm(m); m.hidden = x.value !== "ja"; $("startFout").textContent = ""; }); });

  $("maak").addEventListener("click", function () {
    var keus = document.querySelector('input[name="delen"]:checked'), deel = keus && keus.value === "ja" ? delenLees($("delenMeer")) : null;
    var mist = !$("akkoord").checked ? "Zet eerst het vinkje bij het bewaren van je meterstanden." : !keus ? "Kies of anderen je dagcijfers mogen zien." : typeof deel === "string" ? deel : "";
    $("startFout").textContent = mist; if (mist) return;
    $("maak").disabled = true; sleutel = nieuweSleutel();
    vraag("POST", "/v1/sleutel").then(function () { return deel && vraag("POST", "/v1/delen", deel).then(function () { gedeeld = deel; }, function () {}); }).then(function () {
      toonDelen(); if (deel && !gedeeld) $("delenFout").textContent = "Delen lukte niet. Probeer het hier nog een keer.";
      if (!zet(SLEUTEL, sleutel)) $("startFout").textContent = "Je browser bewaart niets. Kopieer straks zelf je geheime link.";
      schermen(); tel = 0; wacht(0); $("gekoppeld").scrollIntoView({ behavior: "smooth" });
    }).catch(function (e) { sleutel = null; $("maak").disabled = false; $("startFout").textContent = e.message === "vol" ? "Er zijn op dit moment geen plekken meer vrij. Probeer het later nog eens." : e.status === 429 ? "Even rustig aan. Probeer het over een minuut opnieuw." : "Het maken van de koppelcode lukte niet. Probeer het later opnieuw."; });
  });
  document.querySelectorAll("[data-kopieer]").forEach(function (k) {
    k.addEventListener("click", function () {
      var v = $(k.dataset.kopieer), oud = k.dataset.tekst = k.dataset.tekst || k.textContent, ok = function () { k.textContent = "Gekopieerd"; setTimeout(function () { k.textContent = oud; }, 2000); };
      var zelf = function () { v.focus(); v.select(); try { if (document.execCommand("copy")) ok(); } catch (e) {} };
      navigator.clipboard ? navigator.clipboard.writeText(v.value).then(ok, zelf) : zelf();
    });
  });
  $("nuKijken").addEventListener("click", function () { tel = 0; status("Even kijken…"); haal(31); });
  $("wis").addEventListener("click", function () {
    if (!confirm("Alle meterstanden en je koppelcode wissen? Dit kun je niet terugdraaien.")) return;
    vraag("DELETE", "/v1/alles").then(function () { zet(SLEUTEL, null); zet(NAAM, null); location.reload(); }, function () { status("Wissen lukte niet. Probeer het later opnieuw.", "let"); });
  });
  $("vergeet").addEventListener("click", function () {
    if (confirm("Deze browser vergeet je koppelcode. Je gegevens blijven bewaard. Heb je je geheime link opgeslagen? Die heb je nodig om je cijfers weer te openen.")) { zet(SLEUTEL, null); zet(NAAM, null); location.reload(); }
  });
  // Stap voor stap: één stap tegelijk open. Een stap die openklapt, blijft in beeld als de vorige dichtgaat.
  function stappen() { return Array.prototype.filter.call(document.querySelectorAll("#stappen .stap"), function (x) { return !x.closest("[hidden]"); }); }
  function openStap(d) {
    stappen().forEach(function (x) { x.open = x === d; });
    if (d.getBoundingClientRect().top < 70) d.scrollIntoView({ block: "start" });
  }
  document.querySelectorAll(".stap > summary").forEach(function (s) {
    s.addEventListener("click", function (e) { var d = s.parentNode; if (d.open || !d.closest("#stappen")) return; e.preventDefault(); openStap(d); });
  });
  document.querySelectorAll("[data-verder]").forEach(function (k) {
    k.addEventListener("click", function () { var l = stappen(), i = l.indexOf(k.closest(".stap")), d = l[i + 1]; if (!d) return; l[i].classList.add("klaar"); openStap(d); d.querySelector("summary").focus({ preventScroll: true }); });
  });
  function tab(naam) {
    // Wissel je tussen Home Assistant en Homey, dan blijf je bij dezelfde stap.
    var nr = stappen().findIndex(function (x) { return x.open; });
    kies(naam); var l = stappen(); if (nr >= 0 && l[nr]) l.forEach(function (x, i) { x.open = i === nr; });
  }
  function kies(naam) { ["ha", "homey"].forEach(function (x) { $("tab-" + x).setAttribute("aria-selected", x === naam); $("tab-" + x).tabIndex = x === naam ? 0 : -1; $("uitleg-" + x).hidden = x !== naam; }); }
  ["ha", "homey"].forEach(function (x, i, l) { $("tab-" + x).addEventListener("click", function () { tab(x); }); $("tab-" + x).addEventListener("keydown", function (e) { if (/^Arrow(Left|Right)$/.test(e.key)) { var a = l[1 - i]; tab(a); $("tab-" + a).focus(); } }); });
  // Links naar een ingeklapt stuk uitleg klappen het open.
  document.addEventListener("click", function (e) { var a = e.target.closest && e.target.closest('a[href^="#"]'), d = a && a.hash.length > 1 && document.getElementById(a.hash.slice(1)); if (d && d.tagName === "DETAILS") d.open = true; });

  // ---------- Homey ----------
  function homeyScript() {
    return $("homeySjabloon").textContent.trim().replace("__SLEUTEL__", sleutel).replace("__ADRES__", ADRES);
  }

  // ---------- naam en een link van een andere batterij ----------
  $("naam").value = naam();
  $("naam").addEventListener("input", function () { zet(NAAM, this.value.trim() || null); $("resTitel").textContent = naam() || "Jouw batterij"; });
  if (window.svAndereLink && sleutel) {
    $("andereLink").hidden = false; $("huidigeNaam").textContent = (naam() ? naam() + ", " : "") + "code eindigt op " + sleutel.slice(-5);
    $("houd").addEventListener("click", function () { $("andereLink").hidden = true; });
    $("neemOver").addEventListener("click", function () { zet(SLEUTEL, window.svAndereLink); zet(NAAM, null); location.reload(); });
  } else if (window.svAndereLink && ADRES) {
    // Nooit vanzelf overnemen: wie de link maakte, kan alles lezen wat er met die code binnenkomt.
    $("nieuweLink").hidden = false; $("nieuweEind").textContent = window.svAndereLink.slice(-5);
    $("linkJa").addEventListener("click", function () { neemCode(window.svAndereLink, $("linkFout"), this); });
    $("linkNee").addEventListener("click", function () { $("nieuweLink").hidden = true; openStap($("stap1")); $("koppelen").scrollIntoView({ behavior: "smooth" }); });
  }

  // ---------- keuzes ----------
  function bewaar() { zet(KEUZE, JSON.stringify(keuze)); toon(); }
  $("leverancier").addEventListener("change", function () { keuze.leverancier = this.value; $("eigen").hidden = keuze.leverancier !== "eigen"; bewaar(); });
  ["opslag", "terug"].forEach(function (k) { $(k).value = keuze[k]; $(k).addEventListener("input", function () { var v = parseFloat(this.value.replace(",", ".")); if (isFinite(v) && Math.abs(v) < 50) { keuze[k] = v; bewaar(); } }); });
  $("dagKeuze").addEventListener("change", function () { gekozenDag = this.value; toonDag(); });
  document.querySelectorAll("#periode button").forEach(function (b) {
    b.addEventListener("click", function () {
      periode = +b.dataset.d; document.querySelectorAll("#periode button").forEach(function (x) { x.setAttribute("aria-pressed", x === b); });
      if (!periode && !voorbeeld && geladenVanaf) haal(0); else toon();
    });
  });
  var breed = innerWidth; addEventListener("resize", function () { if (innerWidth !== breed) { breed = innerWidth; toon(); } });

  // ---------- start ----------
  toonDelen(); schermen(); if (sleutel) openStap(stappen()[1]); // code is er al: ga verder bij stap 2
  json("/data/config.json").then(function (c) {
    config = c;
    var l = c.suppliers.filter(function (s) { return s.markup_per_kwh != null && s.id !== "custom"; }).sort(function (a, b) { return a.id === "average" ? -1 : b.id === "average" ? 1 : a.name.localeCompare(b.name, "nl"); });
    $("leverancier").innerHTML = l.map(function (s) { return '<option value="' + esc(s.id) + '">' + esc(s.name) + "</option>"; }).join("") + '<option value="eigen">Zelf invullen</option>';
    $("leverancier").value = keuze.leverancier; if (!$("leverancier").value) $("leverancier").value = keuze.leverancier = "average";
    $("eigen").hidden = keuze.leverancier !== "eigen";
    var vb = json("/data/batterij-besparing-voorbeeld.json").then(function (j) { var s = M.uitpakken(j.dagen); return laadPrijzen(s).then(function () { if (voorbeeld) { standen = s; toon(); } }); });
    if (ADRES && sleutel) return haal(31);
    return vb;
  }).catch(function () { $("laadFout").hidden = false; });
})();
