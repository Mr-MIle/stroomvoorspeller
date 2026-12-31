// share.js — deelknoppen voor stroomvoorspeller.nl
// Bouwt een korte deeltekst (incl. link naar de juiste pagina) uit de prijzen
// die app.js of morgen.js al heeft opgehaald (event "sv:prijsdata"), en
// bedraadt WhatsApp, X, Kopiëren en native delen (Web Share API).
// Bewust geen eigen fetch van /data/ha.json meer: dat kostte per bezoek een
// extra CDN-verzoek (Vercel Hobby-limiet, 4 dec 2026). De som is dezelfde als
// build_day in scripts/generate_ha.py; pas die twee samen aan.
// Zet daaronder ook de beginscherm-strip neer voor mobiele bezoekers (#84). Op de
// home is dat sinds dec 2026 het meldingsblok (#101 stap 2b), met de strip als terugval.
(function () {
  "use strict";

  var SITE = "https://stroomvoorspeller.nl";

  // EUR/kWh -> ct/kWh, NL-notatie met 1 decimaal (bv. 0.07827 -> "7,8")
  function ct(eurPerKwh) {
    return (Number(eurPerKwh) * 100).toLocaleString("nl-NL", {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1
    });
  }

  // Uur uit ISO-start (bv. "2026-06-07T14:00:00+02:00" -> "14:00")
  function hour(iso) {
    var m = String(iso).match(/T(\d{2}:\d{2})/);
    return m ? m[1] : "";
  }

  var WEEKDAYS = ["zo", "ma", "di", "wo", "do", "vr", "za"];
  var MONTHS = ["januari", "februari", "maart", "april", "mei", "juni",
    "juli", "augustus", "september", "oktober", "november", "december"];

  // "2026-06-07" -> "zo 7 juni"
  function dutchDate(ymd) {
    var p = String(ymd).split("-");
    if (p.length !== 3) return "";
    var d = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2]));
    return WEEKDAYS[d.getUTCDay()] + " " + (+p[2]) + " " + MONTHS[+p[1] - 1];
  }

  function buildText(day, block) {
    var cheap = block.cheapest, exp = block.most_expensive;
    if (day === "tomorrow") {
      return "⚡ Stroomprijzen morgen (" + dutchDate(block.date) + "): " +
        "goedkoopst om " + hour(cheap.start) + " (" + ct(cheap.all_in) + " ct/kWh), " +
        "duurst om " + hour(exp.start) + " (" + ct(exp.all_in) + " ct). " +
        "Gemiddeld " + ct(block.average_all_in) + " ct/kWh incl. btw.\n\n" +
        "👉 Alle 24 uren: " + SITE + "/morgen";
    }
    return "⚡ Stroomprijzen vandaag (" + dutchDate(block.date) + "): " +
      "goedkoopst om " + hour(cheap.start) + " (" + ct(cheap.all_in) + " ct/kWh), " +
      "duurst om " + hour(exp.start) + " (" + ct(exp.all_in) + " ct). " +
      "Gemiddeld " + ct(block.average_all_in) + " ct/kWh incl. btw.\n\n" +
      "👉 Bekijk alle uurprijzen: " + SITE;
  }

  function init() {
    initMeldingblok();

    var row = document.getElementById("share-row");
    if (!row) return;
    var container = document.querySelector(".share-tip");
    var day = row.getAttribute("data-share-day") === "tomorrow" ? "tomorrow" : "today";

    wachtOpPrijzen(function (data) {
      var block = null;
      try { block = data && dagBlok(data.config, data.prices, day); } catch (e) { block = null; }
      // Geen (volledige) data → rij verbergen i.p.v. een leeg bericht delen.
      if (!block || block.complete === false || !block.cheapest || !block.most_expensive) {
        if (container) container.hidden = true;
        return;
      }

      var text = buildText(day, block);
      var url = day === "tomorrow" ? SITE + "/morgen" : SITE;

      wire(row, text, url);
      if (container) container.hidden = false;
    });
  }

  // Prijsdata van de pagina zelf: app.js/morgen.js zetten window.svPrijsdata
  // en sturen "sv:prijsdata". Komt er niets, dan blijft de rij verborgen.
  function wachtOpPrijzen(cb) {
    if (window.svPrijsdata) { cb(window.svPrijsdata); return; }
    document.addEventListener("sv:prijsdata", function () { cb(window.svPrijsdata); }, { once: true });
  }

  // Zelfde som als build_day in scripts/generate_ha.py:
  // all_in = (markt + gemiddelde opslag + energiebelasting) x btw, per heel uur.
  // Rond 1 januari kan morgen al onder het nieuwe tarief vallen: eb van het jaar van de datum.
  function belasting(config, datum) {
    var t = (config && config.taxes) || {};
    var eb = t.energiebelasting_per_kwh, jaar = String(datum || "").slice(0, 4);
    if (jaar && Number(jaar) !== Number(t.year)) {
      var straks = (t.per_jaar || {})[jaar];
      var rij = (((config || {}).belasting_per_jaar || {}).jaren || {})[jaar];
      if (straks) eb = straks.energiebelasting_per_kwh;
      else if (rij) eb = rij.eb + (rij.ode || 0);
    }
    var opslag = 0.017;
    var sups = (config && config.suppliers) || [];
    for (var i = 0; i < sups.length; i++) {
      if (sups[i].id === "average") {
        if (typeof sups[i].markup_per_kwh === "number") opslag = sups[i].markup_per_kwh;
        break;
      }
    }
    return {
      eb: typeof eb === "number" ? eb : 0.0916,
      btw: typeof t.btw_factor === "number" ? t.btw_factor : 1.21,
      opslag: opslag
    };
  }

  function r5(x) { return Math.round(x * 1e5) / 1e5; }

  // Datum (YYYY-MM-DD) in Amsterdam, eventueel een dag later.
  function amsterdamDatum(plusDag) {
    var d = new Date(Date.now() + (plusDag ? 86400000 : 0));
    try {
      return new Intl.DateTimeFormat("en-CA", {
        timeZone: "Europe/Amsterdam", year: "numeric", month: "2-digit", day: "2-digit"
      }).format(d);
    } catch (e) {
      return d.toISOString().slice(0, 10);
    }
  }

  function dagBlok(config, prices, day) {
    if (!Array.isArray(prices)) return null;
    var datum = amsterdamDatum(day === "tomorrow");
    var tax = belasting(config, datum);
    var uren = prices
      .filter(function (p) {
        var t = String(p.time || "");
        return t.slice(0, 10) === datum && t.slice(14, 16) === "00" && typeof p.price === "number";
      })
      .sort(function (a, b) { return Date.parse(a.time) - Date.parse(b.time); })
      .map(function (p) {
        return {
          start: p.time,
          market: p.price / 1000,
          all_in: r5((p.price / 1000 + tax.opslag + tax.eb) * tax.btw)
        };
      });
    if (!uren.length) return null;
    var goedkoop = uren[0], duur = uren[0], som = 0;
    uren.forEach(function (h) {
      if (h.market < goedkoop.market) goedkoop = h;
      if (h.market > duur.market) duur = h;
      som += h.all_in;
    });
    return {
      date: datum,
      complete: uren.length >= 23,   // 23 i.v.m. DST-dag met 23 uur
      average_all_in: r5(som / uren.length),
      cheapest: goedkoop,
      most_expensive: duur
    };
  }

  function wire(row, text, url) {
    var enc = encodeURIComponent(text);

    var wa = row.querySelector(".share-wa");
    if (wa) {
      wa.addEventListener("click", function () {
        window.open("https://wa.me/?text=" + enc, "_blank", "noopener");
      });
    }

    var x = row.querySelector(".share-x");
    if (x) {
      x.addEventListener("click", function () {
        window.open("https://twitter.com/intent/tweet?text=" + enc, "_blank", "noopener");
      });
    }

    var copy = row.querySelector(".share-copy");
    if (copy) {
      copy.addEventListener("click", function () {
        var done = function () {
          copy.classList.add("is-copied");
          setTimeout(function () { copy.classList.remove("is-copied"); }, 1600);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text); done(); });
        } else {
          fallbackCopy(text);
          done();
        }
      });
    }

    var native = row.querySelector(".share-native");
    if (native) {
      if (navigator.share) {
        native.hidden = false;
        native.addEventListener("click", function () {
          navigator.share({ text: text, url: url }).catch(function () {});
        });
      } else {
        native.hidden = true;
      }
    }
  }

  /* Beginscherm-strip (#84)
   * Mobiele bezoeker wijzen op de webapp. Android kan het in één tik via
   * beforeinstallprompt; iOS heeft daar geen API voor, dus daar tonen we de
   * ene handeling die wél werkt: het deelmenu.
   * Onafhankelijk van de prijsdata — deze strip hangt niet aan de prijzen.
   */
  var INSTALL_OPSLAG = "sv-install-weg";
  var INSTALL_DAGEN = 60;

  // Zet op true zodra op een echte iPhone is vastgesteld dat "Zet op
  // beginscherm" in het web-deelmenu (navigator.share) staat. Dan opent de
  // knop dat menu direct in plaats van alleen uit te leggen waar het zit.
  var IOS_DEELMENU_WERKT = false;

  // Het deelicoon van iOS, zodat de uitleg laat zien waar je moet tikken.
  var DEEL_ICOON = '<svg class="install-deelicoon" viewBox="0 0 24 24" width="15" height="15" ' +
    'aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" ' +
    'stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M12 3.5v10M12 3.5L8.8 6.7M12 3.5l3.2 3.2"/>' +
    '<path d="M7.5 10.5H5.5v10h13v-10h-2"/></svg>';

  // Chrome kan dit event al afvuren voordat de DOM klaar is, dus luisteren we
  // meteen bij het laden van dit script en niet pas in initInstall().
  var wachtendePrompt = null;
  var meldPrompt = null;
  window.addEventListener("beforeinstallprompt", function (e) {
    e.preventDefault();
    wachtendePrompt = e;
    if (meldPrompt) meldPrompt();
  });

  function installWeggeklikt() {
    try {
      var v = window.localStorage.getItem(INSTALL_OPSLAG);
      if (!v) return false;
      var t = parseInt(v, 10);
      return !!t && Date.now() - t < INSTALL_DAGEN * 86400000;
    } catch (e) { return false; }
  }

  function onthoudInstallWegklik() {
    try { window.localStorage.setItem(INSTALL_OPSLAG, String(Date.now())); } catch (e) {}
  }

  function alsAppGeopend() {
    try {
      if (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) return true;
    } catch (e) {}
    return navigator.standalone === true;
  }

  function isMobiel() {
    try {
      return window.matchMedia("(pointer: coarse)").matches || window.innerWidth <= 720;
    } catch (e) { return window.innerWidth <= 720; }
  }

  function isIOS() {
    var ua = navigator.userAgent || "";
    if (/iPad|iPhone|iPod/.test(ua)) return true;
    // iPad met iPadOS 13+ meldt zich als Mac met aanraakscherm
    return /Macintosh/.test(ua) && navigator.maxTouchPoints > 1;
  }

  // In-app-browsers (Facebook, Instagram, LinkedIn) hebben geen "Zet op
  // beginscherm". Daar is de enige goede raad: open de pagina in Safari.
  function isInAppBrowser() {
    return /FBAN|FBAV|Instagram|LinkedInApp|Line\//.test(navigator.userAgent || "");
  }

  function installStijl() {
    if (document.getElementById("install-stijl")) return;
    var s = document.createElement("style");
    s.id = "install-stijl";
    s.textContent =
      ".install-tip{position:relative;margin:-0.6rem 0 1.4rem;padding:0.6rem 2.9rem 0.6rem 0.85rem;" +
      "border:1px solid var(--c-border);border-radius:var(--radius-sm,8px);background:var(--c-surface,#fff);" +
      "display:flex;align-items:center;gap:0.6rem;flex-wrap:wrap}" +
      ".install-tip-tekst{flex:1 1 9rem;margin:0;font-size:0.9rem;color:var(--c-text-soft)}" +
      ".install-tip-knop{flex:0 0 auto;min-height:44px;padding:0 0.9rem;border:1px solid var(--c-brand,#1D2B53);" +
      "border-radius:var(--radius-sm,8px);background:var(--c-brand-fill,#1D2B53);color:#fff;font:inherit;" +
      "font-size:0.9rem;font-weight:600;cursor:pointer}" +
      ".install-tip-knop:active{transform:scale(0.97)}" +
      ".install-tip-sluit{position:absolute;top:0;right:0;width:44px;height:44px;border:0;background:none;" +
      "color:var(--c-text-soft);font-size:1.1rem;line-height:1;cursor:pointer}" +
      ".install-tip-hulp{flex:1 1 100%;margin:0.5rem 0 0;font-size:0.88rem;color:var(--c-text-soft);line-height:1.45}" +
      ".install-tip-hulp[hidden]{display:none}" +
      ".install-deelicoon{vertical-align:-3px;margin:0 2px}" +
      ".melding-blok{position:relative;margin:-0.6rem 0 1.4rem;padding:14px;border:1px solid var(--c-border);" +
      "border-radius:var(--radius-sm,8px);background:var(--c-surface-soft,#f3f5fb)}" +
      ".melding-blok--app{margin:12px 0 0}" +
      ".melding-kop{margin:0 34px 4px 0;font-weight:700;line-height:1.35;color:var(--c-text)}" +
      ".melding-kop:focus{outline:none}" +
      ".melding-kop--aan{color:var(--c-cheap-link)}" +
      ".melding-tekst,.melding-stappen{margin:0;font-size:0.9rem;line-height:1.5;color:var(--c-text-soft)}" +
      ".melding-stappen{margin-top:8px;padding-left:1.3rem}" +
      ".melding-stappen li{margin-bottom:6px}" +
      ".melding-stappen b{color:var(--c-text)}" +
      ".melding-blok .push-knop{display:block;width:100%;margin-top:12px}" +
      ".melding-blok .push-knop[hidden],.melding-link[hidden]{display:none}" +
      ".melding-blok .push-status{margin-top:10px}" +
      ".melding-link{min-height:44px;margin-top:4px;padding:0;border:0;background:none;color:var(--c-accent);" +
      "font:inherit;font-size:0.9rem;text-align:left;text-decoration:underline;cursor:pointer}";
    document.head.appendChild(s);
  }

  /* Meldingsblok op de home (#101 stap 2b)
   * Vraagt of iemand de dagelijkse melding wil. In de browser staat het onder de
   * goedkoopste momenten; geopend vanaf het beginscherm direct onder de nu-kaart.
   * - Android e.d.: knop zet de melding meteen aan (push.js doet het werk).
   * - iPhone in de browser: daar kan een site geen meldingen sturen, dus tonen we
   *   geen aan-knop maar de stappen naar het beginscherm.
   * push.js wordt pas opgehaald als het blok bijna in beeld is, zodat het niet bij
   * elk homebezoek een extra CDN-verzoek kost (Vercel Hobby-limiet).
   * Kan of hoeft de melding niet, dan komt de gewone beginscherm-strip.
   */
  var MELDING_OPSLAG = "sv-melding-weg";
  var MELDING_UITLEG = "Eén bericht per dag: is stroom morgen goedkoper of duurder, en op welke uren? " +
    "Geen account, geen mailadres.";

  function meldingWeggeklikt() {
    try {
      var t = parseInt(window.localStorage.getItem(MELDING_OPSLAG), 10);
      return !!t && Date.now() - t < INSTALL_DAGEN * 86400000;
    } catch (e) { return false; }
  }

  // Webpush bestaat op iPhone en iPad sinds iOS 16.4.
  function iosTeOud() {
    var m = (navigator.userAgent || "").match(/OS (\d+)_(\d+)/);
    return !!m && (+m[1] < 16 || (+m[1] === 16 && +m[2] < 4));
  }

  function telKlik(naam, titel) {
    try {
      fetch("/api/klik", { method: "POST", body: JSON.stringify({ e: naam, t: titel }), keepalive: true })
        .catch(function () {});
    } catch (e) {}
  }

  function initMeldingblok() {
    var kaart = document.querySelector(".now-card");
    var momenten = document.querySelector(".share-tip--momenten");
    if (!kaart || !momenten) { initInstall(); return; }
    if (!isMobiel() || meldingWeggeklikt()) return;

    var app = alsAppGeopend();
    if (isIOS() && !app) {
      if (iosTeOud()) initInstall(); else bouwMeldingblok(momenten, false, true);
      return;
    }
    var kan = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
    if (!kan || Notification.permission === "denied") { initInstall(); return; }
    // Zonder toestemming kan er geen abonnement zijn: meteen tonen, dan verspringt er niets.
    if (Notification.permission !== "granted") {
      bouwMeldingblok(app ? kaart : momenten, app, false);
      return;
    }
    navigator.serviceWorker.getRegistration().then(function (reg) {
      return reg ? reg.pushManager.getSubscription() : null;
    }).then(function (abo) {
      if (abo) initInstall(); else bouwMeldingblok(app ? kaart : momenten, app, false);
    }).catch(initInstall);
  }

  function bouwMeldingblok(anker, app, iosBrowser) {
    installStijl();
    var blok = document.createElement("section");
    blok.className = "melding-blok" + (app ? " melding-blok--app" : "");
    blok.setAttribute("aria-label", "Melding als de prijzen van morgen er zijn");
    if (!iosBrowser) blok.setAttribute("data-push", "home");
    blok.innerHTML =
      '<p class="melding-kop" tabindex="-1">Melding als de prijzen van morgen er zijn?</p>' +
      '<p class="melding-tekst">' + MELDING_UITLEG +
      (iosBrowser ? " Op een iPhone of iPad werkt dit als de site op je beginscherm staat." : "") + "</p>" +
      '<button type="button" class="push-knop" data-push-knop>' +
      (iosBrowser ? "Laat zien hoe" : "Zet meldingen aan") + "</button>" +
      '<p class="push-status" data-push-status role="status" hidden></p>' +
      '<button type="button" class="melding-link" hidden>Zet de site ook op je beginscherm</button>' +
      '<button type="button" class="install-tip-sluit" aria-label="Niet meer tonen">&times;</button>';

    var kop = blok.querySelector(".melding-kop");
    var tekst = blok.querySelector(".melding-tekst");
    var knop = blok.querySelector(".push-knop");
    var link = blok.querySelector(".melding-link");
    var sluit = blok.querySelector(".install-tip-sluit");

    sluit.addEventListener("click", function () {
      try { window.localStorage.setItem(MELDING_OPSLAG, String(Date.now())); } catch (e) {}
      blok.remove();
    });

    if (iosBrowser) {
      knop.addEventListener("click", function (e) {
        if (isInAppBrowser()) {
          kop.textContent = "Open de site eerst in Safari";
          tekst.textContent = "In deze app bestaat de knop “Zet op beginscherm” niet. Ga in Safari naar " +
            "stroomvoorspeller.nl en tik daar weer op “Laat zien hoe”.";
        } else {
          kop.textContent = "In 3 stappen";
          tekst.outerHTML = '<ol class="melding-stappen"><li>Tik op ' + DEEL_ICOON + " <b>Deel</b>. " +
            "Zie je die niet, tik dan eerst op de 3 puntjes naast het webadres.</li>" +
            "<li>Kies <b>Zet op beginscherm</b> en tik op <b>Voeg toe</b>.</li>" +
            "<li>Open <b>Stroomprijs</b> vanaf je beginscherm en tik daar op <b>Zet meldingen aan</b>.</li></ol>";
        }
        knop.remove();
        kop.focus({ preventScroll: true });
        if (e.isTrusted) telKlik("tip-melding-iphone-uitleg", "Meldingsblok home: uitleg iPhone");
      });
    } else {
      // push.js meldt dat het gelukt is; daarna is de knop niet meer nodig.
      blok.addEventListener("sv:push-aan", function () {
        kop.textContent = "Meldingen staan aan";
        kop.className += " melding-kop--aan";
        tekst.innerHTML = "Je krijgt één bericht per dag, zodra de prijzen van morgen bekend zijn. " +
          'Uitzetten kan op de pagina <a href="/morgen">Morgen</a>.';
        knop.hidden = true;
        blok.querySelector(".push-status").hidden = true;
        sluit.remove();
        kop.focus({ preventScroll: true });
      });
      if (!app && !installWeggeklikt()) {
        link.hidden = false;
        link.addEventListener("click", function () {
          if (wachtendePrompt) {
            var p = wachtendePrompt;
            wachtendePrompt = null;
            p.prompt();
            p.userChoice.then(function (keuze) {
              if (keuze && keuze.outcome === "accepted") { onthoudInstallWegklik(); link.remove(); }
            }).catch(function () {});
            return;
          }
          var hulp = document.createElement("p");
          hulp.className = "melding-tekst";
          hulp.style.marginTop = "10px";
          hulp.setAttribute("role", "status");
          hulp.textContent = "Open het menu van je browser (⋮) en kies “App installeren” of “Toevoegen aan beginscherm”.";
          link.replaceWith(hulp);
        });
        window.addEventListener("appinstalled", function () { onthoudInstallWegklik(); link.remove(); });
      }
      laadPushBijna(blok);
    }
    anker.parentNode.insertBefore(blok, anker.nextSibling);
  }

  function laadPushBijna(blok) {
    var geladen = false;
    function laad() {
      if (geladen) return;
      geladen = true;
      var s = document.createElement("script");
      s.src = "/push.js";
      document.head.appendChild(s);
    }
    if (!("IntersectionObserver" in window)) { setTimeout(laad, 0); return; }
    var kijker = new IntersectionObserver(function (items) {
      if (items.some(function (i) { return i.isIntersecting; })) { kijker.disconnect(); laad(); }
    }, { rootMargin: "800px 0px" });
    kijker.observe(blok);
  }

  function initInstall() {
    if (!isMobiel() || alsAppGeopend() || installWeggeklikt()) return;
    var anker = document.querySelector(".share-tip");
    if (!anker || document.querySelector(".install-tip")) return;
    // Op de home staan de deelknoppen sinds okt 2026 ín de nu-kaart; de strip komt
    // dan onder de kaart, niet erin.
    var kaart = anker.closest ? anker.closest(".now-card") : null;
    if (kaart) anker = kaart;

    var ios = isIOS();
    var strip = document.createElement("section");
    strip.className = "install-tip";
    if (kaart) strip.style.margin = "12px 0 0";
    strip.setAttribute("aria-label", "Stroomvoorspeller op je beginscherm");

    var tekst = document.createElement("p");
    tekst.className = "install-tip-tekst";
    tekst.textContent = "Elke dag de prijzen checken? Zet deze site op je beginscherm.";

    var knop = document.createElement("button");
    knop.type = "button";
    knop.className = "install-tip-knop";
    knop.textContent = ios ? "Uitleg" : "Toevoegen";

    var sluit = document.createElement("button");
    sluit.type = "button";
    sluit.className = "install-tip-sluit";
    sluit.setAttribute("aria-label", "Niet meer tonen");
    sluit.innerHTML = "&times;";

    var hulp = document.createElement("p");
    hulp.className = "install-tip-hulp";
    hulp.hidden = true;

    sluit.addEventListener("click", function () {
      onthoudInstallWegklik();
      strip.remove();
    });

    knop.addEventListener("click", function () {
      if (wachtendePrompt) {
        var p = wachtendePrompt;
        wachtendePrompt = null;
        p.prompt();
        p.userChoice.then(function (keuze) {
          if (keuze && keuze.outcome === "accepted") {
            onthoudInstallWegklik();
            strip.remove();
          } else {
            knop.textContent = "Toevoegen";
          }
        }).catch(function () {});
        return;
      }
      if (ios && IOS_DEELMENU_WERKT && navigator.share) {
        navigator.share({ url: SITE }).catch(function () {});
      }
      if (isInAppBrowser()) {
        hulp.textContent = "Open deze pagina eerst in Safari. In deze app bestaat de knop " +
          "“Zet op beginscherm” niet.";
      } else if (ios) {
        hulp.innerHTML = "Tik onderin op het deelicoon " + DEEL_ICOON +
          " en kies “Zet op beginscherm”.";
      } else {
        hulp.textContent = "Open het menu van je browser (⋮) en kies “App installeren” " +
          "of “Toevoegen aan beginscherm”.";
      }
      hulp.hidden = false;
      knop.hidden = true;
    });

    strip.appendChild(tekst);
    strip.appendChild(knop);
    strip.appendChild(sluit);
    strip.appendChild(hulp);
    installStijl();
    anker.parentNode.insertBefore(strip, anker.nextSibling);

    // Android/Chrome: echte installatie in één tik. Het event kan vóór of ná
    // het bouwen van de strip binnenkomen; beide gevallen komen hier uit.
    meldPrompt = function () {
      knop.hidden = false;
      hulp.hidden = true;
      knop.textContent = "Toevoegen";
    };
    if (wachtendePrompt) meldPrompt();

    window.addEventListener("appinstalled", function () {
      onthoudInstallWegklik();
      strip.remove();
    });
  }

  function fallbackCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "absolute";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } catch (e) {}
    document.body.removeChild(ta);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
