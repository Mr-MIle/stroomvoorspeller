/*
 * Gedeeld hoofdmenu voor stroomvoorspeller.nl.
 * Een bron voor het menu: pas hieronder NAV aan en het werkt op alle pagina's.
 * Vervangt de (no-JS fallback) inhoud van <nav class="primary-nav"> door een
 * gegroepeerd menu met uitklapmenu's. Markeert de huidige pagina automatisch.
 */
(function () {
  "use strict";

  var NAV = [
    { label: "Prijzen", children: [
      { href: "/", label: "Nu" },
      { href: "/morgen", label: "Morgen" },
      // Pushmelding met de prijzen van morgen; vooral op de telefoon (dec 2026).
      { href: "/meldingen", label: "Melding prijzen morgen" },
      { href: "/historisch", label: "Historisch" },
      { href: "/records", label: "Records" },
      // Prijs per land en stroom van en naar Nederland, vandaag.
      { href: "/europa", label: "Europa" }
    ] },
    { href: "/aanbieders", label: "Aanbieders" },
    // Rekentools: vragen over je eigen huis. Bespaarplan staat bovenaan als
    // startpunt voor wie nog niet weet waar te beginnen.
    { label: "Rekentools", children: [
      { href: "/bespaarplan", label: "Bespaarplan: waar begin ik?" },
      { href: "/dynamisch-berekenen", label: "Dynamisch contract" },
      // Laadplanner: wanneer laad je de auto het goedkoopst tot je vertrek.
      { href: "/auto-laden", label: "Auto laden: beste moment" },
      { href: "/salderen-berekenen", label: "Einde salderen" },
      { href: "/jaarafrekening-check", label: "Jaarafrekening-check" },
      { href: "/ere-vergelijken", label: "ERE-certificaten" }
    ] },
    // Alles over de thuisbatterij bij elkaar (dec 2026).
    { label: "Thuisbatterij", children: [
      { href: "/batterij-besparing", label: "Koppel je batterij" },
      { href: "/batterijen-van-anderen", label: "Batterijen van anderen" },
      { href: "/batterij-berekenen", label: "Terugverdientijd" },
      { href: "/batterijen-vergelijken", label: "Batterijen vergelijken" },
      { href: "/batterij", label: "Mijn batterij, dag voor dag" }
    ] },
    // Onze prijzen in je eigen systeem: Home Assistant, widget, agenda, open data (dec 2026).
    { href: "/integraties", label: "Integraties" },
    { href: "/kennisbank/", label: "Kennisbank" }
  ];

  function norm(p) {
    if (!p) return "/";
    p = p.replace(/index\.html$/, "").replace(/\.html$/, "");
    if (p.length > 1 && p.charAt(p.length - 1) === "/") p = p.slice(0, -1);
    return p === "" ? "/" : p;
  }

  function isActive(href, loc) {
    var h = norm(href), l = norm(loc);
    if (h === "/") return l === "/";
    return l === h || l.indexOf(h + "/") === 0;
  }

  function build(loc) {
    var nav = document.querySelector("nav.primary-nav");
    if (!nav) return;
    nav.innerHTML = "";

    NAV.forEach(function (item, idx) {
      if (!item.children) {
        var a = document.createElement("a");
        a.href = item.href;
        a.textContent = item.label;
        a.className = "nav-top";
        if (isActive(item.href, loc)) a.setAttribute("aria-current", "page");
        nav.appendChild(a);
        return;
      }

      var group = document.createElement("div");
      group.className = "nav-group";

      var anyActive = item.children.some(function (c) { return isActive(c.href, loc); });

      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "nav-top nav-toggle";
      btn.setAttribute("aria-expanded", "false");
      btn.setAttribute("aria-haspopup", "true");
      var menuId = "nav-menu-" + idx;
      btn.setAttribute("aria-controls", menuId);
      btn.innerHTML = item.label + ' <span class="nav-caret" aria-hidden="true">&#9662;</span>';
      if (anyActive) btn.setAttribute("aria-current", "page");

      var menu = document.createElement("div");
      menu.className = "nav-menu";
      menu.id = menuId;
      menu.setAttribute("role", "menu");

      item.children.forEach(function (c) {
        var ca = document.createElement("a");
        ca.href = c.href;
        ca.textContent = c.label;
        ca.setAttribute("role", "menuitem");
        if (isActive(c.href, loc)) ca.setAttribute("aria-current", "page");
        menu.appendChild(ca);
      });

      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        var open = group.classList.toggle("open");
        btn.setAttribute("aria-expanded", open ? "true" : "false");
        closeOthers(group);
      });

      group.appendChild(btn);
      group.appendChild(menu);
      nav.appendChild(group);
    });

    // Vanaf nu het opgebouwde menu: de CSS hield tot hier de plek vast (styles.css, onderaan).
    nav.classList.add("is-built");

    var burger = initBurger(nav);
    initMiniBar(nav);

    document.addEventListener("click", function (e) {
      closeOthers(null);
      if (burger && !nav.contains(e.target)) setBurger(nav, burger, false);
    });
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape") return;
      // #104: stond de focus in een uitklapmenu, zet hem terug op de knop,
      // anders blijft hij op een link die na het sluiten verborgen is.
      var groep = document.activeElement && document.activeElement.closest
        ? document.activeElement.closest("nav.primary-nav .nav-group.open") : null;
      closeOthers(null);
      if (groep) { var knop = groep.querySelector(".nav-toggle"); if (knop) knop.focus(); }
      if (burger && nav.classList.contains("is-open")) {
        setBurger(nav, burger, false);
        burger.focus();
      }
    });
  }

  // Menuknop voor smal scherm. Op desktop verborgen (CSS); daar blijft het
  // gewone menu met uitklapmenu's staan. Op mobiel klapt het menu als paneel
  // open onder de kop, met de groepen als kopjes.
  function initBurger(nav) {
    var row = nav.parentNode;
    if (!row || row.querySelector(".nav-burger")) return null;
    if (!nav.id) nav.id = "hoofdmenu";
    var b = document.createElement("button");
    b.type = "button";
    b.className = "nav-burger";
    b.setAttribute("aria-expanded", "false");
    b.setAttribute("aria-controls", nav.id);
    b.innerHTML = '<span class="nav-burger-icon" aria-hidden="true"></span><span class="nav-burger-label">Menu</span>';
    b.addEventListener("click", function (e) {
      e.stopPropagation();
      setBurger(nav, b, !nav.classList.contains("is-open"));
    });
    row.insertBefore(b, nav);
    return b;
  }

  // Mini-balk (mobiel): verschijnt bovenin zodra je na flink scrollen weer
  // omhoog veegt, en verdwijnt bij omlaag vegen. Los vast element, dus de
  // pagina verspringt niet. Inhoud: logo, prijs van nu (alleen waar app.js
  // die meldt via window.svNu / event "sv:nu") en een eigen menuknop met een
  // kopie van het hoofdmenu.
  function initMiniBar(nav) {
    if (!nav || document.querySelector(".mini-bar")) return;
    var header = document.querySelector(".site-header");
    if (!header) return;

    var bar = document.createElement("div");
    bar.className = "mini-bar";
    bar.setAttribute("aria-hidden", "true");
    bar.innerHTML =
      '<div class="mini-bar-row">' +
        '<a class="mini-bar-brand" href="/" aria-label="stroomvoorspeller.nl, naar de homepage" tabindex="-1">' +
          '<img src="/favicon.svg" alt="" width="26" height="26"></a>' +
        '<a class="mini-bar-price" href="/#prijzen" hidden tabindex="-1"></a>' +
        '<button type="button" class="nav-burger mini-bar-burger" aria-expanded="false" tabindex="-1">' +
          '<span class="nav-burger-icon" aria-hidden="true"></span><span class="nav-burger-label">Menu</span></button>' +
      '</div>';
    var kopie = nav.cloneNode(true);
    kopie.removeAttribute("id");
    kopie.classList.remove("is-open");
    kopie.setAttribute("aria-label", "hoofdmenu (balk)");
    Array.prototype.forEach.call(kopie.querySelectorAll("[id]"), function (el) { el.removeAttribute("id"); });
    Array.prototype.forEach.call(kopie.querySelectorAll("[aria-controls]"), function (el) { el.removeAttribute("aria-controls"); });
    bar.appendChild(kopie);
    document.body.appendChild(bar);

    var knop = bar.querySelector(".mini-bar-burger");
    var prijs = bar.querySelector(".mini-bar-price");
    var focusbaar = bar.querySelectorAll("a, button");

    knop.addEventListener("click", function (e) {
      e.stopPropagation();
      setBurger(kopie, knop, !kopie.classList.contains("is-open"));
    });
    document.addEventListener("click", function (e) {
      if (!bar.contains(e.target)) setBurger(kopie, knop, false);
    });

    function toonPrijs(nu) {
      if (!nu || !nu.cents) return;
      prijs.hidden = false;
      prijs.dataset.status = nu.status || "normal";
      prijs.innerHTML = '<span class="mini-bar-dot" aria-hidden="true"></span>' +
        '<span><b>' + nu.cents + '</b> ct nu</span>';
      prijs.setAttribute("aria-label", "Stroom nu " + nu.cents + " cent per kWh, " + (nu.label || ""));
    }
    toonPrijs(window.svNu);
    document.addEventListener("sv:nu", function (e) { toonPrijs(e.detail); });

    function zet(zichtbaar) {
      if (bar.classList.contains("is-visible") === zichtbaar) return;
      bar.classList.toggle("is-visible", zichtbaar);
      bar.setAttribute("aria-hidden", zichtbaar ? "false" : "true");
      Array.prototype.forEach.call(focusbaar, function (el) { el.tabIndex = zichtbaar ? 0 : -1; });
      if (!zichtbaar) setBurger(kopie, knop, false);
    }

    var smal = window.matchMedia("(max-width: 640px)");
    var vorige = window.pageYOffset, ticking = false;
    function update() {
      ticking = false;
      var y = window.pageYOffset;
      var grens = header.offsetTop + header.offsetHeight + 200;
      if (!smal.matches || y < grens) zet(false);
      else if (y < vorige - 8) zet(true);           // omhoog geveegd
      else if (y > vorige + 8 && !kopie.classList.contains("is-open")) zet(false);
      if (Math.abs(y - vorige) > 8) vorige = y;
    }
    window.addEventListener("scroll", function () {
      if (!ticking) { window.requestAnimationFrame(update); ticking = true; }
    }, { passive: true });
  }

  function setBurger(nav, b, open) {
    nav.classList.toggle("is-open", open);
    b.setAttribute("aria-expanded", open ? "true" : "false");
    b.querySelector(".nav-burger-label").textContent = open ? "Sluiten" : "Menu";
  }

  function closeOthers(keep) {
    var groups = document.querySelectorAll("nav.primary-nav .nav-group");
    Array.prototype.forEach.call(groups, function (g) {
      if (g === keep) return;
      g.classList.remove("open");
      var b = g.querySelector(".nav-toggle");
      if (b) b.setAttribute("aria-expanded", "false");
    });
  }

  // Terug-naar-boven-knop: verschijnt op elke pagina zodra je ver genoeg scrolt.
  function initToTop() {
    if (document.querySelector(".to-top")) return;
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "to-top";
    btn.setAttribute("aria-label", "Terug naar boven");
    btn.innerHTML = '<span aria-hidden="true">&#8593;</span>';
    btn.addEventListener("click", function () {
      var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      window.scrollTo({ top: 0, behavior: reduce ? "auto" : "smooth" });
    });
    document.body.appendChild(btn);

    var ticking = false;
    function update() {
      ticking = false;
      if (window.pageYOffset > 600) btn.classList.add("is-visible");
      else btn.classList.remove("is-visible");
    }
    window.addEventListener("scroll", function () {
      if (!ticking) { window.requestAnimationFrame(update); ticking = true; }
    }, { passive: true });
    update();
  }

  // Verwijslink-blokken (public/partner.js) alleen laden waar er ook een blok
  // kan verschijnen: een pagina met een .partner-slot, of een kennisbank-artikel
  // dat zijn categorie meldt via <meta name="kb-categorie">. Zo krijgt elk nieuw
  // artikel in zo'n categorie het blok vanzelf, zonder extra scripttag.
  function initPartner() {
    if (document.querySelector('script[src="/partner.js"]')) return;
    var nodig = document.querySelector(".partner-slot") ||
                document.querySelector('meta[name="kb-categorie"]');
    if (!nodig) return;
    var s = document.createElement("script");
    s.src = "/partner.js";
    s.defer = true;
    document.body.appendChild(s);
  }

  // Kennisbank-artikelen over dynamische contracten krijgen automatisch een
  // verwijzing naar de rekentool, boven het "Lees ook"-blok. Zelfde idee als
  // initPartner(): het artikel meldt zijn categorie, hier komt het blok erbij.
  function initToolKaart() {
    var meta = document.querySelector('meta[name="kb-categorie"]');
    if (!meta || meta.content !== "Dynamisch contract") return;
    // Staat de verwijzing al statisch in het artikel (kaart in "Lees ook"), dan
    // hoeft er niets bij. Zo krijgt alleen een nieuw artikel zonder die kaart
    // het blok er alsnog automatisch bij.
    if (document.querySelector('a[href="/dynamisch-berekenen"]')) return;
    var anker = document.querySelector("section.kb-lees-ook");
    if (!anker || document.querySelector(".tool-kaart")) return;
    var box = document.createElement("section");
    box.className = "tool-kaart";
    box.style.cssText = "border:1px solid var(--c-border);border-radius:var(--radius-sm);padding:16px 18px;margin:26px 0;background:var(--c-surface)";
    box.innerHTML =
      '<p style="margin:0 0 6px;font-weight:700">Reken het door voor je eigen huis</p>' +
      '<p style="margin:0 0 10px;font-size:.93rem;line-height:1.55">Vijf vragen over je woning en verbruik, en een berekening op de echte uurprijzen van de afgelopen twaalf maanden: wat een dynamisch contract jou per jaar kost of oplevert.</p>' +
      '<a href="/dynamisch-berekenen">Naar de rekentool &#8594;</a>';
    anker.parentNode.insertBefore(box, anker);
  }

  // Webapp-schil: manifest, iOS-icoon en service worker worden hier ingehangen.
  // Zo hoeft geen van de 59 pagina's een eigen regel in <head> te krijgen.
  function initPWA() {
    var head = document.head;
    if (!head) return;

    function link(rel, href) {
      if (head.querySelector('link[rel="' + rel + '"]')) return;
      var l = document.createElement("link");
      l.rel = rel;
      l.href = href;
      head.appendChild(l);
    }

    function meta(name, content) {
      if (head.querySelector('meta[name="' + name + '"]')) return;
      var m = document.createElement("meta");
      m.name = name;
      m.content = content;
      head.appendChild(m);
    }

    link("manifest", "/manifest.webmanifest");
    link("apple-touch-icon", "/apple-touch-icon.png");
    meta("mobile-web-app-capable", "yes");
    meta("apple-mobile-web-app-capable", "yes");
    meta("apple-mobile-web-app-status-bar-style", "default");
    meta("apple-mobile-web-app-title", "Stroomprijs");

    if (!("serviceWorker" in navigator)) return;
    if (location.protocol !== "https:" && location.hostname !== "localhost") return;

    function registreer() {
      navigator.serviceWorker.register("/sw.js").catch(function () {});
    }
    if (document.readyState === "complete") registreer();
    else window.addEventListener("load", registreer);
  }

  // #104 (16 nov 2026): tabellen die opzij scrollen moeten met het toetsenbord
  // bereikbaar zijn (WCAG 2.1.1). Alleen als het vak echt scrolt en er geen
  // knop of link in staat, krijgt het tabindex, role="region" en een naam.
  var SCROLL_SEL = ".static-table-wrap, .suppliers-table-wrap, .morgen-cmp-wrap, .scroll-x";
  var FOCUSBAAR = "a[href], button, input, select, textarea, [tabindex]";

  function scrollRegios() {
    document.querySelectorAll(SCROLL_SEL).forEach(function (el) {
      var scrolt = el.scrollWidth > el.clientWidth + 1;
      var gezet = el.hasAttribute("data-scrollregio");
      if (scrolt && !gezet && !el.querySelector(FOCUSBAAR)) {
        var cap = el.querySelector("caption");
        var sec = el.closest("section");
        var kop = sec && sec.querySelector("h2, h3");
        var naam = (cap && cap.textContent.trim()) || (kop && kop.textContent.trim()) || "Tabel";
        el.setAttribute("tabindex", "0");
        el.setAttribute("role", "region");
        el.setAttribute("aria-label", naam);
        el.setAttribute("data-scrollregio", "");
      } else if (!scrolt && gezet) {
        el.removeAttribute("tabindex");
        el.removeAttribute("role");
        el.removeAttribute("aria-label");
        el.removeAttribute("data-scrollregio");
      }
    });
  }

  function initScrollRegios() {
    var t = null;
    function later() { clearTimeout(t); t = setTimeout(scrollRegios, 150); }
    scrollRegios();
    window.addEventListener("load", later);
    window.addEventListener("resize", later);
    document.addEventListener("toggle", later, true);
    if ("MutationObserver" in window && document.body) {
      new MutationObserver(later).observe(document.body, { childList: true, subtree: true });
    }
  }

  function init() {
    document.documentElement.classList.add("has-js");
    build(location.pathname);
    initToTop();
    initPartner();
    initToolKaart();
    initPWA();
    initScrollRegios();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
