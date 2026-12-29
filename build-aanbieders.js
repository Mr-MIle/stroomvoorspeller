#!/usr/bin/env node
/*
 * build-aanbieders.js
 * -------------------------------------------------------------------------
 * Bakt de inhoud van /aanbieders statisch in public/aanbieders.html, zodat
 * zoekmachines, AI-crawlers en bezoekers zonder JavaScript dezelfde lijst
 * zien als wie de pagina met JavaScript opent.
 *
 * Rekenen en HTML komen uit public/aanbieders-render.js, dezelfde module die
 * de browser gebruikt. Er is dus maar één plek om iets aan de regels of de
 * rekensom te veranderen.
 *
 * Blokken (tussen <!-- BUILD:NAAM:START --> en <!-- BUILD:NAAM:END -->):
 *   VERSCHIL      zin "scheelt € X per jaar" bij het standaardverbruik
 *   CARDS         de 25 regels, gesorteerd op kosten bij het standaardverbruik
 *   SAMENVATTING  goedkoopste drie + controledatum
 *   SITUATIES     drie secties: zonnepanelen, thuisbatterij, elektrische auto
 *   FAQ           vragen + FAQPage-JSON-LD
 *   ITEMLIST      ItemList-JSON-LD met alle aanbieders
 *
 * Daarna hetzelfde voor public/kennisbank/dynamisch-contract-vergelijken.html
 * (de vier grote namen, rekenblok uit public/vergelijk-vier.js):
 *   VIER-KORT     kort antwoord met de bedragen
 *   VIER-VERSCHIL uitkomstzin boven de tabel
 *   VIER-RIJEN    tabelregels bij 3.500 kWh zonder zonnepanelen
 *   VIER-DATA     JSON met de vier aanbieders voor het rekenblok
 *   VIER-BRON     bronregel met controledatum
 *   VIER-FAQ      antwoord op "goedkoopste aanbieder" (ook in de JSON-LD)
 * De conclusies in het korte antwoord zijn tekst. Verandert de volgorde
 * waar die tekst op leunt, dan geeft het script een waarschuwing.
 *
 * Gebruik: node build-aanbieders.js   (na elke wijziging aan config.json of
 * aanbieders-render.js, vóór je pusht). Idempotent: twee keer draaien geeft
 * een byte-identiek bestand.
 * -------------------------------------------------------------------------
 */
"use strict";

const fs = require("fs");
const path = require("path");
const R = require("./public/aanbieders-render.js");

const CONFIG_PATH = path.join(__dirname, "public", "data", "config.json");
const HTML_PATH = path.join(__dirname, "public", "aanbieders.html");

function vervang(html, naam, inhoud, bestand) {
  const start = "<!-- BUILD:" + naam + ":START -->";
  const eind = "<!-- BUILD:" + naam + ":END -->";
  const i = html.indexOf(start), j = html.indexOf(eind);
  if (i === -1 || j === -1 || j < i) {
    console.error("Marker BUILD:" + naam + " niet gevonden in " + (bestand || "aanbieders.html"));
    process.exit(1);
  }
  return html.slice(0, i + start.length) + inhoud + html.slice(j);
}
function plat(t) {
  return String(t).replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
}
function namen(lijst) {
  const n = lijst.map((s) => s.name);
  return n.length < 2 ? n.join("") : n.slice(0, -1).join(", ") + " en " + n[n.length - 1];
}
function jsonLd(obj, inspringing) {
  return inspringing + '<script type="application/ld+json">\n' + JSON.stringify(obj, null, 2) + "\n" + inspringing + "</script>";
}

function build() {
  const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  const lijst = (cfg.suppliers || []).filter((s) => s.consumer !== false && s.id !== "average" && s.id !== "custom");
  const c = R.standaardSituatie(cfg.aanbieders_page);
  const EFFECT = path.join(__dirname, "public", "data", "batterij-effect.json");
  const effect = fs.existsSync(EFFECT) ? JSON.parse(fs.readFileSync(EFFECT, "utf8")) : null;
  c.basis = R.rekenbasis(cfg, effect, c, 0);
  if (!c.basis) console.warn("LET OP: geen batterij-effect.json of netbeheer in config; de lijst toont alleen wat de aanbieder rekent.");
  const datum = R.datumNL(cfg.updated);
  const kwhTxt = R.duizend(c.afname) + " kWh";
  const gesorteerd = R.sorteer(lijst, "kosten", c);
  const kost = (s, sit) => R.eur0(R.kosten(s, sit || c).totaal);
  let html = fs.readFileSync(HTML_PATH, "utf8");

  // VERSCHIL en CARDS
  html = vervang(html, "VERSCHIL", R.verschilTekst(lijst, c));
  html = vervang(html, "CARDS", "\n" + R.lijstMetTopHtml(gesorteerd, c, { sleutel: "kosten" }) + "\n      ");

  // SAMENVATTING
  const top3 = gesorteerd.slice(0, 3);
  const voorbehoud = top3.filter((s) => R.isVoorlopig(s, c));
  let sam = "Goedkoopst bij " + kwhTxt + " per jaar, inclusief btw: " + top3[0].name + " (" + kost(top3[0]) +
    " aan opslag en vaste kosten), gevolgd door " + top3[1].name + " (" + kost(top3[1]) + ") en " + top3[2].name + " (" + kost(top3[2]) + ").";
  if (voorbehoud.length) sam += " Bij " + namen(voorbehoud) + " komt een deel van de tarieven uit een tweede bron.";
  if (c.basis) {
    const maand = (s) => R.eur0(R.kosten(s, c).rekening / 12);
    sam += " Je hele stroomrekening komt dan op ± " + maand(top3[0]) + " per maand bij " + top3[0].name + " en ± " +
           maand(gesorteerd[gesorteerd.length - 1]) + " bij de duurste, inclusief beursprijs, energiebelasting, netbeheer en de vermindering energiebelasting.";
  }
  sam += " Tarieven gecontroleerd op " + datum + ".";
  html = vervang(html, "SAMENVATTING", '\n    <p class="aanb-samenvatting">' + sam + "</p>\n    ");

  // SITUATIES
  const zon27 = Object.assign({}, c, { afname: 3500, zon: true, terug: 3000, jaar: 2027 });
  const lijstZon = lijst.filter((s) => !R.zonUit(s));
  const zTop27 = R.sorteer(lijstZon, "kosten", zon27).slice(0, 3);
  const bonus = lijstZon.filter((s) => s.teruglevering && s.teruglevering.bonus);
  const met = (f) => lijst.filter((s) => R.kenmerk(s, f).status === "ja");
  const bat = met("batterij"), ev = met("ev"), kw = met("kwartier");
  const lijstjes = (arr, f) => "<ul>" + arr.map((s) => "<li><strong>" + R.esc(s.name) + "</strong>: " + R.esc(R.kenmerk(s, f).hoe || "ja") +
    (R.kenmerk(s, f).voorwaarde ? " (" + R.esc(R.kenmerk(s, f).voorwaarde) + ")" : "") + "</li>").join("") + "</ul>";

  let sit = "\n";
  sit += '      <h2 id="zonnepanelen">Dynamisch contract met zonnepanelen</h2>\n';
  sit += "      <p>Met zonnepanelen telt vooral wat de aanbieder doet met je teruglevering. Bij 3.500 kWh afname en 3.000 kWh teruglevering zijn vanaf 2027, als de saldering is gestopt, " +
         zTop27.map((s) => R.esc(s.name) + " (" + kost(s, zon27) + ")").join(", ") + " het goedkoopst, als je kijkt naar wat de aanbieder rekent en de tarieven gelijk blijven.</p>\n";
  sit += "      <p>" + namen(bonus) + " geven daarbovenop een bonus over zonnestroom. Die zit niet in de bedragen, omdat hij afhangt van wanneer je teruglevert. Meer uitleg staat in <a href=\"/kennisbank/teruglevertarief-vergelijken\">teruglevertarieven vergelijken</a>.</p>\n";
  sit += '      <h2 id="thuisbatterij">Dynamisch contract met een thuisbatterij</h2>\n';
  sit += "      <p>Volgens hun eigen websites kunnen deze " + bat.length + " aanbieders je thuisbatterij automatisch aansturen:</p>\n      " + lijstjes(bat, "batterij") + "\n";
  sit += "      <p>Per kwartier rekenen " + namen(kw) + " (de bron staat per aanbieder in de lijst). Van de andere aanbieders hebben we het nog niet vastgesteld. Let op: de zonnebonussen van " + namen(bonus.filter((s) => s.teruglevering.bonus.geldt_voor_batterij === false)) + " gelden niet voor stroom die een thuisbatterij teruglevert. Wat een batterij jou oplevert, reken je uit met <a href=\"/batterij-berekenen\">de batterijcalculator</a>.</p>\n";
  sit += '      <h2 id="elektrische-auto">Dynamisch contract met een elektrische auto</h2>\n';
  sit += "      <p>Deze " + ev.length + " aanbieders laden je auto volgens hun eigen websites automatisch op goedkope uren:</p>\n      " + lijstjes(ev, "ev") + "\n";
  sit += "      <p>Met Home Assistant of een slimme laadpaal kun je bij elke aanbieder zelf op de beursprijs sturen; zie <a href=\"/home-assistant\">Home Assistant</a>. Thuisladen levert daarnaast een ERE-vergoeding op, los van je contract: <a href=\"/ere-vergelijken\">de ERE-vergelijker</a>.</p>\n      ";
  html = vervang(html, "SITUATIES", sit);

  // FAQ
  const genoegReviews = lijst.filter((s) => s.score != null && (s.score_reviews || 0) >= 100).sort((a, b) => b.score - a.score);
  const hoogste = genoegReviews.filter((s) => s.score === genoegReviews[0].score);
  const opslagIncl = lijst.map((s) => R.tarief(s, c).markup_per_kwh * R.BTW);
  const faq = [
    ["Wat is de goedkoopste dynamische energieleverancier?",
     "Bij " + kwhTxt + " per jaar zonder zonnepanelen is dat nu " + top3[0].name + ", met " + kost(top3[0]) + " per jaar aan opslag en vaste kosten inclusief btw, gevolgd door " +
     top3[1].name + " (" + kost(top3[1]) + ") en " + top3[2].name + " (" + kost(top3[2]) + "). De stroomprijs per uur is bij alle aanbieders gelijk. Heb je zonnepanelen, vul dan je teruglevering in; dan verandert de volgorde flink."],
    ...(c.basis ? [["Wat kost een dynamisch energiecontract per maand?",
     "Bij " + kwhTxt + " stroom per jaar, zonder zonnepanelen, komt je hele stroomrekening op ± " + R.eur0(R.kosten(top3[0], c).rekening / 12) +
     " per maand bij de goedkoopste aanbieder en ± " + R.eur0(R.kosten(gesorteerd[gesorteerd.length - 1], c).rekening / 12) +
     " bij de duurste. Daarin zitten de stroom tegen de beursprijs van de afgelopen twaalf maanden, energiebelasting, netbeheer, de vaste kosten en opslag van de aanbieder, min de vermindering energiebelasting. Gas telt niet mee. Wat je precies betaalt, hangt af van wanneer je stroom gebruikt."]] : []),
    ["Wat is de beste dynamische energieleverancier?",
     "Dat hangt af van je situatie. Met zonnepanelen telt vooral de teruglevering, met een elektrische auto of thuisbatterij of de aanbieder die kan aansturen. Op Trustpilot heeft " +
     namen(hoogste) + " de hoogste score (" + hoogste[0].score.toFixed(1).replace(".", ",") + ") van de aanbieders met minstens 100 reviews."],
    ["Hoe vergelijk je dynamische energiecontracten?",
     "De stroomprijs per uur is overal gelijk. Je vergelijkt de opslag per kWh, de vaste kosten per maand en, als je zonnepanelen hebt, wat de aanbieder bijbetaalt of inhoudt op je teruglevering. Tel die op bij jouw afname van het net, dan zie je welke aanbieder het goedkoopst is. Kijk daarna of de aanbieder je auto of thuisbatterij kan aansturen."],
    ["Wat is de opslag of inkoopvergoeding?",
     "Het bedrag dat een aanbieder per kWh bovenop de beursprijs rekent. Bij de " + lijst.length + " aanbieders op deze pagina ligt dat tussen " +
     (Math.min.apply(null, opslagIncl) * 100).toFixed(1).replace(".", ",") + " en " + (Math.max.apply(null, opslagIncl) * 100).toFixed(1).replace(".", ",") + " cent per kWh inclusief btw."],
    ["Telt teruglevering mee in de kosten?",
     "Alleen als je aangeeft dat je zonnepanelen hebt en invult hoeveel kWh je per jaar teruglevert. Sommige aanbieders houden in 2026 alleen iets in over je jaaroverschot; vanaf 2027, als de saldering stopt, telt elke kWh. Zonnebonussen zitten niet in het bedrag."],
    ["Welke aanbieders sturen een thuisbatterij of elektrische auto aan?",
     "Een thuisbatterij: " + namen(bat) + ". Een elektrische auto of laadpaal: " + namen(ev) + ". Dat staat op hun eigen websites; bij de andere aanbieders hebben we het nog niet vastgesteld. De voorwaarden verschillen, bijvoorbeeld een eigen laadpaal of batterij van de aanbieder."],
    ["Hoe actueel zijn de tarieven?",
     "De tarieven van alle " + lijst.length + " aanbieders controleer ik met de hand, via de websites en prijscalculators van de aanbieders zelf. De laatste controle was op " + datum +
     ". Waar een aanbieder iets niet openbaar maakt, staat dat bij het bedrag. Kijk voor je overstapt altijd op de site van de aanbieder."],
  ];
  let fq = '\n      <h2 id="vragen">Veelgestelde vragen</h2>\n';
  faq.forEach((q) => { fq += "      <h3>" + q[0] + "</h3>\n      <p>" + R.esc(q[1]) + "</p>\n"; });
  fq += jsonLd({
    "@context": "https://schema.org", "@type": "FAQPage",
    mainEntity: faq.map((q) => ({ "@type": "Question", name: q[0], acceptedAnswer: { "@type": "Answer", text: plat(q[1]) } }))
  }, "      ") + "\n      ";
  html = vervang(html, "FAQ", fq);

  // ITEMLIST
  const itemList = {
    "@context": "https://schema.org", "@type": "ItemList",
    name: "Aanbieders van een dynamisch energiecontract, gesorteerd op kosten bij " + kwhTxt,
    numberOfItems: gesorteerd.length,
    itemListElement: gesorteerd.map((s, i) => ({ "@type": "ListItem", position: i + 1, name: s.name, url: s.website }))
  };
  html = vervang(html, "ITEMLIST", "\n" + jsonLd(itemList, "    ") + "\n    ");

  // Controles
  const m = html.match(/<title>[^<]*?(\d+) aanbieders/);
  if (m && parseInt(m[1], 10) !== lijst.length) {
    console.warn("LET OP: <title> noemt " + m[1] + " aanbieders, config heeft er " + lijst.length + ". Pas title, h1 en meta aan.");
  }
  const oud = lijst.filter((s) => R.dagenOud(s.verified) > R.VEROUDERD_DAGEN);
  if (oud.length) console.warn("LET OP: tarieven ouder dan " + R.VEROUDERD_DAGEN + " dagen bij " + namen(oud) + ".");

  fs.writeFileSync(HTML_PATH, html, "utf8");
  console.log("aanbieders.html bijgewerkt: " + gesorteerd.length + " aanbieders, goedkoopst " + top3[0].name + " (" + kost(top3[0]) + " bij " + kwhTxt + ").");

  buildArtikel(cfg, lijst);
}

// ── kennisbank: dynamisch-contract-vergelijken ─────────────────────────────
const ARTIKEL_PATH = path.join(__dirname, "public", "kennisbank", "dynamisch-contract-vergelijken.html");
// Volgorde en namen zoals in het artikel; Home Assistant zoals het artikel het beschrijft.
const VIER = [
  { id: "zonneplan", name: "Zonneplan", ha: "beperkt" },
  { id: "tibber", name: "Tibber", ha: "officieel" },
  { id: "frank", name: "Frank Energie", ha: "via community" },
  { id: "anwb", name: "ANWB Energie", ha: "nee" },
];

function buildArtikel(cfg, lijst) {
  const V = require("./public/vergelijk-vier.js");
  const BESTAND = "dynamisch-contract-vergelijken.html";
  const vier = VIER.map((v) => {
    const s = cfg.suppliers.find((x) => x.id === v.id);
    if (!s) { console.error("Aanbieder " + v.id + " ontbreekt in config.json"); process.exit(1); }
    return { id: v.id, name: v.name, ha: v.ha, markup_per_kwh: s.markup_per_kwh, fixed_per_month: s.fixed_per_month,
             markup_zon_per_kwh: s.markup_zon_per_kwh, per_jaar: s.per_jaar, teruglevering: s.teruglevering, verified: s.verified };
  });
  const by = (id) => vier.find((s) => s.id === id);
  const kale = V.standaard();
  const zon = Object.assign({}, kale, { zon: true });
  const k = (s, c) => R.kosten(s, c).totaal;
  const drie = ["zonneplan", "tibber", "frank"].map(by);
  const drieK = drie.map((s) => k(s, kale));
  const anwb = k(by("anwb"), kale);
  const tib = k(by("tibber"), zon);
  const vierVolg = V.gesorteerd(vier, kale);
  const goedkoopsteVier = vierVolg[0];
  const alle = R.sorteer(lijst, "kosten", kale);
  const laagste = alle[0];
  const eur = (v) => R.eur0(v);
  const range = (a, b) => (Math.round(a) === Math.round(b) ? eur(a) : eur(Math.min(a, b)) + " tot " + eur(Math.max(a, b)));

  // Controles op de tekst van het korte antwoord
  const waarschuw = (t) => console.warn("LET OP (" + BESTAND + "): " + t + " Kijk de tekst van het korte antwoord na.");
  if (Math.max(...drieK) > anwb) waarschuw("ANWB is zonder zonnepanelen niet meer de duurste van de vier.");
  if (Math.max(...drieK) - Math.min(...drieK) > 5) waarschuw("Zonneplan, Tibber en Frank liggen zonder zonnepanelen meer dan € 5 uit elkaar.");
  const zonVolg = V.gesorteerd(vier, zon).map((x) => x.s.id);
  if (zonVolg.slice(0, 2).sort().join() !== "frank,zonneplan") waarschuw("Met zonnepanelen (2027) zijn Zonneplan en Frank niet meer de goedkoopste twee.");
  // Het korte antwoord noemt Tibber met zonnepanelen duurder dan Zonneplan en Frank (niet per se de duurste van de vier).
  if (zonVolg.indexOf("tibber") < 2) waarschuw("Met zonnepanelen (2027) is Tibber niet meer duurder dan Zonneplan en Frank.");
  if (VIER.some((v) => v.id === laagste.id)) waarschuw("De goedkoopste van alle aanbieders is nu een van de vier.");

  const kort = "\n" +
    '      <p class="kort-kop" id="kort-kop">Kort antwoord</p>\n' +
    "      <ul>\n" +
    "        <li><strong>Geen zonnepanelen:</strong> het maakt weinig uit. Zonneplan, Tibber en Frank zitten binnen " +
    eur(Math.max(...drieK) - Math.min(...drieK)) + " per jaar van elkaar. ANWB is " + range(anwb - Math.max(...drieK), anwb - Math.min(...drieK)) + " duurder.</li>\n" +
    "        <li><strong>Wel zonnepanelen:</strong> Zonneplan of Frank. Zij leggen iets bij voor elke kWh die je teruglevert, Tibber niet. Bij " +
    R.duizend(zon.terug) + " kWh teruglevering is Tibber vanaf 2027 " + range(tib - k(by("frank"), zon), tib - k(by("zonneplan"), zon)) + " per jaar duurder.</li>\n" +
    "        <li><strong>Veel automatiseren</strong> (Home Assistant, auto, batterij): Tibber. Van de vier heeft alleen Tibber een officiële koppeling.</li>\n" +
    "      </ul>\n" +
    '      <p class="kort-voet">Alleen de laagste prijs? ' + R.esc(laagste.name) + " kost zonder zonnepanelen " + eur(k(laagste, kale)) + " per jaar, " +
    eur(goedkoopsteVier.k.totaal - k(laagste, kale)) + " minder dan " + goedkoopsteVier.s.name + '. <a href="/aanbieders">Alle ' + lijst.length + " aanbieders</a></p>\n      ";

  const oudste = vier.map((s) => s.verified).sort()[0];
  const bron = "Per jaar = opslag plus vaste kosten, inclusief btw. Stroomprijs, belasting en netbeheer zijn bij alle vier gelijk. " +
    "Bonussen voor teruglevering overdag (Frank 15%, Zonneplan 10%) zitten er niet in. Tarieven gecontroleerd op " + R.datumNL(oudste) +
    ". Geen enkele aanbieder betaalt voor een plek op deze pagina.";

  const faqTekst = "De stroomprijs per uur is bij alle dynamische aanbieders gelijk; het verschil zit in de opslag en de vaste kosten. Bij " +
    R.duizend(kale.afname) + " kWh zonder zonnepanelen is van de " + lijst.length + " aanbieders die wij volgen " + laagste.name + " nu het goedkoopst, met " +
    eur(k(laagste, kale)) + " per jaar. Van deze vier is " + vierVolg[0].s.name + " het goedkoopst (" + eur(vierVolg[0].k.totaal) + "), met " +
    vierVolg[1].s.name + " (" + eur(vierVolg[1].k.totaal) + ") en " + vierVolg[2].s.name + " (" + eur(vierVolg[2].k.totaal) + ") er vlak achter. Heb je zonnepanelen, dan verandert de volgorde: vul je teruglevering in bovenaan deze pagina of op /aanbieders.";

  // ANWB Energie of Zonneplan: eigen sectie (GSC-punt 6a, nov 2026)
  const az = anwbZonneplan(cfg, by, kale, zon, k, waarschuw);

  let html = fs.readFileSync(ARTIKEL_PATH, "utf8");
  html = vervang(html, "VIER-AZ-KORT", az.kort, BESTAND);
  html = vervang(html, "VIER-AZ-TABEL", az.tabel, BESTAND);
  html = vervang(html, "VIER-AZ-FAQ", R.esc(az.faq), BESTAND);
  const azVraag = /("name": "Wat is goedkoper, ANWB Energie of Zonneplan\?",\s*"acceptedAnswer": \{\s*"@type": "Answer",\s*"text": )"(?:[^"\\]|\\.)*"/;
  if (!azVraag.test(html)) { console.error("FAQ-vraag over ANWB Energie of Zonneplan niet gevonden in de JSON-LD van " + BESTAND); process.exit(1); }
  html = html.replace(azVraag, (m, kop) => kop + JSON.stringify(az.faq));
  html = vervang(html, "VIER-KORT", kort, BESTAND);
  html = vervang(html, "VIER-VERSCHIL", V.verschilZin(vier, kale), BESTAND);
  html = vervang(html, "VIER-RIJEN", "\n" + V.rijenHtml(vier, kale) + "\n      ", BESTAND);
  const json = JSON.stringify(vier);
  if (json.includes("</")) { console.error("De JSON voor " + BESTAND + " bevat '</' en zou het script-blok afbreken."); process.exit(1); }
  html = vervang(html, "VIER-DATA", "\n  " + '<script type="application/json" id="vier-data">' + json + "</script>" + "\n  ", BESTAND);
  html = vervang(html, "VIER-BRON", bron, BESTAND);
  html = vervang(html, "VIER-FAQ", R.esc(faqTekst).replace("/aanbieders.", '<a href="/aanbieders">/aanbieders</a>.'), BESTAND);
  const vraag = /("name": "Wat is de goedkoopste dynamische energieleverancier\?",\s*"acceptedAnswer": \{\s*"@type": "Answer",\s*"text": )"(?:[^"\\]|\\.)*"/;
  if (!vraag.test(html)) { console.error("FAQ-vraag over de goedkoopste aanbieder niet gevonden in de JSON-LD van " + BESTAND); process.exit(1); }
  html = html.replace(vraag, (m, kop) => kop + JSON.stringify(faqTekst));
  // Paren, ANWB-keuzeblok, conclusie en FAQ Tibber of Zonneplan (dec 2026, #97): stonden met de
  // hand in de HTML en liepen achter op config.json.
  const p = paren(by, kale, zon, k, waarschuw);
  for (const naam of Object.keys(p.blokken)) html = vervang(html, naam, p.blokken[naam], BESTAND);
  const tzVraag = /("name": "Wat is beter, Tibber of Zonneplan\?",\s*"acceptedAnswer": \{\s*"@type": "Answer",\s*"text": )"(?:[^"\\]|\\.)*"/;
  if (!tzVraag.test(html)) { console.error("FAQ-vraag over Tibber of Zonneplan niet gevonden in de JSON-LD van " + BESTAND); process.exit(1); }
  html = html.replace(tzVraag, (m, kop) => kop + JSON.stringify(p.faqTZ));
  fs.writeFileSync(ARTIKEL_PATH, html, "utf8");
  console.log(BESTAND + " bijgewerkt: goedkoopst van de vier " + goedkoopsteVier.s.name + " (" + eur(goedkoopsteVier.k.totaal) + "), van alle " + laagste.name + " (" + eur(k(laagste, kale)) + ").");
}

// Bedragen en tabel voor de sectie "ANWB Energie of Zonneplan?". De tekst eromheen
// leunt op: Zonneplan goedkoper zonder panelen, ANWB lagere opslag, Zonneplan lagere
// vaste kosten en een plus op teruglevering. Verandert dat, dan volgt een waarschuwing.
// ── Paren, ANWB-keuzeblok, conclusie en FAQ Tibber of Zonneplan ──────────────
// Zelfde standaardsituatie als de tabel: 3.500 kWh, 2027, met zonnepanelen 2.000 kWh
// teruglevering. De redenen in de zinnen zijn tekst; klopt de richting niet meer, dan
// volgt een waarschuwing en moet de tekst hieronder worden nagelopen.
function paren(by, kale, zon, k, waarschuw) {
  const eur = (v) => R.eur0(v).replace(" ", "&nbsp;");
  const ct = (v) => R.ct(v).replace(/,00$/, "").replace(/(,\d)0$/, "$1");
  const range = (x, y) => (Math.round(x) === Math.round(y) ? eur(x) : eur(Math.min(x, y)) + " tot " + eur(Math.max(x, y)));
  const T = by("tibber"), F = by("frank"), Z = by("zonneplan"), A = by("anwb");
  const kk = (s) => k(s, kale), kz = (s) => k(s, zon);
  const tl = (s) => (R.tlVoor(s, zon.jaar) || {}).opslag_per_kwh || 0;
  const bonus = (s) => Math.round(((s.teruglevering && s.teruglevering.bonus && s.teruglevering.bonus.pct) || 0) * 100);
  // "is Zonneplan € 6 per jaar goedkoper" of "scheelt het minder dan € 1 per jaar"
  const verschil = (x, y, c) => {
    const kx = k(x, c), ky = k(y, c);
    if (Math.round(Math.abs(kx - ky)) < 1) return "scheelt het minder dan " + eur(1) + " per jaar";
    return "is " + (kx < ky ? x : y).name + " " + eur(Math.abs(kx - ky)) + " per jaar goedkoper";
  };
  if (tl(T) !== 0) waarschuw("Tibber legt in " + zon.jaar + " iets bij of houdt iets in op teruglevering; de paren zeggen 'Tibber niets'.");
  if (tl(A) !== 0) waarschuw("ANWB legt iets bij of houdt iets in op teruglevering; het paar Tibber-ANWB zegt 'allebei niets'.");
  if (!(kz(F) < kz(T))) waarschuw("Met zonnepanelen is Frank niet meer goedkoper dan Tibber.");
  if (!(kz(Z) < kz(T))) waarschuw("Met zonnepanelen is Zonneplan niet meer goedkoper dan Tibber.");
  if (Math.abs(kk(F) - kk(Z)) > 15 || Math.abs(kz(F) - kz(Z)) > 15) waarschuw("Frank en Zonneplan liggen meer dan € 15 uit elkaar; 'nek-aan-nekrace' klopt niet meer.");
  if (!(kk(A) > kk(F) && kk(A) > kk(Z) && kk(A) > kk(T))) waarschuw("ANWB is zonder zonnepanelen niet meer duurder dan Frank, Zonneplan en Tibber.");
  const blokken = {
    "VIER-PAAR-TF": "Zonder zonnepanelen " + verschil(T, F, kale) + ". Met zonnepanelen is Frank zo'n " + eur(kz(T) - kz(F)) +
      " per jaar goedkoper, omdat Frank " + ct(tl(F)) + " cent per teruggeleverde kWh bijlegt en Tibber niets. Tibber wint op de app en de officiële koppeling met Home Assistant.",
    "VIER-PAAR-TZ": "Zonder zonnepanelen " + verschil(T, Z, kale) + ". Met zonnepanelen is Zonneplan zo'n " + eur(kz(T) - kz(Z)) +
      " per jaar goedkoper, vóór de zonnebonus. Kies Tibber als je veel wilt automatiseren, Zonneplan als je panelen hebt.",
    "VIER-PAAR-FZ": "Dit is de nek-aan-nekrace. Zonder panelen " + verschil(F, Z, kale) + ", met panelen " + verschil(F, Z, zon) +
      ". De bonus overdag kan dat omdraaien: Frank geeft " + bonus(F) + "% met Slim Terugleveren, Zonneplan " + bonus(Z) + "% zonnebonus. Zonneplan scoort hoger op klanttevredenheid (9,6 tegen 8,6).",
    "VIER-PAAR-FA": "ANWB is " + eur(kk(A) - kk(F)) + " per jaar duurder zonder panelen en " + eur(kz(A) - kz(F)) +
      " duurder met panelen. Voor wie de uurprijzen zelf wil volgen, biedt Frank meer: een app met sturing van laadpaal en batterij.",
    "VIER-PAAR-TA": "Zonder zonnepanelen is ANWB " + eur(kk(A) - kk(T)) + " per jaar duurder. Met zonnepanelen is het verschil " + eur(kz(A) - kz(T)) +
      ": Tibber en ANWB leggen allebei niets bij voor teruggeleverde stroom. Tibber heeft de betere app en de officiële koppeling met Home Assistant, ANWB een Nederlands callcenter.",
    "VIER-KEUZE-ANWB": range(kk(A) - kk(F), kk(A) - kk(Z)),
  };
  const dTZ = Math.abs(kk(T) - kk(Z));
  const blokTZ = "Zonder zonnepanelen scheelt het in kosten " + (Math.round(dTZ) < 1 ? "minder dan " + eur(1) : "ongeveer " + eur(dTZ)) +
    " per jaar en kies je op de app: Tibber heeft de beste koppeling met Home Assistant. Met zonnepanelen is Zonneplan goedkoper, omdat Zonneplan " +
    ct(tl(Z)) + " cent per teruggeleverde kWh bijlegt en Tibber niets. Bij " + R.duizend(zon.terug) + " kWh teruglevering scheelt dat zo'n " + eur(kz(T) - kz(Z)) + " per jaar.";
  blokken["VIER-FAQ-TZ"] = blokTZ;
  return { blokken, faqTZ: blokTZ.replace(/&nbsp;/g, " ") };
}

function anwbZonneplan(cfg, by, kale, zon, k, waarschuw) {
  const vol = (id) => cfg.suppliers.find((x) => x.id === id);
  const a = by("anwb"), z = by("zonneplan"), A = vol("anwb"), Z = vol("zonneplan");
  const aK = k(a, kale), zK = k(z, kale), aZon = k(a, zon), zZon = k(z, zon);
  const ta = R.tarief(a, kale), tz = R.tarief(z, kale), taZon = R.tarief(a, zon);
  const vastVerschil = (ta.fixed_per_month - tz.fixed_per_month) * 12 * R.BTW;   // € per jaar, incl. btw
  const opslagVerschil = (tz.markup_per_kwh - ta.markup_per_kwh) * R.BTW;      // € per kWh, incl. btw
  if (zK >= aK) waarschuw("Zonneplan is zonder zonnepanelen niet meer goedkoper dan ANWB Energie.");
  if (vastVerschil <= 0 || opslagVerschil <= 0) waarschuw("ANWB heeft niet meer de lagere opslag en Zonneplan niet meer de lagere vaste kosten.");
  if (!(Z.teruglevering && Z.teruglevering.opslag_per_kwh > 0)) waarschuw("Zonneplan legt niets meer bij op teruglevering.");
  // De lopende tekst noemt deze bedragen letterlijk; wijken ze af, dan de tekst nalopen.
  const tekst = [[ta.markup_per_kwh * R.BTW, 0.015], [taZon.markup_per_kwh * R.BTW, 0.017], [tz.markup_per_kwh * R.BTW, 0.02], [ta.fixed_per_month * R.BTW, 8.5], [tz.fixed_per_month * R.BTW, 6.25],
    [Z.teruglevering && Z.teruglevering.opslag_per_kwh, 0.02], [Z.teruglevering && Z.teruglevering.bonus && Z.teruglevering.bonus.pct, 0.1]];
  if (tekst.some(([echt, inTekst]) => Math.abs((echt || 0) - inTekst) > 0.0005)) waarschuw("Een tarief van ANWB of Zonneplan wijkt af van de bedragen in de sectie 'ANWB Energie of Zonneplan?'.");
  const omslag = opslagVerschil > 0 ? Math.round(vastVerschil / opslagVerschil / 500) * 500 : 0;
  const eur = (v) => R.eur0(v);
  const ja = (s, sleutel) => {
    const m = s.kenmerken && s.kenmerken[sleutel];
    if (!m || m.status === "onbekend") return "onbekend";
    if (m.status === "nee") return "nee";
    return R.esc(m.hoe || "ja");
  };
  const bonus = Z.teruglevering && Z.teruglevering.bonus;
  const terugZ = R.terugKort(Z) + (bonus ? ", plus " + Math.round(bonus.pct * 100) + "% Zonnebonus overdag (tot " + R.duizend(bonus.max_kwh) + " kWh)" : "");
  const kwartier = (s) => (s.kenmerken && s.kenmerken.kwartier && s.kenmerken.kwartier.status === "ja" ? "per kwartier" : "per uur");
  const score = (s) => (s.score ? String(s.score).replace(".", ",") + " (" + R.duizend(s.score_reviews) + " reviews)" : "onbekend");
  const rij = (kop, x, y) => "        <tr><th scope=\"row\">" + kop + "</th><td>" + x + "</td><td>" + y + "</td></tr>";
  const tabel = "\n" +
    '    <table class="artikel-table az-tabel">\n' +
    '      <thead><tr><th scope="col"></th><th scope="col">ANWB Energie</th><th scope="col">Zonneplan</th></tr></thead>\n' +
    "      <tbody>\n" + [
      rij("Per jaar, " + R.duizend(kale.afname) + " kWh, geen panelen", "<b>" + eur(aK) + "</b>", "<b>" + eur(zK) + "</b>"),
      rij("Per jaar, met " + R.duizend(zon.terug) + " kWh teruglevering", "<b>" + eur(aZon) + "</b>", "<b>" + eur(zZon) + "</b>"),
      rij("Opslag per kWh", R.ct(ta.markup_per_kwh * R.BTW) + " ct" + (taZon.markup_per_kwh !== ta.markup_per_kwh ? " (" + R.ct(taZon.markup_per_kwh * R.BTW) + " ct als je teruglevert)" : ""), R.ct(tz.markup_per_kwh * R.BTW) + " ct"),
      rij("Vaste kosten", R.eur2(ta.fixed_per_month * R.BTW) + " per maand", R.eur2(tz.fixed_per_month * R.BTW) + " per maand"),
      rij("Teruglevering", R.terugKort(A), terugZ),
      rij("Prijs", kwartier(A), kwartier(Z)),
      rij("Opzeggen", R.esc(A.opzeg || "onbekend"), R.esc(Z.opzeg || "onbekend")),
      rij("Slim laden", ja(A, "ev"), ja(Z, "ev")),
      rij("Thuisbatterij sturen", ja(A, "batterij"), ja(Z, "batterij")),
      rij("Trustpilot", score(A), score(Z)),
    ].join("\n") + "\n      </tbody>\n    </table>\n    ";
  const kort = "Zonneplan is voor de meeste huishoudens goedkoper. Bij " + R.duizend(kale.afname) + " kWh per jaar zonder zonnepanelen betaal je bij Zonneplan " +
    eur(zK) + " aan opslag en vaste kosten, bij ANWB Energie " + eur(aK) + ". Met " + R.duizend(zon.terug) + " kWh teruglevering wordt dat " +
    eur(zZon) + " tegen " + eur(aZon) + ". Zonder zonnepanelen wordt ANWB goedkoper als je meer dan ongeveer " + R.duizend(omslag) + " kWh per jaar van het net haalt.";
  const faq = "Zonneplan, tenzij je veel stroom gebruikt. Bij " + R.duizend(kale.afname) + " kWh zonder zonnepanelen kost Zonneplan " + eur(zK) +
    " per jaar aan opslag en vaste kosten en ANWB Energie " + eur(aK) + ". ANWB heeft een lagere opslag per kWh, maar hogere vaste kosten; dat haalt ANWB in boven ongeveer " +
    R.duizend(omslag) + " kWh per jaar. Met zonnepanelen is het verschil groter, omdat Zonneplan " + String(Math.round(Z.teruglevering.opslag_per_kwh * 100)) + " cent per teruggeleverde kWh bijlegt en ANWB alleen de kale marktprijs geeft: bij " +
    R.duizend(zon.terug) + " kWh teruglevering " + eur(aZon - zZon) + " per jaar, nog zonder de Zonnebonus.";
  return { kort: kort, tabel: tabel, faq: faq };
}

build();
