/*
 * Pushmelding "prijzen van morgen" (backlog #101 stap 2).
 *
 * Eén keer per dag, zodra de day-ahead-prijzen van morgen binnen zijn, een korte
 * melding met een oordeel over morgen en de laagste en hoogste uren. Geen account,
 * geen mailadres. De browser maakt een push-adres aan; dat gaat naar /api/push en
 * wordt bewaard tot je de melding uitzet. Versturen doet GitHub Actions
 * (scripts/push_morgen.mjs). De service worker (sw.js) toont de melding.
 *
 * Gebruik:
 *   <div data-push>
 *     <p data-push-tekst>...</p>
 *     <button type="button" data-push-knop>Zet meldingen aan</button>
 *     <p data-push-status role="status"></p>
 *   </div>
 *   <script src="/push.js" defer></script>
 *
 * Op de home maakt share.js het blok (data-push="home") en laadt dit script pas als
 * het blok bijna in beeld is. Na aanzetten krijgt het blok het event "sv:push-aan".
 */
(function () {
  // Publieke VAPID-sleutel. De privésleutel staat alleen als GitHub-secret.
  var VAPID = "BOBbg36ncOF8rusHq16UqUaecLj4fQbmOFBwx2oXOg0dWbvF4DSpApZ6RlB90nYc6pXZZSDrI_jxZvWm1_od_tM";

  var blok = document.querySelector("[data-push]");
  if (!blok) return;
  var knop = blok.querySelector("[data-push-knop]");
  var status = blok.querySelector("[data-push-status]");
  if (!knop || !status) return;

  function zeg(tekst, uitleg) {
    status.textContent = tekst;
    if (tekst && uitleg && location.pathname.indexOf("/meldingen") !== 0) {
      var a = document.createElement("a");
      a.href = "/meldingen#" + uitleg;
      a.textContent = "Stap voor stap";
      status.appendChild(document.createTextNode(" "));
      status.appendChild(a);
    }
    status.hidden = !tekst;
  }

  function sleutel(b64) {
    var pad = "=".repeat((4 - (b64.length % 4)) % 4);
    var ruw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
    var uit = new Uint8Array(ruw.length);
    for (var i = 0; i < ruw.length; i++) uit[i] = ruw.charCodeAt(i);
    return uit;
  }

  function stuur(body) {
    return fetch("/api/push", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    }).then(function (r) {
      if (!r.ok) throw new Error("server " + r.status);
    });
  }

  var ios = /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  var losStaand = window.matchMedia && window.matchMedia("(display-mode: standalone)").matches ||
    window.navigator.standalone === true;
  // Voor de telling: waar en op welk soort toestel de melding is aangezet.
  var plek = blok.getAttribute("data-push") ||
    (location.pathname.indexOf("/meldingen") === 0 ? "meldingen" : "morgen");
  var toestel = ios ? "iphone" : /android/i.test(navigator.userAgent) ? "android" : "computer";
  var kan = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

  function toonUit() {
    knop.textContent = "Zet meldingen aan";
    knop.dataset.stand = "uit";
    knop.hidden = false;
    knop.disabled = false;
  }

  function toonAan() {
    knop.textContent = "Zet meldingen uit";
    knop.dataset.stand = "aan";
    knop.hidden = false;
    knop.disabled = false;
    zeg("Meldingen staan aan. Je krijgt één bericht per dag, zodra de prijzen van morgen bekend zijn.");
  }

  if (!kan) {
    knop.hidden = true;
    if (ios && !losStaand) {
      zeg("Op iPhone en iPad werkt dit alleen vanaf je beginscherm: tik op Deel, kies 'Zet op beginscherm' en open de site vanaf daar.", "iphone");
    } else {
      zeg("Je browser ondersteunt geen pushmeldingen.");
    }
    return;
  }

  if (Notification.permission === "denied") {
    knop.hidden = true;
    zeg("Meldingen van deze site staan geblokkeerd in je browser. Zet ze daar aan als je ze wilt.", ios ? "iphone" : "android");
    return;
  }

  function registratie() {
    // nav.js registreert de worker; wacht tot hij klaar is.
    return navigator.serviceWorker.register("/sw.js").then(function () {
      return navigator.serviceWorker.ready;
    });
  }

  registratie().then(function (reg) {
    return reg.pushManager.getSubscription();
  }).then(function (abo) {
    if (abo) toonAan(); else toonUit();
  }).catch(function () { toonUit(); });

  function zetAan() {
    knop.disabled = true;
    zeg("");
    Notification.requestPermission().then(function (keuze) {
      if (keuze !== "granted") {
        knop.disabled = false;
        if (keuze === "denied") {
          knop.hidden = true;
          zeg("Je hebt meldingen geweigerd. Wil je ze later toch, zet ze dan aan in de instellingen van je browser.", ios ? "iphone" : "android");
        }
        return;
      }
      return registratie().then(function (reg) {
        return reg.pushManager.getSubscription().then(function (bestaand) {
          return bestaand || reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: sleutel(VAPID)
          });
        });
      }).then(function (abo) {
        return stuur({ actie: "aan", abonnement: abo.toJSON() });
      }).then(function () {
        toonAan();
        blok.dispatchEvent(new CustomEvent("sv:push-aan"));
        try {
          fetch("/api/klik", {
            method: "POST",
            body: JSON.stringify({
              e: "interesse-push-" + plek + "-" + toestel,
              t: "Pushmelding aangezet: " + plek + ", " + toestel
            }),
            keepalive: true
          }).catch(function () {});
        } catch (e) {}
      });
    }).catch(function () {
      knop.disabled = false;
      zeg("Aanzetten lukte niet. Probeer het later nog eens.");
    });
  }

  function zetUit() {
    knop.disabled = true;
    registratie().then(function (reg) {
      return reg.pushManager.getSubscription();
    }).then(function (abo) {
      if (!abo) return;
      var endpoint = abo.endpoint;
      return abo.unsubscribe().then(function () {
        return stuur({ actie: "uit", endpoint: endpoint }).catch(function () {});
      });
    }).then(function () {
      toonUit();
      zeg("Meldingen staan uit.");
    }).catch(function () {
      knop.disabled = false;
      zeg("Uitzetten lukte niet. Probeer het later nog eens.");
    });
  }

  knop.addEventListener("click", function (e) {
    if (!e.isTrusted) return;
    if (knop.dataset.stand === "aan") zetUit(); else zetAan();
  });
})();
