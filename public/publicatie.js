// Vult het blokje "Hoe laat stonden de prijzen hier?" onderaan /morgen
// uit /data/publicatie.json (bijgehouden door scripts/log_publicatie.mjs).
(function () {
  var blok = document.getElementById('publicatie');
  if (!blok) return;

  var TZ = 'Europe/Amsterdam';
  var BRON = { entsoe: 'ENTSO-E', energyzero: 'EnergyZero', 'energy-charts': 'Energy-Charts' };
  var fmtDatum = new Intl.DateTimeFormat('en-CA', { timeZone: TZ });
  var fmtTijd = new Intl.DateTimeFormat('nl-NL', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
  var fmtDag = new Intl.DateTimeFormat('nl-NL', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short' });

  function datumVan(iso) { return fmtDatum.format(new Date(iso)); }
  function dagLabel(datum) { return fmtDag.format(new Date(datum + 'T12:00:00Z')); }
  function dagErvoor(datum) {
    var d = new Date(datum + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
  }
  // Tijd, met de dag erbij als het niet de dag vóór de leverdag was.
  function moment(iso, leverdag) {
    var t = fmtTijd.format(new Date(iso));
    return datumVan(iso) === dagErvoor(leverdag) ? t : dagLabel(datumVan(iso)) + ' ' + t;
  }
  function minutenVan(iso) {
    var p = fmtTijd.format(new Date(iso)).split(':');
    return +p[0] * 60 + +p[1];
  }
  function cel(tekst, klas) {
    var td = document.createElement('td');
    td.textContent = tekst;
    if (klas) td.className = klas;
    return td;
  }

  fetch('/data/publicatie.json', { cache: 'no-cache' })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (log) {
      if (!log || !log.dagen || !log.dagen.length) return;

      // Alleen dagen die de dag ervoor binnenkwamen tellen mee voor "meestal".
      var maand = log.dagen.slice(0, 30).filter(function (d) {
        return datumVan(d.eerst) === dagErvoor(d.datum);
      });
      var min = maand.map(function (d) { return minutenVan(d.eerst); }).sort(function (a, b) { return a - b; });
      if (min.length) {
        var m = min[Math.floor(min.length / 2)];
        var laat = min.filter(function (x) { return x > 14 * 60; }).length;
        var mm = String(m % 60).padStart(2, '0');
        document.getElementById('publicatie-samenvatting').textContent =
          'Over de laatste ' + min.length + ' dagen stonden de prijzen van morgen hier meestal om ' +
          Math.floor(m / 60) + ':' + mm + ' uur (de mediaan). ' +
          (laat ? 'Op ' + laat + (laat === 1 ? ' dag' : ' dagen') + ' werd het later dan 14:00 uur.'
                : 'Het werd geen enkele keer later dan 14:00 uur.');
      }

      var tbody = blok.querySelector('tbody');
      log.dagen.slice(0, 14).forEach(function (d) {
        var tr = document.createElement('tr');
        tr.appendChild(cel(dagLabel(d.datum)));
        tr.appendChild(cel(moment(d.eerst, d.datum), 'num'));
        tr.appendChild(cel(BRON[d.bron] || d.bron || '?'));
        var kw = !d.kwartier ? 'nog niet' : d.kwartier === d.eerst ? 'tegelijk' : moment(d.kwartier, d.datum);
        tr.appendChild(cel(kw, 'num'));
        tbody.appendChild(tr);
      });
      blok.hidden = false;
    })
    .catch(function () { /* blokje blijft verborgen */ });
})();
