/*
 * deel-uitkomst.js - knop "Deel je uitkomst" voor de rekentools (dec 2026).
 *
 * De link is het adres van de pagina zelf: de tool zet de invoer daar al in
 * (history.replaceState), dus wie de link opent, ziet dezelfde berekening.
 * Op een telefoon opent het deelmenu van het toestel (Web Share), anders
 * wordt de link gekopieerd. WhatsApp staat er altijd naast.
 *
 * Gebruik:
 *   <div class="deel-uitkomst" data-deel-tool="salderen"></div>
 *   <script src="/deel-uitkomst.js" defer></script>
 *   window.svDeelTekst = function () { return "Zonder saldering betaal ik ..."; };
 *
 * Telling (via tel.js, zonder invoerwaarden): rekentool-<tool>-gedeeld.
 */
(function () {
  "use strict";

  var WA_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" width="16" height="16"><path fill="currentColor" d="M17.47 14.38c-.3-.15-1.76-.87-2.03-.97-.27-.1-.47-.15-.67.15-.2.3-.77.97-.94 1.16-.17.2-.35.22-.64.07-.3-.15-1.26-.46-2.39-1.47-.88-.79-1.48-1.76-1.65-2.06-.17-.3-.02-.46.13-.61.13-.13.3-.35.45-.52.15-.17.2-.3.3-.5.1-.2.05-.37-.03-.52-.07-.15-.67-1.61-.92-2.21-.24-.58-.49-.5-.67-.51h-.57c-.2 0-.52.07-.79.37-.27.3-1.04 1.02-1.04 2.48s1.07 2.88 1.21 3.07c.15.2 2.1 3.2 5.08 4.49.71.31 1.26.49 1.7.63.71.23 1.36.2 1.87.12.57-.09 1.76-.72 2-1.41.25-.7.25-1.29.17-1.41-.07-.13-.27-.2-.57-.35M12.05 21.79h-.01a9.87 9.87 0 01-5.03-1.38l-.36-.21-3.74.98 1-3.65-.24-.37a9.86 9.86 0 01-1.51-5.26c0-5.45 4.44-9.88 9.89-9.88 2.64 0 5.12 1.03 6.99 2.9a9.83 9.83 0 012.89 6.99c0 5.45-4.44 9.88-9.88 9.88m8.41-18.3A11.82 11.82 0 0012.05 0C5.5 0 .16 5.34.16 11.89c0 2.1.55 4.14 1.59 5.95L.06 24l6.3-1.65a11.88 11.88 0 005.68 1.45h.01c6.55 0 11.89-5.34 11.89-11.89 0-3.18-1.24-6.17-3.48-8.41z"/></svg>';
  var SHARE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" width="16" height="16"><path fill="currentColor" d="M18 16.08c-.76 0-1.44.3-1.96.77L8.91 12.7c.05-.23.09-.46.09-.7s-.04-.47-.09-.7l7.05-4.11A2.99 2.99 0 0021 5a3 3 0 10-5.91.7L8.04 9.81A3 3 0 006 9a3 3 0 100 6c.79 0 1.5-.31 2.04-.81l7.12 4.16c-.05.21-.08.43-.08.65A2.92 2.92 0 1018 16.08z"/></svg>';

  var CSS =
    ".deel-uitkomst{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:14px 0 4px}" +
    ".deel-uitkomst button,.deel-uitkomst a{display:inline-flex;align-items:center;gap:6px;min-height:40px;padding:0 14px;border-radius:20px;" +
    "border:1px solid var(--c-brand);background:transparent;color:var(--c-brand);font:inherit;font-size:.88rem;font-weight:600;text-decoration:none;cursor:pointer}" +
    ".deel-uitkomst button:hover,.deel-uitkomst a:hover{background:var(--c-brand-fill,var(--c-brand));border-color:var(--c-brand-fill,var(--c-brand));color:#fff}" +
    ".deel-uitkomst button:focus-visible,.deel-uitkomst a:focus-visible{outline:2px solid var(--c-brand);outline-offset:2px}" +
    ".deel-uitkomst .deel-status{font-size:.84rem;color:var(--c-text-soft)}";

  function tel(tool) { try { if (window.svTel) window.svTel(tool + "-gedeeld"); } catch (e) {} }

  function tekst() {
    var t = "";
    try { if (typeof window.svDeelTekst === "function") t = window.svDeelTekst() || ""; } catch (e) {}
    return t;
  }

  // Eerst de klembord-API; weigert de browser die (rechten, ingebedde pagina), dan de oude route.
  function kopieer(s) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(s).catch(function () { return kopieerOud(s); });
    }
    return kopieerOud(s);
  }
  function kopieerOud(s) {
    return new Promise(function (ok, fout) {
      var ta = document.createElement("textarea");
      ta.value = s; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select();
      try { document.execCommand("copy") ? ok() : fout(); } catch (e) { fout(e); }
      document.body.removeChild(ta);
    });
  }

  function bouw(el) {
    var tool = el.getAttribute("data-deel-tool") || "tool";
    var kanDelen = typeof navigator.share === "function";
    el.innerHTML =
      '<button type="button" data-geen-tel class="deel-knop">' + SHARE_ICON + "<span>" + (kanDelen ? "Deel je uitkomst" : "Kopieer link naar je uitkomst") + "</span></button>" +
      '<a class="deel-wa" data-geen-tel href="https://wa.me/" target="_blank" rel="noopener">' + WA_ICON + "<span>WhatsApp</span></a>" +
      '<span class="deel-status" role="status" aria-live="polite"></span>';
    var status = el.querySelector(".deel-status");
    var label = el.querySelector(".deel-knop span");

    el.querySelector(".deel-knop").addEventListener("click", function () {
      var url = location.href, t = tekst();
      status.textContent = "";
      tel(tool);
      if (kanDelen) {
        navigator.share({ title: document.title, text: t, url: url }).catch(function () {});
        return;
      }
      kopieer((t ? t + " " : "") + url).then(function () {
        label.textContent = "Link gekopieerd";
        status.textContent = "Plak hem in een bericht of mail.";
        setTimeout(function () { label.textContent = "Kopieer link naar je uitkomst"; status.textContent = ""; }, 4000);
      }, function () {
        status.textContent = "Kopiëren lukte niet. Kopieer het adres uit de adresbalk.";
      });
    });
    // href pas bij het klikken invullen, zodat de link de invoer van dat moment bevat
    el.querySelector(".deel-wa").addEventListener("click", function () {
      var t = tekst();
      this.href = "https://wa.me/?text=" + encodeURIComponent((t ? t + " " : "") + location.href);
      tel(tool);
    });
  }

  function start() {
    var lijst = document.querySelectorAll("[data-deel-tool]");
    if (!lijst.length) return;
    var st = document.createElement("style");
    st.textContent = CSS;
    document.head.appendChild(st);
    Array.prototype.forEach.call(lijst, bouw);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
